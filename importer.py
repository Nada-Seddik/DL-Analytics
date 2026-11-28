"""
================================================================================
 DL ANALYTICS -- EXCEL -> PREPROCESSING -> MySQL IMPORTER
================================================================================
One reusable module with two callers:

  * command line   : python importer.py load Book1.xlsx Book2.xlsx --allow-duplicates
  * FastAPI (later): run_import(conn, df_raw, filename, uploaded_by, ...)

Per file it:
  1. runs YOUR preprocessing.standardize_source() (unchanged),
  2. applies the same drop rules as finalize_dataset() (missing name, clinical
     outliers) BUT records every dropped row in `rejected_rows` with a reason
     instead of losing it silently,
  3. rejects rows whose text would not fit the table's column sizes,
  4. fingerprints each remaining row (row_key) so a re-upload never doubles
     the data (skipped unless --allow-duplicates),
  5. inserts everything in ONE transaction (a failed file leaves nothing behind),
  6. records inserted / skipped / rejected counts in `import_batches`.

The importer reads the real column lists of your tables from MySQL
(information_schema), so it adapts to the table you actually created instead
of assuming a layout.
================================================================================
"""

import argparse
import hashlib
import json
import os
import sys
import time
from datetime import datetime, date
from pathlib import Path

import numpy as np
import pandas as pd
import pymysql

import preprocessing as pp

# ------------------------------------------------------------------------------
# CONFIG
# ------------------------------------------------------------------------------
# Columns that make up a row's identity (fingerprint). Fixed list, independent of
# the table layout, so row_key values never change if you add a column later.
# Columns added to FINAL_COLUMN_ORDER AFTER data was first loaded are listed in
# _ADDED_LATER and left out, so every row already in MySQL keeps its old row_key
# and a re-upload of an old file is still recognised as a duplicate.
_ADDED_LATER = {"has_children"}
FINGERPRINT_COLUMNS = [c for c in pp.FINAL_COLUMN_ORDER if c not in _ADDED_LATER]

# Cleaned-DataFrame column -> actual `patients` column name (applied only when the
# target column exists in your table).
COLUMN_MAP = {
    "location_name":           "location",
    "practitioner_name":       "practitioner",
    "blood_sugar_mgdl":        "blood_sugar",
    "blood_pressure_systolic": "bp_systolic",
    "blood_pressure_diastolic": "bp_diastolic",
    "cholesterol_mgdl":        "cholesterol",
}
# Column in `patients` that points at import_batches.batch_id (first one found is used).
LINK_CANDIDATES = ["source_batch_id", "batch_id", "import_batch_id"]
# Column in `patients` that receives the Excel row number (header = row 1).
SOURCE_ROW_COL = "source_row"

INT_TYPES = {"tinyint", "smallint", "mediumint", "int", "bigint"}
TEXT_TYPES = {"char", "varchar"}
DATE_TYPES = {"date"}

# import_batches: canonical field -> possible column names in your table.
BATCH_ALIASES = {
    "filename":      ["filename", "file_name", "source_file", "source_filename", "original_filename"],
    "uploaded_by":   ["uploaded_by", "imported_by", "username", "user_name"],
    "status":        ["status", "state"],
    "total_rows":    ["total_rows", "rows_total", "rows_read", "rows_in", "raw_rows"],
    "inserted_rows": ["inserted_rows", "rows_inserted", "inserted", "rows_loaded"],
    "updated_rows":  ["updated_rows", "rows_updated", "updated"],
    "skipped_rows":  ["skipped_rows", "rows_skipped", "skipped", "duplicate_rows"],
    "rejected_rows": ["rejected_rows", "rows_rejected", "rejected"],
    "is_test":       ["is_test"],
    "file_sha256":   ["file_sha256", "sha256"],
    "started_at":    ["started_at", "import_started_at"],
    "finished_at":   ["finished_at", "completed_at", "ended_at"],
    "created_at":    ["created_at", "imported_at", "uploaded_at"],
    "notes":         ["notes", "note", "message", "report"],
}
STATUS_SYNONYMS = {
    "running":   ["running", "started", "in_progress", "processing", "pending"],
    "completed": ["completed", "complete", "done", "success", "succeeded", "finished"],
    "failed":    ["failed", "error", "failure"],
}


# ------------------------------------------------------------------------------
# CONNECTION
# ------------------------------------------------------------------------------
def load_env(path=".env"):
    """Tiny .env reader (KEY=VALUE per line). Real environment variables win."""
    p = Path(path)
    if p.exists():
        for line in p.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def connect():
    load_env()
    return pymysql.connect(
        host=os.environ.get("DB_HOST", "127.0.0.1"),
        port=int(os.environ.get("DB_PORT", "3306")),
        user=os.environ["DB_USER"],
        password=os.environ["DB_PASSWORD"],
        database=os.environ.get("DB_NAME", "dl_analytics"),
        charset="utf8mb4",
        autocommit=False,
        local_infile=False,
    )


# ------------------------------------------------------------------------------
# SCHEMA INTROSPECTION
# ------------------------------------------------------------------------------
def table_columns(conn, table):
    """{column: dict(type, column_type, maxlen, nullable, has_default, auto, key)}"""
    with conn.cursor(pymysql.cursors.DictCursor) as cur:
        cur.execute(
            "SELECT column_name AS name, data_type AS type, column_type AS ctype, "
            "character_maximum_length AS maxlen, is_nullable AS nullable, "
            "column_default AS dflt, extra AS extra, column_key AS ckey "
            "FROM information_schema.columns "
            "WHERE table_schema = DATABASE() AND table_name = %s "
            "ORDER BY ordinal_position", (table,))
        rows = [{k.lower(): v for k, v in r.items()} for r in cur.fetchall()]
    if not rows:
        raise RuntimeError(f"Table `{table}` not found in the current database.")
    out = {}
    for r in rows:
        out[r["name"]] = {
            "type": r["type"].lower(),
            "ctype": r["ctype"],
            "maxlen": r["maxlen"],
            "nullable": r["nullable"] == "YES",
            "has_default": r["dflt"] is not None or "DEFAULT_GENERATED" in (r["extra"] or ""),
            "auto": "auto_increment" in (r["extra"] or "").lower(),
            "key": r["ckey"],
        }
    return out


def link_column(pcols):
    return next((c for c in LINK_CANDIDATES if c in pcols), None)


def check_schema(conn, allow_duplicates):
    """Returns (patients_cols, batch_cols, fixes). `fixes` is a list of
    ready-to-run SQL statements the importer needs before it can work."""
    pcols = table_columns(conn, "patients")
    bcols = table_columns(conn, "import_batches")
    fixes = []
    if link_column(pcols) is None:
        fixes.append("ALTER TABLE patients ADD COLUMN source_batch_id INT UNSIGNED NULL, "
                     "ADD KEY idx_patients_batch (source_batch_id), "
                     "ADD CONSTRAINT fk_patients_source_batch FOREIGN KEY (source_batch_id) "
                     "REFERENCES import_batches (batch_id) ON DELETE CASCADE;")
    if "row_key" not in pcols:
        fixes.append("ALTER TABLE patients ADD COLUMN row_key CHAR(64) NULL, "
                     "ADD KEY idx_patients_rowkey (row_key);")
    if "is_test" not in bcols:
        fixes.append("ALTER TABLE import_batches ADD COLUMN is_test TINYINT(1) NOT NULL DEFAULT 0;")
    return pcols, bcols, fixes


def resolve_batch_columns(bcols):
    """canonical -> real column name (only those that exist)."""
    mapping = {}
    for canon, names in BATCH_ALIASES.items():
        for n in names:
            if n in bcols:
                mapping[canon] = n
                break
    return mapping


def status_value(bcols, status_col, want):
    """Value to store for status `want`, respecting ENUM definitions."""
    if status_col is None:
        return None
    meta = bcols[status_col]
    if meta["type"] == "enum":
        opts = [o.strip("'") for o in meta["ctype"][5:-1].split(",")]
        for o in opts:
            if o.lower() in STATUS_SYNONYMS[want]:
                return o
        return None
    return want


# ------------------------------------------------------------------------------
# PREPARATION  (preprocessing + rejection tracking)
# ------------------------------------------------------------------------------
def prepare(df_raw, filename):
    """Raw DataFrame -> (clean_df, rejects, report).

    clean_df : rows that passed; index == original 0-based row position
    rejects  : list of dicts {source_row, reason, details}
    report   : the preprocessing report (JSON-safe)
    """
    report = {}
    std = pp.standardize_source(df_raw, source_id=None, report=report)
    # standardize_source never resets the index, so index == raw row position.
    reason = pd.Series("", index=std.index, dtype=object)

    def mark(mask, text):
        mask = mask.fillna(False) if hasattr(mask, "fillna") else mask
        reason.loc[mask] = reason.loc[mask].map(lambda r: (r + ";" if r else "") + text)

    # same rules as finalize_dataset(), but recorded instead of dropped silently
    if "full_name" in std.columns:
        mark(std["full_name"].isna(), "missing_full_name")
    for col, (lo, hi) in pp.PLAUSIBLE.items():
        if col in std.columns:
            s = pd.to_numeric(std[col], errors="coerce")
            mark(s.notna() & ((s < lo) | (s > hi)), f"out_of_range:{col}")

    # Same report keys the site's upload dialog already understands.
    miss_mask = (std["full_name"].isna() if "full_name" in std.columns
                 else pd.Series(False, index=std.index))
    per_col, any_out = {}, pd.Series(False, index=std.index)
    for col, (lo, hi) in pp.PLAUSIBLE.items():
        if col in std.columns:
            sv = pd.to_numeric(std[col], errors="coerce")
            out_c = sv.notna() & ((sv < lo) | (sv > hi)) & ~miss_mask
            per_col[col] = {"lower_bound": lo, "upper_bound": hi, "outlier_count": int(out_c.sum())}
            any_out |= out_c
    report["rows_removed_missing_full_name"] = int(miss_mask.sum())
    report["outlier_removal"] = {"bounds_and_counts_per_column": per_col,
                                 "rows_removed_total": int(any_out.sum()),
                                 "rows_remaining": int(len(std) - miss_mask.sum() - any_out.sum())}

    rejects = []
    bad = reason != ""
    for idx in std.index[bad]:
        row = std.loc[idx]
        det = {"file": filename}
        for c in ("full_name", "exam_date", "location_name", "height_cm", "weight_kg", "bmi",
                  "age", "blood_sugar_mgdl", "blood_pressure_systolic", "cholesterol_mgdl"):
            if c in std.columns and pd.notna(row[c]):
                v = row[c]
                det[c] = v.isoformat()[:10] if isinstance(v, (pd.Timestamp, datetime, date)) else (
                    float(v) if isinstance(v, (int, float, np.floating, np.integer)) else str(v))
        rejects.append({"source_row": int(idx) + 2, "reason": reason[idx], "details": det})

    clean = std.loc[~bad].copy()
    clean = pp.add_age_group(clean)
    clean = pp.add_bmi_category(clean)
    for c in pp.FINAL_COLUMN_ORDER:          # guarantee every standard column exists
        if c not in clean.columns:
            clean[c] = np.nan
    clean["data_source"] = Path(filename).stem
    return clean, rejects, report


def _to_py(series, col_meta):
    """pandas Series -> list of python values suitable for pymysql (None for null)."""
    notna = series.notna()
    ctype = col_meta["type"] if col_meta else None
    if pd.api.types.is_datetime64_any_dtype(series):
        out = series.dt.date.astype(object)
    elif ctype in INT_TYPES:
        out = pd.to_numeric(series, errors="coerce").round().astype("Int64").astype(object)
    elif pd.api.types.is_bool_dtype(series):
        out = series.astype(object)
    elif pd.api.types.is_numeric_dtype(series):
        out = series.astype(object)
    else:
        out = series.astype(object)
        out = out.map(lambda v: str(v) if v is not None and v is not pd.NA and not (
            isinstance(v, float) and np.isnan(v)) else None)
    out = out.where(notna, None)
    return [None if (v is None or v is pd.NA or v is pd.NaT or (isinstance(v, float) and v != v)) else v
            for v in out.tolist()]


def fingerprint(clean):
    """row_key for every row: sha256(content hash + '#' + n-th identical row in file)."""
    cols = [c for c in FINGERPRINT_COLUMNS if c in clean.columns]
    pieces = []
    for c in cols:
        s = clean[c]
        if pd.api.types.is_datetime64_any_dtype(s):
            vals = [None if pd.isna(v) else v for v in s.dt.strftime("%Y-%m-%d").tolist()]
        elif pd.api.types.is_float_dtype(s):
            vals = [None if pd.isna(v) else f"{v:.6g}" for v in s.tolist()]
        else:
            vals = [None if pd.isna(v) else str(v) for v in s.tolist()]
        pieces.append(["" if v is None else v for v in vals])
    joined = ["\x1f".join(t) for t in zip(*pieces)]
    base = pd.Series(joined, index=clean.index)
    nth = base.groupby(base).cumcount()
    return [hashlib.sha256(f"{h}#{n}".encode("utf-8")).hexdigest() for h, n in zip(base, nth)]


def enforce_lengths(clean, pcols, rejects, filename):
    """Reject rows whose text is longer than the column allows (never truncate)."""
    keep = pd.Series(True, index=clean.index)
    for c in clean.columns:
        meta = pcols.get(c)
        if not meta or meta["type"] not in TEXT_TYPES or not meta["maxlen"]:
            continue
        lens = clean[c].astype("string").str.len()
        too_long = (lens > meta["maxlen"]).fillna(False)
        for idx in clean.index[too_long & keep]:
            rejects.append({
                "source_row": int(idx) + 2,
                "reason": f"value_too_long:{c}(max {meta['maxlen']})",
                "details": {"file": filename, "full_name": str(clean.at[idx, "full_name"]),
                            c: str(clean.at[idx, c])[:200]},
            })
        keep &= ~too_long
    return clean.loc[keep]


# ------------------------------------------------------------------------------
# DATABASE WRITES
# ------------------------------------------------------------------------------
def insert_rows(cur, cols, records, row_numbers, rejects, chunk=5000, progress=None):
    """Multi-row inserts. If a chunk fails, retry it row by row so only the
    truly bad rows are rejected (reason db_error:...)."""
    sql = f"INSERT INTO patients ({', '.join('`'+c+'`' for c in cols)}) VALUES ({', '.join(['%s']*len(cols))})"
    inserted = 0
    for start in range(0, len(records), chunk):
        part = records[start:start + chunk]
        try:
            cur.executemany(sql, part)
            inserted += len(part)
        except pymysql.MySQLError:
            for off, rec in enumerate(part):
                try:
                    cur.execute(sql, rec)
                    inserted += 1
                except pymysql.MySQLError as e:
                    rejects.append({"source_row": row_numbers[start + off],
                                    "reason": f"db_error:{e.args[-1] if e.args else e}"[:250],
                                    "details": {}})
        if progress:
            progress(min(start + chunk, len(records)), len(records))
    return inserted


def existing_keys(cur, keys, chunk=5000):
    found = set()
    for i in range(0, len(keys), chunk):
        part = keys[i:i + chunk]
        cur.execute(f"SELECT row_key FROM patients WHERE row_key IN ({', '.join(['%s']*len(part))})", part)
        found.update(r[0] for r in cur.fetchall())
    return found


def create_batch(conn, bmap, bcols, filename, uploaded_by, is_test, total_rows, file_sha256=None):
    vals = {}
    for k in ("inserted_rows", "updated_rows", "skipped_rows", "rejected_rows"):
        if k in bmap:
            vals[bmap[k]] = 0          # NOT NULL counters need a value from the start
    if file_sha256 and "file_sha256" in bmap:
        vals[bmap["file_sha256"]] = file_sha256
    if "filename" in bmap:    vals[bmap["filename"]] = filename
    if "uploaded_by" in bmap and bcols[bmap["uploaded_by"]]["type"] in TEXT_TYPES | {"text"}:
        vals[bmap["uploaded_by"]] = uploaded_by
    if "total_rows" in bmap:  vals[bmap["total_rows"]] = total_rows
    if "is_test" in bmap:     vals[bmap["is_test"]] = 1 if is_test else 0
    sv = status_value(bcols, bmap.get("status"), "running")
    if sv is not None:        vals[bmap["status"]] = sv
    for k in ("started_at", "created_at"):
        if k in bmap and bcols[bmap[k]]["type"] in {"timestamp", "datetime"}:
            vals[bmap[k]] = datetime.now()
    with conn.cursor() as cur:
        if vals:
            cur.execute(f"INSERT INTO import_batches ({', '.join('`'+c+'`' for c in vals)}) "
                        f"VALUES ({', '.join(['%s']*len(vals))})", list(vals.values()))
        else:
            cur.execute("INSERT INTO import_batches () VALUES ()")
        bid = cur.lastrowid
    conn.commit()
    return bid


def finish_batch(conn, bmap, bcols, batch_id, status, counts, note=None):
    sets = {}
    for canon in ("total_rows", "inserted_rows", "updated_rows", "skipped_rows", "rejected_rows"):
        if canon in bmap and canon in counts:
            sets[bmap[canon]] = counts[canon]
    sv = status_value(bcols, bmap.get("status"), status)
    if sv is not None:
        sets[bmap["status"]] = sv
    if "finished_at" in bmap and bcols[bmap["finished_at"]]["type"] in {"timestamp", "datetime"}:
        sets[bmap["finished_at"]] = datetime.now()
    if note and "notes" in bmap and bcols[bmap["notes"]]["type"] in TEXT_TYPES | {"text", "json", "longtext", "mediumtext"}:
        sets[bmap["notes"]] = note[:60000]
    if not sets:
        return
    with conn.cursor() as cur:
        cur.execute(f"UPDATE import_batches SET {', '.join('`'+c+'`=%s' for c in sets)} WHERE batch_id=%s",
                    list(sets.values()) + [batch_id])
    conn.commit()


# ------------------------------------------------------------------------------
# PUBLIC ENTRY POINT  (CLI and FastAPI both call this)
# ------------------------------------------------------------------------------
def run_import(conn, df_raw, filename, uploaded_by="cli", allow_duplicates=False,
               is_test=False, log=print, file_sha256=None):
    """Imports ONE raw DataFrame. Returns a summary dict. Atomic: either the
    whole file is loaded or nothing is."""
    t0 = time.time()
    pcols, bcols, fixes = check_schema(conn, allow_duplicates)
    if fixes:
        raise RuntimeError("Schema needs these changes first (run in MySQL Workbench):\n  "
                           + "\n  ".join(fixes))
    bmap = resolve_batch_columns(bcols)

    total_rows = len(df_raw)
    log(f"[{filename}] preprocessing {total_rows:,} rows ...")
    link = link_column(pcols)
    clean, rejects, report = prepare(df_raw, filename)
    clean["row_key"] = fingerprint(clean)            # fingerprint uses the standard names
    if SOURCE_ROW_COL in pcols:
        clean[SOURCE_ROW_COL] = [int(i) + 2 for i in clean.index]   # Excel row number
    clean = clean.rename(columns={k: v for k, v in COLUMN_MAP.items() if v in pcols})
    clean = enforce_lengths(clean, pcols, rejects, filename)
    log(f"[{filename}] after preprocessing: {len(clean):,} loadable, {len(rejects):,} rejected")

    batch_id = create_batch(conn, bmap, bcols, filename, uploaded_by, is_test, total_rows, file_sha256)
    counts = {"total_rows": total_rows, "inserted_rows": 0, "updated_rows": 0,
              "skipped_rows": 0, "rejected_rows": 0}
    try:
        with conn.cursor() as cur:
            skipped = 0
            if not allow_duplicates:
                have = existing_keys(cur, clean["row_key"].tolist())
                dup = clean["row_key"].isin(have)
                skipped = int(dup.sum())
                report["duplicates_already_saved"] = skipped
                clean = clean.loc[~dup]
                log(f"[{filename}] already in database (skipped): {skipped:,}")

            clean = clean.copy()
            if link:
                clean[link] = batch_id
            cols = [c for c in clean.columns if c in pcols and not pcols[c]["auto"]]
            ignored = [c for c in clean.columns if c not in pcols]
            if ignored:
                log(f"[{filename}] columns not in `patients` (not stored): {ignored}")
            missing_required = [c for c, m in pcols.items()
                                if not m["nullable"] and not m["has_default"] and not m["auto"] and c not in cols]
            if missing_required:
                raise RuntimeError(f"`patients` has NOT NULL columns the importer can't fill: {missing_required}")

            records = list(zip(*[_to_py(clean[c], pcols[c]) for c in cols])) if len(clean) else []
            row_numbers = [int(i) + 2 for i in clean.index]

            def prog(done, total):
                if done == total or done % 50000 < 5000:
                    log(f"[{filename}]   inserted {done:,}/{total:,}")

            inserted = insert_rows(cur, cols, records, row_numbers, rejects, progress=prog) if records else 0

            # Safety net: a systematic database problem (wrong column type, bad
            # mapping) must fail the whole file, not "complete" with everything rejected.
            n_db_err = sum(1 for r in rejects if r["reason"].startswith("db_error"))
            if n_db_err > max(20, 0.02 * max(len(records), 1)):
                first = next(r["reason"] for r in rejects if r["reason"].startswith("db_error"))
                raise RuntimeError(f"{n_db_err:,} rows failed to insert (first error: {first}). "
                                   f"Nothing was loaded for this file.")

            if rejects:
                cur.executemany(
                    "INSERT INTO rejected_rows (batch_id, source_row, reason, details) VALUES (%s,%s,%s,%s)",
                    [(batch_id, r["source_row"], r["reason"][:255],
                      json.dumps(r["details"], ensure_ascii=False, default=str)) for r in rejects])
        conn.commit()
    except Exception as e:
        conn.rollback()
        finish_batch(conn, bmap, bcols, batch_id, "failed", counts, note=str(e))
        raise

    counts.update(inserted_rows=inserted, skipped_rows=skipped, rejected_rows=len(rejects))
    summary_synced = None
    try:
        import derived
        if derived.tables_exist(conn):
            derived.apply_batch(conn, batch_id)      # keep dashboard summary tables current
            summary_synced = True
        else:
            summary_synced = False
    except Exception as e:                            # patients are safely loaded either way
        log(f"[{filename}] WARNING: summary tables not updated ({e}). Run: python build_summary.py")
        summary_synced = False
    summary = {
        "batch_id": batch_id, "filename": filename, "seconds": round(time.time() - t0, 1),
        "summary_tables_updated": summary_synced,
        "report": utils_json_safe(report),
        **counts,
        "reject_reasons": pd.Series([r["reason"].split(":")[0] for r in rejects]).value_counts().to_dict()
        if rejects else {},
        "mode": "allow_duplicates" if allow_duplicates else "deduplicate",
    }
    finish_batch(conn, bmap, bcols, batch_id, "completed", counts,
                 note=json.dumps({k: v for k, v in summary.items() if k != "report"}, default=str))
    return summary


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def purge(conn, test=False, batch=None):
    """Delete whole batches. Patients are deleted in chunks first (works whatever
    ON DELETE rule your foreign key has), then rejected rows and the batch row."""
    pcols = table_columns(conn, "patients")
    link = link_column(pcols)
    bcols = table_columns(conn, "import_batches")
    bmap = resolve_batch_columns(bcols)
    with conn.cursor() as cur:
        if test:
            if "is_test" not in bmap:
                sys.exit("import_batches has no is_test column.")
            cur.execute(f"SELECT batch_id FROM import_batches WHERE `{bmap['is_test']}`=1")
        else:
            cur.execute("SELECT batch_id FROM import_batches WHERE batch_id=%s", (batch,))
        ids = [r[0] for r in cur.fetchall()]
        if not ids:
            print("Nothing to delete.")
            return
        for bid in ids:
            try:
                import derived
                if derived.tables_exist(conn):
                    derived.remove_batch(conn, bid)
            except Exception as e:
                print(f"  (summary tables not updated for batch {bid}: {e}; run build_summary.py)")
            n = 0
            while True:
                cur.execute(f"DELETE FROM patients WHERE `{link}`=%s LIMIT 50000", (bid,))
                conn.commit()
                if cur.rowcount == 0:
                    break
                n += cur.rowcount
            cur.execute("DELETE FROM rejected_rows WHERE batch_id=%s", (bid,))
            cur.execute("DELETE FROM import_batches WHERE batch_id=%s", (bid,))
            conn.commit()
            print(f"batch {bid}: deleted {n:,} patients")


def utils_json_safe(obj):
    from utils import to_json_safe
    return to_json_safe(obj)


def read_table(path, original_name=None, limit=None):
    """Excel (first sheet) or CSV -> (DataFrame, sheet_name, ignored_sheets)."""
    name = (original_name or str(path)).lower()
    if name.endswith(".csv"):
        for enc in ("utf-8-sig", "cp1256", "latin-1"):
            try:
                return pd.read_csv(path, dtype=object, encoding=enc, nrows=limit, keep_default_na=False,
                                   na_values=[]), None, []
            except UnicodeDecodeError:
                continue
        raise ValueError("Could not read the CSV file (unknown text encoding).")
    try:
        import python_calamine  # noqa: F401
        engine = "calamine"
    except ImportError:
        engine = "openpyxl"
    xl = pd.ExcelFile(path, engine=engine)
    first = xl.sheet_names[0]
    df = xl.parse(first, dtype=object, nrows=limit)
    return df, first, xl.sheet_names[1:]


def read_excel(path, limit=None):
    try:
        import python_calamine  # noqa: F401  (much faster for big files)
        engine = "calamine"
    except ImportError:
        engine = "openpyxl"
    return pd.read_excel(path, dtype=object, engine=engine, nrows=limit)


# ------------------------------------------------------------------------------
# CLI
# ------------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser(description="Load health-screening Excel files into MySQL.")
    sub = ap.add_subparsers(dest="cmd", required=True)

    ld = sub.add_parser("load", help="preprocess and load one or more Excel files")
    ld.add_argument("files", nargs="+")
    ld.add_argument("--allow-duplicates", action="store_true",
                    help="bulk mode: load every row, even identical copies (no row-level dedupe)")
    ld.add_argument("--test", action="store_true", help="mark the batches as test data (is_test=1)")
    ld.add_argument("--limit", type=int, help="read only the first N rows of each file")
    ld.add_argument("--user", default="cli", help="name recorded as the uploader")
    ld.add_argument("--force", action="store_true",
                    help="load a file even if a completed batch with the same filename exists")
    ld.add_argument("--dry-run", action="store_true",
                    help="preprocess and report only; do not touch the database")

    pg = sub.add_parser("purge", help="delete imported batches (patients + rejected rows + batch record)")
    g = pg.add_mutually_exclusive_group(required=True)
    g.add_argument("--test", action="store_true", help="delete every batch marked is_test=1")
    g.add_argument("--batch", type=int, help="delete one batch by batch_id")

    sub.add_parser("check", help="verify the database schema and print any needed ALTER statements")
    args = ap.parse_args()

    if args.cmd == "check":
        conn = connect()
        _, _, fixes = check_schema(conn, False)
        print("Schema OK." if not fixes else "Run these in MySQL Workbench:\n  " + "\n  ".join(fixes))
        return

    if args.cmd == "purge":
        conn = connect()
        purge(conn, test=args.test, batch=args.batch)
        return

    if args.dry_run:
        for f in args.files:
            df = read_excel(f, args.limit)
            clean, rejects, rep = prepare(df, Path(f).name)
            reasons = pd.Series([r["reason"].split(":")[0] for r in rejects]).value_counts().to_dict()
            print(f"{f}: raw={len(df):,} loadable={len(clean):,} rejected={len(rejects):,} {reasons}")
        return

    conn = connect()
    _, bcols, fixes = check_schema(conn, args.allow_duplicates)
    if fixes:
        sys.exit("Schema needs these changes first (run in MySQL Workbench):\n  " + "\n  ".join(fixes))
    bmap = resolve_batch_columns(bcols)

    results = []
    for f in args.files:
        name = Path(f).name
        if not args.force and "filename" in bmap and "status" in bmap:
            done = status_value(bcols, bmap["status"], "completed")
            with conn.cursor() as cur:
                cur.execute(f"SELECT batch_id FROM import_batches WHERE `{bmap['filename']}`=%s "
                            f"AND `{bmap['status']}`=%s LIMIT 1", (name, done))
                prev = cur.fetchone()
            conn.commit()
            if prev:
                print(f"[{name}] already loaded as batch {prev[0]} -- skipped (use --force to load again)")
                continue
        df = read_excel(f, args.limit)
        s = run_import(conn, df, name, uploaded_by=args.user,
                       allow_duplicates=args.allow_duplicates, is_test=args.test,
                       file_sha256=sha256_of(f))
        results.append(s)
        print(f"[{name}] DONE batch {s['batch_id']}: inserted={s['inserted_rows']:,} "
              f"skipped={s['skipped_rows']:,} rejected={s['rejected_rows']:,} "
              f"{s['reject_reasons']} in {s['seconds']}s")
        del df

    if results:
        print("\nTOTAL inserted={:,} skipped={:,} rejected={:,}".format(
            sum(r["inserted_rows"] for r in results),
            sum(r["skipped_rows"] for r in results),
            sum(r["rejected_rows"] for r in results)))


if __name__ == "__main__":
    main()
