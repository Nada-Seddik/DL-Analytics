"""
================================================================================
 DL ANALYTICS -- SUMMARY TABLES + DASHBOARD QUERIES (MySQL version of fast2-fast6)
================================================================================
MySQL has no materialized views, so the speed-up from your Supabase files
(dl_slim / dl_cube / dl_vsample) is rebuilt here as two ordinary tables:

  dl_cube    one row per (day, city, neighborhood, site, practitioner, gender,
             BMI class, age group, vitals bands) with counts and sums. Every
             dashboard number comes from this table, so speed no longer depends
             on how many patient rows exist.
  dl_vsample every patient row that has a BMI or a vital sign (used for the
             sampled vitals charts and the vitals slider bounds).

Both tables are kept up to date INCREMENTALLY: an upload, a single add / edit /
delete only adds or subtracts the rows it touched. A full rebuild is only
needed once (python build_summary.py) or after you change patients by hand.

Band edges here MUST match the edges in app.js (VITALS[].edges).
================================================================================
"""

import json
import math
import queue
import re
import threading
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import date, datetime
from decimal import Decimal

import pymysql

# ------------------------------------------------------------------------------
# CONFIG
# ------------------------------------------------------------------------------
EDGES = {
    "glu":  [0, 70, 100, 126, 200, 300],
    "sys":  [0, 90, 120, 130, 140, 160],
    "dia":  [0, 60, 80, 90, 100],
    "chol": [0, 200, 240],
}
RAW_COL = {"glu": "blood_sugar", "sys": "bp_systolic", "dia": "bp_diastolic", "chol": "cholesterol"}
BAND_COL = {"glu": "glu_b", "sys": "sys_b", "dia": "dia_b", "chol": "chol_b"}
CUBE_BANDS = ["glu", "sys", "chol"]     # bands stored in dl_cube (diastolic is no longer a dashboard filter)

SAMPLE_TARGET = 20000        # rows returned to the vitals charts
SAMPLE_MAX = 30000
BUCKETS = 1024               # dl_vsample.bkt = id % 1024 (index-friendly sampling)

# Columns returned for the "Patient records" table / single-record calls.
PATIENT_COLS = [
    "id", "exam_date", "full_name", "gender", "phone", "email", "national_id", "birth_date", "age",
    "height_cm", "weight_kg", "bmi", "blood_sugar", "bp_systolic", "bp_diastolic", "cholesterol",
    "practitioner", "location", "city", "neighborhood", "marital_status", "family_size", "workplace",
    "skin_disease", "skin_type", "has_children", "obesity_actions_taken", "obesity_medications",
    "created_at", "updated_at",
]
# Columns the site may write.
PATIENT_WRITE_COLS = [c for c in PATIENT_COLS if c not in ("id", "created_at", "updated_at")]

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}")

# ------------------------------------------------------------------------------
# JSON helpers
# ------------------------------------------------------------------------------
def json_default(o):
    if isinstance(o, Decimal):
        return float(o)
    if isinstance(o, (datetime, date)):
        return o.isoformat() if isinstance(o, datetime) else o.isoformat()
    if isinstance(o, bytes):
        return o.decode("utf-8", "replace")
    raise TypeError(f"not JSON serializable: {type(o)}")


def num(v):
    """Decimal/int/float/None -> int or float or None (no NaN)."""
    if v is None:
        return None
    if isinstance(v, Decimal):
        v = float(v)
    if isinstance(v, float):
        if math.isnan(v) or math.isinf(v):
            return None
        return int(v) if v.is_integer() and abs(v) < 1e15 else v
    return v


# ------------------------------------------------------------------------------
# CONNECTION POOL (autocommit connections for reads; write() gives a transaction)
# ------------------------------------------------------------------------------
class Pool:
    def __init__(self, factory, size=8):
        self._factory = factory
        self._q = queue.Queue()
        for _ in range(size):
            self._q.put(None)          # connections are created lazily

    def _new(self):
        c = self._factory()
        c.autocommit(True)
        for stmt in ("SET SESSION max_execution_time = 120000",      # MySQL
                     "SET SESSION max_statement_time = 120"):         # MariaDB
            try:
                with c.cursor() as cur:
                    cur.execute(stmt)
            except pymysql.MySQLError:
                pass
        return c

    @contextmanager
    def conn(self):
        c = self._q.get()
        try:
            if c is None:
                c = self._new()
            else:
                c.ping(reconnect=True)
            yield c
        except Exception:
            try:
                c.close()
            except Exception:
                pass
            c = None
            raise
        finally:
            self._q.put(c)

    @contextmanager
    def write(self):
        """A connection in a transaction: commit on success, roll back on error."""
        with self.conn() as c:
            c.autocommit(False)
            try:
                yield c
                c.commit()
            except Exception:
                c.rollback()
                raise
            finally:
                try:
                    c.autocommit(True)
                except Exception:
                    pass


# ------------------------------------------------------------------------------
# RESULT CACHE (cleared whenever data changes)
# ------------------------------------------------------------------------------
_cache = OrderedDict()
_cache_lock = threading.Lock()
_version = 0
CACHE_MAX = 300


def bump():
    """Call after ANY data change."""
    global _version
    with _cache_lock:
        _version += 1
        _cache.clear()


def cached(key, fn):
    with _cache_lock:
        ver = _version
        hit = _cache.get(key)
        if hit is not None and hit[0] == ver:
            _cache.move_to_end(key)
            return hit[1]
    val = fn()
    with _cache_lock:
        if ver == _version:
            _cache[key] = (ver, val)
            while len(_cache) > CACHE_MAX:
                _cache.popitem(last=False)
    return val


# ------------------------------------------------------------------------------
# SQL FRAGMENTS
# ------------------------------------------------------------------------------
def band_case(col, edges):
    """Band index (0-based) of a reading; NULL when missing or <= 0. Same rule as dl_band()."""
    whens = " ".join(f"WHEN {col} < {e} THEN {i}" for i, e in enumerate(edges[1:]))
    return f"CASE WHEN {col} IS NULL OR {col} <= 0 THEN NULL {whens} ELSE {len(edges) - 1} END"


# Skin type: blank -> 'Unknown'.  Children status: a blank answer counts as "No";
# yes / y / true / 1 / نعم, or any whole number > 0 (a number of children), counts as "Yes".
SKIN_X = "COALESCE(NULLIF(TRIM(p.skin_type),''),'Unknown')"
CHILD_X = ("CASE WHEN LOWER(TRIM(p.has_children)) IN ('yes','y','true','1','نعم') "
           "OR TRIM(p.has_children) REGEXP '^[1-9][0-9]*$' THEN 'Yes' ELSE 'No' END")

BMI_X = ("COALESCE(NULLIF(p.bmi,0), CASE WHEN COALESCE(p.height_cm,0)>0 AND COALESCE(p.weight_kg,0)>0 "
         "THEN ROUND(p.weight_kg/POW(p.height_cm/100,2),1) END)")

BMI_CAT = ("CASE WHEN bmi IS NULL THEN 'Unknown' WHEN bmi < 18.5 THEN 'Underweight' WHEN bmi < 25 THEN 'Normal' "
           "WHEN bmi < 30 THEN 'Overweight' ELSE 'Obese' END")
AGE_BR = ("CASE WHEN age IS NULL OR age <= 0 THEN 'Unknown' WHEN age <= 12 THEN '0-12' WHEN age <= 18 THEN '13-18' "
          "WHEN age <= 30 THEN '19-30' WHEN age <= 45 THEN '31-45' WHEN age <= 60 THEN '46-60' ELSE '60+' END")
HAS_MEASURE = ("(bmi IS NOT NULL OR blood_sugar IS NOT NULL OR bp_systolic IS NOT NULL "
               "OR bp_diastolic IS NOT NULL OR cholesterol IS NOT NULL)")

# One narrow row per patient, with the same defaults as your dl_slim view.
SLIM = f"""
SELECT p.id AS id, p.exam_date AS d,
       COALESCE(NULLIF(p.city,''),'Unknown')               AS city,
       COALESCE(NULLIF(p.neighborhood,''),'Not Specified') AS neighborhood,
       NULLIF(p.location,'')     AS location,
       NULLIF(p.practitioner,'') AS practitioner,
       NULLIF(p.gender,'')       AS gender,
       {SKIN_X} AS skin_type, {CHILD_X} AS has_children,
       p.age AS age, {BMI_X} AS bmi,
       p.blood_sugar AS blood_sugar, p.bp_systolic AS bp_systolic,
       p.bp_diastolic AS bp_diastolic, p.cholesterol AS cholesterol,
       (p.blood_sugar IS NOT NULL OR p.bp_systolic IS NOT NULL
         OR (COALESCE(p.gender,'')<>'' AND p.gender<>'Unknown')) AS vit
FROM patients p WHERE {{where}}
"""

CUBE_COLS = ["gkey", "d", "city", "neighborhood", "location", "practitioner", "gender", "skin_type", "has_children",
             "bmi_cat", "age_br", "glu_b", "sys_b", "chol_b",
             "n", "sum_age", "n_age", "sum_bmi", "n_bmi", "n_vit", "n_samp"]


def _cube_select(where, sign):
    group = f"""
      SELECT d, city, neighborhood, location, practitioner, gender, skin_type, has_children,
             {BMI_CAT} AS bmi_cat, {AGE_BR} AS age_br,
             {band_case('blood_sugar', EDGES['glu'])}   AS glu_b,
             {band_case('bp_systolic', EDGES['sys'])}   AS sys_b,
             {band_case('cholesterol', EDGES['chol'])}  AS chol_b,
             COUNT(*) AS n,
             COALESCE(SUM(age),0) AS sum_age, COUNT(age) AS n_age,
             COALESCE(SUM(bmi),0) AS sum_bmi, COUNT(bmi) AS n_bmi,
             SUM(CASE WHEN vit THEN 1 ELSE 0 END) AS n_vit,
             SUM(CASE WHEN {HAS_MEASURE} THEN 1 ELSE 0 END) AS n_samp
      FROM ({SLIM.format(where=where)}) x
      GROUP BY d, city, neighborhood, location, practitioner, gender, skin_type, has_children, bmi_cat, age_br,
               glu_b, sys_b, chol_b
    """
    s = int(sign)
    return f"""
    SELECT MD5(CONCAT_WS('|', IFNULL(d,'~'), city, neighborhood, IFNULL(location,'~'), IFNULL(practitioner,'~'),
                         IFNULL(gender,'~'), skin_type, has_children, bmi_cat, age_br, IFNULL(glu_b,'~'),
                         IFNULL(sys_b,'~'), IFNULL(chol_b,'~'))),
           d, city, neighborhood, location, practitioner, gender, skin_type, has_children, bmi_cat, age_br, glu_b, sys_b, chol_b,
           {s}*n, {s}*sum_age, {s}*n_age, {s}*sum_bmi, {s}*n_bmi, {s}*n_vit, {s}*n_samp
    FROM ({group}) g
    """


def cube_apply(conn, where, params, sign):
    """Add (sign=+1) or subtract (sign=-1) the cube contribution of the patients matching `where`."""
    sql = (f"INSERT INTO dl_cube ({', '.join(CUBE_COLS)}) {_cube_select(where, sign)} "
           "ON DUPLICATE KEY UPDATE "
           "dl_cube.n = dl_cube.n + VALUES(n), dl_cube.sum_age = dl_cube.sum_age + VALUES(sum_age), "
           "dl_cube.n_age = dl_cube.n_age + VALUES(n_age), dl_cube.sum_bmi = dl_cube.sum_bmi + VALUES(sum_bmi), "
           "dl_cube.n_bmi = dl_cube.n_bmi + VALUES(n_bmi), dl_cube.n_vit = dl_cube.n_vit + VALUES(n_vit), "
           "dl_cube.n_samp = dl_cube.n_samp + VALUES(n_samp)")
    with conn.cursor() as cur:
        cur.execute(sql, params)


VSAMPLE_COLS = ["id", "d", "city", "neighborhood", "location", "practitioner", "gender", "skin_type", "has_children", "age", "bmi",
                "blood_sugar", "bp_systolic", "bp_diastolic", "cholesterol", "bmi_cat", "age_br", "bkt"]


def vsample_insert(conn, where, params):
    sql = (f"INSERT INTO dl_vsample ({', '.join(VSAMPLE_COLS)}) "
           f"SELECT id, d, city, neighborhood, location, practitioner, gender, skin_type, has_children, age, bmi, blood_sugar, "
           f"bp_systolic, bp_diastolic, cholesterol, {BMI_CAT}, {AGE_BR}, MOD(id, {BUCKETS}) "
           f"FROM ({SLIM.format(where=where)}) x WHERE {HAS_MEASURE}")
    with conn.cursor() as cur:
        cur.execute(sql, params)


def tables_exist(conn):
    with conn.cursor() as cur:
        cur.execute("SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() "
                    "AND table_name IN ('dl_cube','dl_vsample')")
        return cur.fetchone()[0] == 2


# ------------------------------------------------------------------------------
# INCREMENTAL MAINTENANCE
# ------------------------------------------------------------------------------
def apply_batch(conn, batch_id):
    """Add one freshly imported batch to the summary tables."""
    cube_apply(conn, "p.source_batch_id = %s", (batch_id,), +1)
    vsample_insert(conn, "p.source_batch_id = %s", (batch_id,))
    conn.commit()


def remove_batch(conn, batch_id):
    """Take one batch OUT of the summary tables (call BEFORE deleting its patients)."""
    cube_apply(conn, "p.source_batch_id = %s", (batch_id,), -1)
    with conn.cursor() as cur:
        cur.execute("DELETE FROM dl_vsample WHERE id IN (SELECT id FROM patients WHERE source_batch_id = %s)",
                    (batch_id,))
        cur.execute("DELETE FROM dl_cube WHERE n = 0 AND n_samp = 0")
    conn.commit()


def apply_ids(conn, ids, sign):
    ph = ", ".join(["%s"] * len(ids))
    cube_apply(conn, f"p.id IN ({ph})", tuple(ids), sign)


def refresh_vsample_ids(conn, ids):
    ph = ", ".join(["%s"] * len(ids))
    with conn.cursor() as cur:
        cur.execute(f"DELETE FROM dl_vsample WHERE id IN ({ph})", tuple(ids))
    vsample_insert(conn, f"p.id IN ({ph})", tuple(ids))


def _empty(conn, table):
    try:
        with conn.cursor() as cur:
            cur.execute(f"TRUNCATE TABLE {table}")
    except pymysql.MySQLError:
        while True:
            with conn.cursor() as cur:
                cur.execute(f"DELETE FROM {table} LIMIT 100000")
                if cur.rowcount == 0:
                    break
            conn.commit()


def clear_all(conn):
    _empty(conn, "dl_cube")
    _empty(conn, "dl_vsample")
    conn.commit()
    bump()


def rebuild_all(conn, log=print):
    """Full rebuild from `patients` (about 1-3 minutes for millions of rows)."""
    import time
    t0 = time.time()
    log("Emptying summary tables ...")
    _empty(conn, "dl_cube")
    _empty(conn, "dl_vsample")
    conn.commit()
    log("Building dl_cube (groups every patient row) ...")
    cube_apply(conn, "1=1", (), +1)
    conn.commit()
    with conn.cursor() as cur:
        cur.execute("SELECT COUNT(*), COALESCE(SUM(n),0) FROM dl_cube")
        groups, total = cur.fetchone()
    log(f"  dl_cube: {groups:,} groups covering {int(total):,} patients ({time.time() - t0:.0f}s)")
    log("Building dl_vsample (rows with BMI / vitals) ...")
    vsample_insert(conn, "1=1", ())
    conn.commit()
    with conn.cursor() as cur:
        cur.execute("SELECT COUNT(*) FROM dl_vsample")
        vs = cur.fetchone()[0]
        cur.execute("SELECT COUNT(*) FROM patients")
        pts = cur.fetchone()[0]
    log(f"  dl_vsample: {vs:,} rows ({time.time() - t0:.0f}s)")
    bump()
    return {"patients": pts, "cube_groups": groups, "cube_total": int(total), "vsample_rows": vs}


# ------------------------------------------------------------------------------
# FILTERS
# ------------------------------------------------------------------------------
def _s(f, k):
    v = f.get(k)
    return None if v in (None, "", "all") else str(v)


def _date(f, k):
    v = f.get(k)
    return v[:10] if isinstance(v, str) and _DATE_RE.match(v) else None


def _band(f, key):
    r = f.get(key)
    if isinstance(r, (list, tuple)) and len(r) == 2:
        try:
            lo, hi = int(r[0]), int(r[1])
        except (TypeError, ValueError):
            return None
        top = len(EDGES[key]) - 1
        lo, hi = max(0, min(lo, top)), max(0, min(hi, top))
        if lo > hi:
            lo, hi = hi, lo
        return lo, hi
    return None


def slim_conds(f, params):
    """Conditions valid for BOTH dl_cube and dl_vsample (same column names)."""
    c = []
    d1, d2 = _date(f, "from"), _date(f, "to")
    if d1:
        c.append("d >= %s"); params.append(d1)
    if d2:
        c.append("d <= %s"); params.append(d2)
    g = f.get("gender", "all")
    if g not in (None, "", "all"):
        if g == "__blank__":
            c.append("gender IS NULL")
        else:
            c.append("gender = %s"); params.append(str(g))
    for k, col in (("city", "city"), ("neighborhood", "neighborhood"), ("location", "location"),
                   ("practitioner", "practitioner"), ("bmi", "bmi_cat"), ("age", "age_br"),
                   ("skin_type", "skin_type"), ("has_children", "has_children")):
        v = _s(f, k)
        if v is not None:
            c.append(f"{col} = %s"); params.append(v)
    return c


def raw_band_conds(f, params, prefix=""):
    """Vitals band filters as plain value ranges (index friendly; used on dl_vsample / patients)."""
    c = []
    for key in EDGES:
        b = _band(f, key)
        if b is None:
            continue
        lo, hi = b
        col = prefix + RAW_COL[key]
        edges = EDGES[key]
        cond = f"{col} IS NOT NULL AND {col} > 0 AND {col} >= {edges[lo]}"
        if hi < len(edges) - 1:
            cond += f" AND {col} < {edges[hi + 1]}"
        c.append("(" + cond + ")")
    return c


def cube_conds(f, params):
    c = ["n > 0"] + slim_conds(f, params)
    for key in CUBE_BANDS:
        b = _band(f, key)
        if b is not None:
            c.append(f"{BAND_COL[key]} BETWEEN {b[0]} AND {b[1]}")
    return c


def _fkey(name, f):
    return name + ":" + json.dumps(f, sort_keys=True, default=str, ensure_ascii=False)


# ------------------------------------------------------------------------------
# QUERIES (same JSON shapes as your dl_* functions)
# ------------------------------------------------------------------------------
def _run(pool, sql, params=None, one=False):
    with pool.conn() as c:
        with c.cursor() as cur:
            cur.execute(sql, params or ())
            return cur.fetchone() if one else cur.fetchall()


def bounds(pool):
    def go():
        r = _run(pool, "SELECT MIN(d), MAX(d), COALESCE(SUM(n),0) FROM dl_cube WHERE n > 0", one=True)
        return {"min": r[0].isoformat() if r[0] else None, "max": r[1].isoformat() if r[1] else None,
                "total": int(r[2])}
    return cached("bounds", go)


_EXEC = ThreadPoolExecutor(max_workers=16)


def dashboard(pool, f):
    def go():
        params = []
        W = " WHERE " + " AND ".join(cube_conds(f, params))

        def q(sql, one=False):
            return _run(pool, sql, params, one)

        jobs = {
            "main": _EXEC.submit(q, "SELECT COALESCE(SUM(n),0), ROUND(SUM(sum_age)/NULLIF(SUM(n_age),0),1), "
                                    "ROUND(SUM(sum_bmi)/NULLIF(SUM(n_bmi),0),1), COALESCE(SUM(n_vit),0), MIN(d), MAX(d), "
                                    "COUNT(DISTINCT location), COUNT(DISTINCT practitioner), "
                                    "COALESCE(SUM(CASE WHEN location IS NOT NULL THEN n END),0), "
                                    "COALESCE(SUM(CASE WHEN practitioner IS NOT NULL THEN n END),0) "
                                    "FROM dl_cube" + W, True),
            "months": _EXEC.submit(q, "SELECT LEFT(d,7) k, SUM(n) FROM dl_cube" + W + " AND d IS NOT NULL GROUP BY k"),
            "bmi": _EXEC.submit(q, "SELECT bmi_cat, SUM(n) FROM dl_cube" + W + " GROUP BY bmi_cat"),
            "ages": _EXEC.submit(q, "SELECT age_br, SUM(n) FROM dl_cube" + W + " GROUP BY age_br"),
            "genders": _EXEC.submit(q, "SELECT gender, SUM(n) FROM dl_cube" + W + " AND gender IS NOT NULL GROUP BY gender"),
            "loc": _EXEC.submit(q, "SELECT location, SUM(n) c FROM dl_cube" + W +
                                " AND location IS NOT NULL GROUP BY location ORDER BY c DESC, location LIMIT 10"),
            "prac": _EXEC.submit(q, "SELECT practitioner, SUM(n) c FROM dl_cube" + W +
                                 " AND practitioner IS NOT NULL GROUP BY practitioner ORDER BY c DESC, practitioner LIMIT 10"),
        }
        r = {k: j.result() for k, j in jobs.items()}
        m = r["main"]
        return {
            "total": int(m[0]), "avg_age": num(m[1]), "avg_bmi": num(m[2]), "vitals_n": int(m[3]),
            "d_min": m[4].isoformat() if m[4] else None, "d_max": m[5].isoformat() if m[5] else None,
            "locations": int(m[6]), "practitioners": int(m[7]), "loc_rows": int(m[8]), "prac_rows": int(m[9]),
            "months": {k: int(c) for k, c in r["months"]},
            "bmi": {k: int(c) for k, c in r["bmi"]},
            "ages": {k: int(c) for k, c in r["ages"]},
            "genders": {k: int(c) for k, c in r["genders"]},
            "loc_top": [{"label": k, "count": int(c)} for k, c in r["loc"]],
            "prac_top": [{"label": k, "count": int(c)} for k, c in r["prac"]],
        }
    return cached(_fkey("dash", f), go)


def options(pool, f):
    def go():
        city, nb = _s(f, "city"), _s(f, "neighborhood")

        def col(sql, params=()):
            return [r[0] for r in _run(pool, sql, params)]

        base = "FROM dl_cube WHERE n > 0"
        j = {
            "genders": _EXEC.submit(col, f"SELECT DISTINCT gender {base} AND gender IS NOT NULL ORDER BY gender"),
            "blank": _EXEC.submit(_run, pool, f"SELECT 1 {base} AND gender IS NULL LIMIT 1", None, True),
            "cities": _EXEC.submit(col, f"SELECT DISTINCT city {base} ORDER BY city"),
            "nbs": _EXEC.submit(col, f"SELECT DISTINCT neighborhood {base}" + (" AND city = %s" if city else "") +
                                " ORDER BY neighborhood", (city,) if city else ()),
            "sites": _EXEC.submit(col, f"SELECT DISTINCT location {base} AND location IS NOT NULL" +
                                  (" AND city = %s" if city else "") + (" AND neighborhood = %s" if nb else "") +
                                  " ORDER BY location", tuple(x for x in (city, nb) if x)),
            "pracs": _EXEC.submit(col, f"SELECT DISTINCT practitioner {base} AND practitioner IS NOT NULL ORDER BY practitioner"),
        }
        return {"genders": j["genders"].result(), "has_blank": j["blank"].result() is not None,
                "cities": j["cities"].result(), "neighborhoods": j["nbs"].result(),
                "sites": j["sites"].result(), "practitioners": j["pracs"].result()}
    key = f"opt:{_s(f, 'city')}|{_s(f, 'neighborhood')}"
    return cached(key, go)


def sample(pool, f):
    def go():
        p1 = []
        tot = _run(pool, "SELECT COALESCE(SUM(n_samp),0) FROM dl_cube WHERE " + " AND ".join(cube_conds(f, p1)),
                   p1, True)[0]
        tot = int(tot)
        B = BUCKETS if tot <= SAMPLE_TARGET else max(1, math.ceil(BUCKETS * SAMPLE_TARGET / tot))
        p2 = []
        conds = slim_conds(f, p2) + raw_band_conds(f, p2)
        if B < BUCKETS:
            conds.append("bkt < %s"); p2.append(B)
        sql = ("SELECT id, d, age, bmi, gender, city, neighborhood, location, practitioner, blood_sugar, "
               "bp_systolic, bp_diastolic, cholesterol FROM dl_vsample"
               + (" WHERE " + " AND ".join(conds) if conds else "") + f" LIMIT {SAMPLE_MAX}")
        rows = _run(pool, sql, p2)
        keys = ["id", "exam_date", "age", "bmi", "gender", "city", "neighborhood", "location", "practitioner",
                "blood_sugar", "bp_systolic", "bp_diastolic", "cholesterol"]
        out = []
        for r in rows:
            d = dict(zip(keys, r))
            d["exam_date"] = d["exam_date"].isoformat() if d["exam_date"] else None
            for k in ("age", "bmi", "blood_sugar", "bp_systolic", "bp_diastolic", "cholesterol"):
                d[k] = num(d[k])
            out.append(d)
        return out
    return cached(_fkey("sample", f), go)


def vital_bounds(pool):
    def go():
        parts = []
        for key, col in RAW_COL.items():
            lo, hi = {"glu": (20, 1000), "sys": (50, 300), "dia": (30, 200), "chol": (50, 800)}[key]
            parts.append(f"MIN(CASE WHEN {col} BETWEEN {lo} AND {hi} THEN {col} END), "
                         f"MAX(CASE WHEN {col} BETWEEN {lo} AND {hi} THEN {col} END)")
        r = _run(pool, "SELECT " + ", ".join(parts) + " FROM dl_vsample", None, True)
        out = {}
        for i, key in enumerate(RAW_COL):
            out[key] = {"min": num(r[2 * i]), "max": num(r[2 * i + 1])}
        return out
    return cached("vbounds", go)


def _page_conds(f, params):
    c = []
    d1, d2 = _date(f, "from"), _date(f, "to")
    if d1:
        c.append("p.exam_date >= %s"); params.append(d1)
    if d2:
        c.append("p.exam_date <= %s"); params.append(d2)
    g = f.get("gender", "all")
    if g not in (None, "", "all"):
        if g == "__blank__":
            c.append("NULLIF(p.gender,'') IS NULL")
        else:
            c.append("p.gender = %s"); params.append(str(g))
    v = _s(f, "city")
    if v is not None:
        c.append("COALESCE(NULLIF(p.city,''),'Unknown') = %s"); params.append(v)
    v = _s(f, "neighborhood")
    if v is not None:
        c.append("COALESCE(NULLIF(p.neighborhood,''),'Not Specified') = %s"); params.append(v)
    for k, col in (("location", "p.location"), ("practitioner", "p.practitioner")):
        v = _s(f, k)
        if v is not None:
            c.append(f"{col} = %s"); params.append(v)
    v = _s(f, "bmi")
    if v is not None:
        bx = BMI_X
        c.append({"Underweight": f"({bx}) < 18.5", "Normal": f"({bx}) >= 18.5 AND ({bx}) < 25",
                  "Overweight": f"({bx}) >= 25 AND ({bx}) < 30", "Obese": f"({bx}) >= 30",
                  "Unknown": f"({bx}) IS NULL"}.get(v, "1=0"))
    v = _s(f, "age")
    if v is not None:
        c.append({"0-12": "p.age > 0 AND p.age <= 12", "13-18": "p.age > 12 AND p.age <= 18",
                  "19-30": "p.age > 18 AND p.age <= 30", "31-45": "p.age > 30 AND p.age <= 45",
                  "46-60": "p.age > 45 AND p.age <= 60", "60+": "p.age > 60",
                  "Unknown": "(p.age IS NULL OR p.age <= 0)"}.get(v, "1=0"))
    v = _s(f, "skin_type")
    if v is not None:
        c.append(f"{SKIN_X} = %s"); params.append(v)
    v = _s(f, "has_children")
    if v is not None:
        c.append(f"({CHILD_X}) = %s"); params.append(v)
    c += raw_band_conds(f, params, "p.")
    q = (f.get("q") or "").strip()
    if q:
        like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        c.append("(p.full_name LIKE %s OR p.phone LIKE %s OR p.national_id LIKE %s OR p.location LIKE %s "
                 "OR p.practitioner LIKE %s)")
        params += [like] * 5
    return c


def page(pool, f, lim=200):
    lim = max(1, min(int(lim or 200), 1000))
    params = []
    conds = _page_conds(f, params)
    cols = ", ".join("p." + c for c in PATIENT_COLS)
    sql = (f"SELECT {cols} FROM patients p" + (" WHERE " + " AND ".join(conds) if conds else "") +
           f" ORDER BY p.exam_date DESC, p.id DESC LIMIT {lim}")
    rows = _run(pool, sql, params)
    return [row_to_dict(r) for r in rows]


def row_to_dict(r, cols=PATIENT_COLS):
    d = dict(zip(cols, r))
    for k, v in list(d.items()):
        if isinstance(v, (datetime, date)):
            d[k] = v.isoformat()[:19] if isinstance(v, datetime) else v.isoformat()
        elif isinstance(v, Decimal):
            d[k] = num(v)
    return d
