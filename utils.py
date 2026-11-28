"""
================================================================================
 SHARED UTILITIES
================================================================================
Small, dependency-light helpers used by both preprocessing.py and eda.py /
analytics.py. Nothing in this file knows about a specific data source or the
frontend -- it's pure plumbing:

    - column-name normalization (used to match raw source columns to the
      standardized schema via alias lookup)
    - Arabic letter-form normalization (used on name/location/practitioner
      text)
    - mixed-format date parsing (ISO, D/M/Y, Excel serial, Hijri)
    - a JSON-safety converter so every analytics/EDA function can return
      plain dict/list/str/int/float/None and be handed straight to
      `json.dumps()` or a FastAPI response model later, with no leftover
      numpy scalars, pandas Timestamps, NaN, or Infinity.
================================================================================
"""

import re
import math
import unicodedata
from datetime import datetime, date

import numpy as np
import pandas as pd

try:
    from hijridate import Hijri
    HIJRI_AVAILABLE = True
except ImportError:
    HIJRI_AVAILABLE = False
    import warnings
    warnings.warn(
        "hijridate is not installed -- Hijri-calendar exam/birth dates will be "
        "silently dropped to missing (see parse_mixed_date()'s "
        "hijri_unavailable_raw / preprocessing's '<col>_hijri_unavailable' "
        "report entries). Install with `pip install hijridate` before running "
        "against sources containing Hijri dates.",
        RuntimeWarning,
        stacklevel=2,
    )


# ==============================================================================
# COLUMN NAME NORMALIZATION
# ==============================================================================

def normalize_col_name(col):
    """'Height (cm)' -> 'height_cm'; strips diacritics/parens/extra spaces.
    Used to match a raw source column name against COLUMN_ALIASES regardless
    of casing, punctuation, or spacing differences across source files.

    Also unifies Arabic letter-form variants (ا/أ/إ/آ, ي/ى, ه/ة) via
    normalize_arabic_letters() before the rest of normalization runs. Without
    this, an alias hand-typed with one letter form (e.g. COLUMN_ALIASES'
    "النوع_ذكر_انثى", plain alef) would never match a real header typed with
    a different, equally-valid form (e.g. "النوع ( ذكر - أنثى )", hamza form)
    -- exactly the bug that silently dropped the gender column for one real
    source file. Both the alias-table keys and the incoming header go
    through this same function, so they stay in sync by construction."""
    col = str(col).strip()
    col = unicodedata.normalize("NFKC", col)
    col = normalize_arabic_letters(col)
    col = re.sub(r"[()\[\]]", "", col)
    col = col.lower()
    col = re.sub(r"[\s\-/]+", "_", col)
    col = re.sub(r"_+", "_", col).strip("_")
    return col


# ==============================================================================
# ARABIC TEXT NORMALIZATION
# ==============================================================================

def normalize_arabic_letters(text):
    """
    Unifies common Arabic letter-form variants that represent the same
    underlying letter but get typed inconsistently across data-entry
    systems/people:
        ا, أ, إ, آ  (alef + hamza/madda variants)  -> ا
        ى, ي        (alef maksura vs yeh)           -> ي
        ة, ه        (teh marbuta vs heh)             -> ه
    This is a mechanical, letter-level normalization (not semantic merging
    of different names/places that happen to look similar).
    """
    if pd.isna(text):
        return text
    s = str(text)
    s = re.sub(r"[أإآ]", "ا", s)
    s = s.replace("ى", "ي")
    s = s.replace("ة", "ه")
    return s


def normalize_unicode_whitespace(text):
    """NFKC-normalize + strip. Fixes invisible spacing/encoding differences
    (e.g. non-breaking spaces) without touching visible content."""
    if pd.isna(text):
        return text
    return unicodedata.normalize("NFKC", str(text).strip())


# ==============================================================================
# NUMERIC COERCION
# ==============================================================================

def coerce_numeric(series):
    """Strip common formatting artifacts ('170 cm', '70,5') then to_numeric.
    Unresolvable values (garbage like '1.700.5') become NaN rather than
    raising, so one bad cell never crashes the whole column conversion."""
    def clean(v):
        if pd.isna(v):
            return np.nan
        if isinstance(v, (int, float)):
            return v
        s = str(v).strip()
        s = re.sub(r"[^\d\.\-,]", "", s)  # drop units/letters
        s = s.replace(",", ".")
        if s.count(".") > 1:  # e.g. "1.700.5" garbage -> unresolvable
            return np.nan
        try:
            return float(s)
        except ValueError:
            return np.nan
    return series.map(clean)


# ==============================================================================
# MIXED-FORMAT DATE PARSING (ISO / D-M-Y / Excel serial / Hijri)
# ==============================================================================

PLAUSIBLE_YEAR_RANGE = (2000, 2027)   # plausible Gregorian year for this project
HIJRI_YEAR_RANGE = (1350, 1460)       # plausible Hijri year (~1931-2038 CE)


def convert_hijri_string_to_gregorian(day, month, year):
    """Converts a Hijri (Islamic calendar) date to its approximate Gregorian
    equivalent via the `hijridate` tabular calendar. Returns pd.NaT if the
    library isn't installed or the date is invalid."""
    if not HIJRI_AVAILABLE:
        return pd.NaT
    try:
        g = Hijri(int(year), int(month), int(day)).to_gregorian()
        y, m, d = g.datetuple()
        return pd.Timestamp(year=y, month=m, day=d)
    except Exception:
        return pd.NaT


def parse_mixed_date(series, year_range=PLAUSIBLE_YEAR_RANGE,
                      hijri_year_range=HIJRI_YEAR_RANGE):
    """
    Handles mixed date representations: ISO strings ('2026-07-26'),
    'D/M/YYYY' strings, Excel serial integers, native datetime objects, and
    'D/M/YYYY' strings where YYYY is actually a Hijri year (e.g.
    '19/7/1446') -- detected by the year falling in `hijri_year_range` and
    converted via convert_hijri_string_to_gregorian() rather than being
    misread as a literal (wrong) Gregorian date.

    Anything left over that still can't be resolved to a plausible
    Gregorian date is set to missing and returned in `unparseable_raw` --
    never silently guessed.

    A raw value that DID match the Hijri D/M/Y-with-plausible-Hijri-year
    pattern, but still couldn't be converted, is additionally recorded in
    `hijri_unavailable_raw` when this happened solely because the optional
    `hijridate` package isn't installed (HIJRI_AVAILABLE is False). This is
    a distinct failure mode from "genuinely not a recognizable date" --
    conflating the two previously produced a report reason ("not a
    recognizable Hijri date either") that was factually wrong whenever the
    real cause was a missing dependency, not bad data.

    Returns (parsed_series, unparseable_raw, hijri_converted,
    hijri_unavailable_raw).
    """
    unparseable_raw = []
    hijri_converted = []
    hijri_unavailable_raw = []

    def try_dmy_parts(s):
        m = re.match(r"^(\d{1,2})[/\-](\d{1,2})[/\-](\d{3,4})$", s)
        if m:
            return int(m.group(1)), int(m.group(2)), int(m.group(3))
        return None

    def parse_one(v):
        if pd.isna(v):
            return pd.NaT

        if isinstance(v, (pd.Timestamp, datetime, date)):
            ts = pd.Timestamp(v)
            if year_range[0] <= ts.year <= year_range[1]:
                return ts
            unparseable_raw.append(v)
            return pd.NaT

        if isinstance(v, (int, float)) and not isinstance(v, bool):
            try:
                ts = pd.Timestamp("1899-12-30") + pd.to_timedelta(int(v), unit="D")
                if year_range[0] <= ts.year <= year_range[1]:
                    return ts
            except Exception:
                pass
            unparseable_raw.append(v)
            return pd.NaT

        s = str(v).strip()

        # 1) try standard Gregorian formats first
        ts = pd.NaT
        for fmt in ("%Y-%m-%d", "%d/%m/%Y", "%m/%d/%Y", "%Y/%m/%d"):
            try:
                ts = pd.to_datetime(s, format=fmt)
                break
            except (ValueError, TypeError):
                continue
        if pd.isna(ts):
            ts = pd.to_datetime(s, errors="coerce", dayfirst=True)

        if pd.notna(ts) and year_range[0] <= ts.year <= year_range[1]:
            return ts

        # 2) Gregorian parse failed or gave an implausible year -- check if
        #    the raw string looks like a D/M/Y date with a Hijri-range year
        parts = try_dmy_parts(s)
        if parts:
            d, m, y = parts
            if hijri_year_range[0] <= y <= hijri_year_range[1]:
                if not HIJRI_AVAILABLE:
                    # Matches the Hijri pattern -- this is very likely a
                    # genuine, convertible date, just not convertible right
                    # now because the library isn't installed. Record it
                    # separately so the report can say so honestly instead
                    # of implying the date itself was invalid.
                    hijri_unavailable_raw.append(v)
                    unparseable_raw.append(v)
                    return pd.NaT
                converted = convert_hijri_string_to_gregorian(d, m, y)
                if pd.notna(converted):
                    hijri_converted.append((s, converted))
                    return converted

        unparseable_raw.append(v)
        return pd.NaT

    parsed = series.map(parse_one)
    return parsed, unparseable_raw, hijri_converted, hijri_unavailable_raw


def split_bp_reading(series):
    """'122:91' -> (122, 91); '130' -> (130, NaN). Returns two Series."""
    sys_vals, dia_vals = [], []
    for v in series:
        if pd.isna(v):
            sys_vals.append(np.nan)
            dia_vals.append(np.nan)
            continue
        s = str(v).strip()
        m = re.match(r"^(\d+)\s*[:/\-]\s*(\d+)$", s)
        if m:
            sys_vals.append(float(m.group(1)))
            dia_vals.append(float(m.group(2)))
        else:
            num = coerce_numeric(pd.Series([s])).iloc[0]
            sys_vals.append(num)
            dia_vals.append(np.nan)
    return (pd.Series(sys_vals, index=series.index),
            pd.Series(dia_vals, index=series.index))


# ==============================================================================
# JSON-SAFETY  (numpy / pandas / NaN / Infinity -> plain JSON-serializable)
# ==============================================================================

def to_json_safe(obj):
    """
    Recursively converts numpy scalars, pandas Series/DataFrame/Timestamp/
    NaT/Categorical, NaN, and +/-Infinity into plain, JSON-serializable
    Python types (dict, list, str, int, float, bool, None).

    This is the single choke point every analytics/EDA function's return
    value should pass through before being handed to an API layer, so
    `json.dumps(to_json_safe(result))` always succeeds regardless of what
    pandas/numpy types leaked in internally.

    Rules:
      - NaN / NaT / Infinity -> None (JSON has no native NaN/Inf)
      - numpy int/float/bool  -> python int/float/bool
      - pandas Timestamp/date -> ISO 8601 string
      - pandas Series         -> list
      - pandas DataFrame      -> list of row-dicts (records)
      - pandas Index          -> list
      - dict / list / tuple   -> recursed into
      - everything else       -> returned unchanged (str, int, float, bool, None)
    """
    # scalars that need NaN/Inf handling first
    if obj is None:
        return None
    if isinstance(obj, float):
        if math.isnan(obj) or math.isinf(obj):
            return None
        return obj
    if isinstance(obj, (np.floating,)):
        v = float(obj)
        return None if (math.isnan(v) or math.isinf(v)) else v
    if isinstance(obj, (np.integer,)):
        return int(obj)
    if isinstance(obj, (np.bool_,)):
        return bool(obj)
    if obj is pd.NaT:
        return None
    try:
        if pd.isna(obj):
            return None
    except (TypeError, ValueError):
        pass  # obj isn't a scalar pd.isna can evaluate (e.g. a list) -- fine

    if isinstance(obj, (pd.Timestamp, datetime, date)):
        return obj.isoformat()

    if isinstance(obj, pd.DataFrame):
        return to_json_safe(obj.to_dict(orient="records"))
    if isinstance(obj, (pd.Series, pd.Index)):
        return to_json_safe(obj.tolist())
    if isinstance(obj, pd.Categorical):
        return to_json_safe(list(obj))

    if isinstance(obj, dict):
        return {str(k): to_json_safe(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple, set)):
        return [to_json_safe(v) for v in obj]

    return obj
