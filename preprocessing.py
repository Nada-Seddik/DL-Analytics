"""
================================================================================
 HEALTH SCREENING DATA -- PREPROCESSING
================================================================================
Turns one or more raw, heterogeneously-formatted health-examination
DataFrames (English or Arabic columns, mixed date formats, mixed units)
into a single standardized, analysis-ready DataFrame.

PUBLIC ENTRY POINT
-------------------------------------------------------------------------------
    clean_df = preprocess_data(df)

`df` is any already-loaded pandas DataFrame (one raw source file / sheet).
This function does NOT read files from disk and does NOT know about upload
mechanics -- getting bytes into a DataFrame is the caller's job (a notebook,
a script, or later an API endpoint). That separation is what lets this
module be reused unchanged behind a REST API later.

MULTI-SOURCE PROJECTS
-------------------------------------------------------------------------------
This project ingests several source files with different column layouts.
For that scenario, compose the lower-level functions instead of calling
`preprocess_data` in isolation:

    standardized = [
        standardize_source(df1, source_id="examinations"),
        standardize_source(df2, source_id="sokkar_crm"),
        standardize_source(df3, source_id="sokkar_sheet1_bp"),
    ]
    combined = combine_sources(standardized)
    clean_df = finalize_dataset(combined)

`preprocess_data(df)` is exactly `finalize_dataset(standardize_source(df))`
for the common single-source case.

HOW TO ADD A NEW SOURCE FILE LAYOUT
-------------------------------------------------------------------------------
1. If its columns are already covered by COLUMN_ALIASES, nothing else to do
   -- new columns are auto-detected via alias matching.
2. If the file uses column names / a layout the auto-mapper can't resolve,
   add one entry to SOURCE_REGISTRY (rename dict, keyed by source_id) or
   pass an explicit `rename_map=` to `standardize_source()`.
================================================================================
"""

import re

import numpy as np
import pandas as pd

from utils import (
    normalize_col_name,
    normalize_arabic_letters,
    normalize_unicode_whitespace,
    coerce_numeric,
    parse_mixed_date,
    split_bp_reading,
    PLAUSIBLE_YEAR_RANGE,
)

try:
    from rapidfuzz import fuzz
    RAPIDFUZZ_AVAILABLE = True
except ImportError:
    RAPIDFUZZ_AVAILABLE = False


# ==============================================================================
# 1. STANDARDIZED SCHEMA + CONFIGURATION
# ==============================================================================
# Required = the fields the rest of the project depends on for a record to be
#             analytically usable at all.
# Optional  = kept when present, filled with NaN when absent. Never required.

OPTIONAL_FIELDS = [
    "full_name", "phone", "age", "birth_date", "gender", "bmi",
    "blood_sugar_mgdl", "blood_pressure_systolic", "blood_pressure_diastolic",
    "practitioner_name", "location_name", "exam_date",
]
CORE_MEASUREMENT_FIELDS = ["height_cm", "weight_kg"]
STANDARD_SCHEMA = CORE_MEASUREMENT_FIELDS + OPTIONAL_FIELDS + ["data_source"]

# Fields validate_required_columns() checks for by default. Passed explicitly
# to preprocess_data()/standardize_source() rather than hardcoded, so a
# BP-only or name-only source can opt out (required_fields=()).
DEFAULT_REQUIRED_FIELDS = ("height_cm", "weight_kg")

# ---- Column alias mapping ----------------------------------------------------
# Left = standardized field. Right = every raw column-name variant seen so far
# (already normalized: lowercase, underscores, no diacritics/parentheses --
# see normalize_col_name()). Add new variants here as new sources arrive.
COLUMN_ALIASES = {
    "full_name":        ["fullname", "full_name", "name", "الاسم", "الأسم", "patient_name"],
    "phone":            ["phone", "mobile", "رقم_الجوال", "phone_number"],
    "email":            ["email", "e_mail", "الايميل", "الإيميل"],
    "national_id":      ["id", "national_id", "nationalid"],
    "age":              ["age", "العمر"],
    "birth_date":       ["birth_date", "birthdate", "date_of_birth", "dob",
                          "تاريخ_الميلاد", "تاريخ_ميلاد"],
    "gender":           ["gender", "sex", "النوع_ذكر_انثى", "النوع", "الجنس"],
    "height_cm":        ["height", "height_cm", "الطول", "patient_height"],
    "weight_kg":        ["weight", "weight_kg", "الوزن", "patient_weight"],
    "bmi":              ["bmi", "body_mass_index"],
    "blood_sugar_mgdl": ["blood_sugar", "sugar", "glucose", "سكر_الدم", "السكر"],
    "blood_pressure_systolic": ["blood_pressure", "bp", "bp_systolic",
                                 "systolic", "ضغط_الدم", "الضغط"],
    "blood_pressure_diastolic": ["bp_diastolic", "diastolic"],
    "cholesterol_mgdl": ["cholesterol", "كوليسترول"],
    "practitioner_name": ["healthpractitionername", "practitioner",
                           "practitioner_name", "doctor", "اسم_الممارس_الصحي"],
    "location_name":    ["locationname", "location", "location_name",
                          "مكان_الخدمة", "branch", "موقع_الفحص"],
    "exam_date":        ["date", "exam_date", "visit_date", "التاريخ", "تاريخ_الفحص"],
    # ---- Fields new to the "final data structure" source (78.7k-row
    # merged schema, ملف_معلومات_الداتا.xlsx). Each is a genuinely new
    # standardized field -- none previously existed. CONFIRMED against the
    # full 78,713-row production file (not a partial sample): `city` and
    # `obesity_actions_taken` carry real, varied values; `marital_status`,
    # `family_size`, `workplace`, `skin_disease`, and `skin_type` are each
    # populated in exactly 1 of 78,713 rows (the rest are the missing token
    # "-"); `obesity_medications` is populated in ZERO rows. Kept in the
    # schema anyway (not dropped) in case a future export from the same
    # intake form populates them -- see FINAL_COLUMN_ORDER and NUMERIC_FIELDS.
    "city":             ["city", "المدينه", "المدينة"],
    "neighborhood":      ["neighborhood", "district", "الحي"],
    "marital_status":   ["marital_status", "الحاله_الاجتماعيه"],
    "family_size":      ["family_size", "household_size", "عدد_افراد_الاسره"],
    "workplace":        ["workplace", "work_environment", "مكان_العمل"],
    "skin_disease":     ["skin_disease", "مرض_جلدي"],
    "skin_type":        ["skin_type", "نوع_البشره"],
    # "هل لديك أطفال" (Do you have children?) -> normalized "هل_لديك_اطفال".
    # Values seen: "yes" or blank (one row holds a number, "20").
    "has_children":     ["has_children", "children", "هل_لديك_اطفال", "لديك_اطفال", "الاطفال"],
    "obesity_actions_taken": ["obesity_actions_taken", "اتخذت_اجراءات_لمكافحه_السمنه"],
    "obesity_medications":   ["obesity_medications", "ادويه_علاج_السمنه"],
}

# ---- Known source layouts -----------------------------------------------------
# Explicit rename dicts for sources whose raw column names the generic
# alias-matcher can't (or shouldn't have to) resolve on its own. Keyed by
# source_id; passed to standardize_source(df, source_id=...) or matched
# automatically if the caller supplies the same source_id used here.
SOURCE_REGISTRY = {
    "examinations": {
        "FullName": "full_name",
        "HealthPractitionerName": "practitioner_name",
        "LocationName": "location_name",
        "Date": "exam_date",
        "Age": "age",
        "BMI": "bmi",
        "Phone": "phone",
        "Weight": "weight_kg",
        "Height": "height_cm",
    },
    "sokkar_crm": {
        "الرقم": None,  # source-native ID column -- intentionally dropped
        "الأسم ": "full_name",
        "الأسم": "full_name",
        "رقم الجوال": "phone",
        "العمر": "age",
        "الطول": "height_cm",
        "الوزن": "weight_kg",
        "سكر الدم": "blood_sugar_mgdl",
        "ضغط الدم": "blood_pressure_systolic",
        "مكان الخدمة": "location_name",
        "النوع ( ذكر - أنثى )": "gender",
        "التاريخ": "exam_date",
    },
}

# ---- Unit configuration -------------------------------------------------------
# If a source reports height/weight in different units, set that here per
# source_id rather than guessing.
HEIGHT_UNIT_BY_SOURCE = {}   # e.g. {"new_source_id": "in"} for inches
WEIGHT_UNIT_BY_SOURCE = {}   # e.g. {"new_source_id": "lb"} for pounds
DEFAULT_HEIGHT_UNIT = "cm"
DEFAULT_WEIGHT_UNIT = "kg"

# ---- Outlier / plausibility bounds -------------------------------------------
# Fixed CLINICAL bounds (not dataset-derived statistics). A row is dropped if
# any listed column falls outside its range -- a value outside these bounds
# isn't just rare for this dataset, it's outside what's realistically
# recordable in a living patient, so it's treated as a data-entry error.
PLAUSIBLE = {
    "age": (0, 120),
    "height_cm": (40, 230),
    "weight_kg": (2, 300),
    "bmi": (10, 60),
    "blood_sugar_mgdl": (30, 600),
    "blood_pressure_systolic": (60, 260),
    "blood_pressure_diastolic": (30, 160),
    # Added for the "final data structure" source (ملف_معلومات_الداتا.xlsx).
    # Lower bound of 50 specifically excludes the literal 0 mg/dL values
    # found in that source's real data (14,031 populated rows checked;
    # min was 0, which isn't physiologically possible in a living person --
    # almost certainly a data-entry/sentinel value, not a true reading).
    # Upper bound is a generous clinical ceiling, same convention as the
    # other vitals above; not clinically reviewed -- confirm before relying
    # on it for a hard drop rather than just a flag.
    "cholesterol_mgdl": (50, 600),
}
# `parse_mixed_date()`'s default year_range (utils.PLAUSIBLE_YEAR_RANGE,
# 2000-2027) is calibrated for EXAM dates, which by definition happen now.
# Applying that same window to birth_date silently rejects every adult born
# before 2000 -- confirmed as a real bug against the "final data structure"
# source: its one populated birth_date value (1985-10-19, a perfectly valid
# date) was being flagged as "unparseable" and dropped for exactly this
# reason. birth_date needs its own, much wider range instead.
BIRTH_DATE_YEAR_RANGE = (1900, PLAUSIBLE_YEAR_RANGE[1])

OUTLIER_COLUMNS = list(PLAUSIBLE.keys())
# NOTE: `family_size` is NOT included here. Confirmed against the full
# 78,713-row "final data structure" file: only a single row has a real
# value (family_size=2) -- there isn't enough real-world diversity to set a
# defensible plausibility bound (see audit notes) -- it's coerced to
# numeric via NUMERIC_FIELDS but not outlier-checked until
# a richer sample is available to confirm a reasonable household-size range.

# ---- Missing-value tokens seen across sources ---------------------------------
# "not answered" added for the "final data structure" source
# (ملف_معلومات_الداتا.xlsx): confirmed against the full 78,713-row file to be
# an intake-form response option, appearing ONLY in the gender column
# (43,299 of 78,713 rows -- 55%), meaning a "declined to answer" choice, not
# a different kind of data. Treated the same as any other missing token
# rather than kept as its own literal string -- see DEFAULT_GENDER_FILL_VALUE
# below for why that matters.
MISSING_TOKENS = {"", "na", "n/a", "null", "none", "-", "--", "nan", "unknown",
                  "غير معروف", "not answered"}

NUMERIC_FIELDS = ["age", "height_cm", "weight_kg", "bmi", "blood_sugar_mgdl",
                   "blood_pressure_systolic", "blood_pressure_diastolic", "phone",
                   "cholesterol_mgdl", "family_size"]

ARABIC_NORMALIZE_COLUMNS = ["full_name", "location_name", "practitioner_name"]

# Raw variants seen across sources, keyed by their RAW (pre-normalization)
# spelling for readability. Built into the actual lookup used at runtime by
# passing every key through normalize_arabic_letters() below -- gender
# normalization applies that same letter-unification before the lookup
# (ى->ي, أ/إ/آ->ا), so e.g. both "انثى" and "أنثى" collapse to "انثي" first.
# Hardcoding the map's keys in already-normalized form would silently break
# the moment a new raw spelling variant showed up; building it from the
# same function that runs at lookup time keeps the two in sync by
# construction rather than by coincidence.
_GENDER_MAP_RAW = {
    "male": "male", "m": "male", "ذكر": "male",
    "female": "female", "f": "female", "انثى": "female", "أنثى": "female",
}
GENDER_MAP = {normalize_arabic_letters(k): v for k, v in _GENDER_MAP_RAW.items()}

# Default fill value for genuinely blank/missing gender cells (see
# fill_missing_gender()). Named/configurable rather than hardcoded inline,
# per project convention.
#
# CHANGED for the "final data structure" source (ملف_معلومات_الداتا.xlsx).
# This used to be "female" -- a reasonable-looking default when missing
# gender was rare. In the full 78,713-row file it is not rare: 14,031 rows
# (18%) have a genuinely blank gender cell, and another 43,299 rows (55%,
# now folded into "missing" via the "not answered" MISSING_TOKENS entry
# above) explicitly declined to answer. Silently labeling that much of a
# health-screening dataset as one specific sex would materially distort any
# gender-based KPI (e.g. obesity-by-gender). "Unknown" is now the fill
# value -- an honest label meaning "not recorded", not a specific sex --
# so gender-based analytics can see and exclude/handle it rather than being
# quietly skewed by an assumption. CONFIRM this matches how the dashboard/
# analytics layer should treat a third gender category before relying on it.
DEFAULT_GENDER_FILL_VALUE = "Unknown"

FUZZY_NAME_SIMILARITY_THRESHOLD = 90  # 0-100 scale (rapidfuzz.fuzz.ratio)

# Final column order for the analysis-ready output. Columns not in this list
# (data_source, source_file, validation flags, a source-native ID, etc.) are
# preserved but appended after these -- nothing is silently dropped. Per
# project decision, no record_id is generated or included: a sequential ID
# regenerated after sorting is unstable across runs and adds no information
# an API consumer can't derive itself (row position / exam_date).
FINAL_COLUMN_ORDER = [
    "exam_date", "full_name", "gender", "phone", "email", "national_id",
    "height_cm", "weight_kg",
    "birth_date", "age", "age_group", "bmi", "blood_sugar_mgdl",
    "blood_pressure_systolic", "blood_pressure_diastolic", "cholesterol_mgdl",
    "bmi_category", "practitioner_name",
    "location_name", "city", "neighborhood", "venue_name",
    # New demographic/clinical fields from the "final data structure"
    # source. Kept at the end of the standard order (not dropped, not
    # reordered to the front): confirmed against the full production file
    # that all but `obesity_actions_taken` are effectively unpopulated in
    # this particular source (see COLUMN_ALIASES comment above) -- kept in
    # case a future export populates them.
    "marital_status", "family_size", "has_children", "workplace", "skin_disease", "skin_type",
    "obesity_actions_taken", "obesity_medications",
]

# ---- Known non-real placeholder values seen in raw phone columns -----------
# Confirmed in the "final data structure" source: "500000000" (3,457 rows,
# 4.4%) and "555555555" (70 rows) are round, repeated numbers that are not
# plausible as real individual mobile numbers -- almost certainly a default/
# sentinel value used by an intake form when a real number wasn't captured.
# Flagged (see flag_known_sentinel_phones()), never silently dropped or
# nulled -- confirm with the data source before deciding how to treat them
# (e.g. whether they should be excluded from duplicate-detection keys, since
# treating a shared sentinel number as a real match would create false
# duplicate-person links across otherwise-unrelated records).
KNOWN_SENTINEL_PHONES = {500000000, 555555555}


# ==============================================================================
# 2. VALIDATION
# ==============================================================================

def validate_input_df(df):
    """Raises a clear error if `df` isn't a usable, non-empty DataFrame.
    This is deliberately separate from validate_required_columns() below --
    a completely empty/malformed upload is a different failure mode than a
    well-formed file that's just missing a specific expected column."""
    if not isinstance(df, pd.DataFrame):
        raise TypeError(f"preprocess_data() requires a pandas DataFrame, got {type(df).__name__}")
    if df.shape[1] == 0:
        raise ValueError("Input DataFrame has no columns.")
    if len(df) == 0:
        raise ValueError("Input DataFrame has no rows.")


def validate_required_columns(df, required_fields):
    """
    Raises a clear ValueError naming exactly which standardized fields are
    missing, if any field in `required_fields` isn't present in `df` after
    column-alias mapping. Pass `required_fields=()` to skip this check
    entirely (e.g. for a source that's legitimately missing height/weight,
    such as a blood-pressure-only sheet).
    """
    missing = [f for f in required_fields if f not in df.columns]
    if missing:
        raise ValueError(
            f"Required standardized column(s) missing after column mapping: "
            f"{missing}. Present columns: {list(df.columns)}. If this source "
            f"legitimately doesn't have these fields, call with "
            f"required_fields=() or a subset that excludes them."
        )


# ==============================================================================
# 3. COLUMN MAPPING
# ==============================================================================

def _build_alias_lookup():
    lookup = {}
    for std_field, aliases in COLUMN_ALIASES.items():
        for a in aliases:
            lookup[normalize_col_name(a)] = std_field
    return lookup


_ALIAS_LOOKUP = _build_alias_lookup()

# A `source_id` passed in by an upload/ingestion caller is only trusted as a
# literal SOURCE_REGISTRY key if it matches one exactly (kept for existing
# explicit callers, e.g. notebooks/tests that already pass
# source_id="sokkar_crm"). Real upload filenames vary run to run (a fresh
# export is never byte-identical to the last one -- e.g.
# "examinations_2026-07-01_2026-09-18.xlsx" changes on every export), so a
# filename-derived id will essentially never equal a registry key in
# production. resolve_source_id() instead matches on the raw COLUMN-NAME
# SIGNATURE of the file, which *is* stable across repeated exports of "the
# same kind of file" even when the filename or sheet name isn't.
SOURCE_SIGNATURE_MATCH_THRESHOLD = 0.8


def resolve_source_id(df, source_id=None):
    """
    Determines which SOURCE_REGISTRY entry (if any) actually applies to `df`.

    1. If `source_id` is already an exact SOURCE_REGISTRY key, use it as-is
       (backward compatible with existing explicit calls).
    2. Otherwise, compare `df`'s raw column names against every registered
       source's known column set and pick the best match, provided at least
       `SOURCE_SIGNATURE_MATCH_THRESHOLD` of that source's registered columns
       are actually present in `df`. This is what makes registry matching
       survive filename changes on the real upload path.
    3. If nothing matches confidently, returns None -- generic
       COLUMN_ALIASES-based matching in map_columns() still applies on top
       of this and is unaffected.
    """
    if source_id in SOURCE_REGISTRY:
        return source_id

    cols = set(df.columns)
    best_id, best_score = None, 0.0
    for reg_id, rename_map in SOURCE_REGISTRY.items():
        reg_cols = set(rename_map.keys())
        if not reg_cols:
            continue
        score = len(reg_cols & cols) / len(reg_cols)
        if score > best_score:
            best_id, best_score = reg_id, score

    return best_id if best_score >= SOURCE_SIGNATURE_MATCH_THRESHOLD else None


def map_columns(df, source_id=None, rename_map=None, report=None):
    """
    Renames raw columns to the standardized schema.

    Priority order:
      1. An explicit `rename_map` passed by the caller (highest priority).
      2. `SOURCE_REGISTRY[source_id]`, resolved via resolve_source_id() --
         either an exact source_id match, or a column-signature match that
         survives filename changes (see resolve_source_id() docstring).
      3. Generic alias-based matching (COLUMN_ALIASES) for anything left.

    A rename target of None (used by SOURCE_REGISTRY for source-native ID
    columns) drops that column intentionally. Any column that still can't be
    resolved is KEPT AS-IS (not dropped) and reported under
    `unmatched_columns` -- explicit-over-silent: nothing disappears without
    a trace.
    """
    df = df.copy()
    resolved_source_id = resolve_source_id(df, source_id)
    explicit = dict(SOURCE_REGISTRY.get(resolved_source_id, {})) if resolved_source_id else {}
    if rename_map:
        explicit.update(rename_map)

    drop_cols = [c for c, target in explicit.items() if target is None and c in df.columns]
    rename_cols = {c: target for c, target in explicit.items() if target is not None}

    df = df.drop(columns=drop_cols, errors="ignore")
    df = df.rename(columns=rename_cols)

    generic_rename = {}
    unmatched = []
    for col in df.columns:
        if col in STANDARD_SCHEMA or col in rename_cols.values():
            continue
        norm = normalize_col_name(col)
        if norm in _ALIAS_LOOKUP:
            generic_rename[col] = _ALIAS_LOOKUP[norm]
        else:
            unmatched.append(col)
    df = df.rename(columns=generic_rename)

    if report is not None:
        report["source_id_passed_in"] = source_id
        report["source_id_resolved"] = resolved_source_id
        report["dropped_source_native_columns"] = drop_cols
        report["column_renames"] = {**rename_cols, **generic_rename}
        report["unmatched_columns"] = unmatched

    return df


# ==============================================================================
# 4. MISSING VALUE STANDARDIZATION
# ==============================================================================

def standardize_missing(df, report=None):
    """Maps known missing-value tokens (MISSING_TOKENS) to real NaN across
    all text columns."""
    df = df.copy()
    before_na = df.isna().sum().sum()

    def clean_cell(v):
        if isinstance(v, str) and v.strip().lower() in MISSING_TOKENS:
            return np.nan
        return v

    for c in df.select_dtypes(include="object").columns:
        df[c] = df[c].map(clean_cell)

    if report is not None:
        report["missing_tokens_converted"] = int(df.isna().sum().sum() - before_na)
    return df


# ==============================================================================
# 5. DATA TYPE STANDARDIZATION
# ==============================================================================

def standardize_dtypes(df, report=None):
    """Coerces numeric fields, parses exam_date, and splits combined
    'systolic:diastolic' blood-pressure readings if present as a raw
    single-value column named 'blood_pressure_raw'."""
    df = df.copy()
    changes = []

    if "blood_pressure_raw" in df.columns:
        sys_s, dia_s = split_bp_reading(df["blood_pressure_raw"])
        df["blood_pressure_systolic"] = sys_s
        df["blood_pressure_diastolic"] = dia_s
        df = df.drop(columns=["blood_pressure_raw"])
        changes.append("blood_pressure_raw -> systolic/diastolic split")

    for f in NUMERIC_FIELDS:
        if f in df.columns and not pd.api.types.is_numeric_dtype(df[f]):
            df[f] = coerce_numeric(df[f])
            changes.append(f)

    for date_col in ("exam_date", "birth_date"):
        if date_col not in df.columns:
            continue
        year_range = BIRTH_DATE_YEAR_RANGE if date_col == "birth_date" else PLAUSIBLE_YEAR_RANGE
        parsed, unparseable_raw, hijri_converted, hijri_unavailable_raw = parse_mixed_date(
            df[date_col], year_range=year_range
        )
        df[date_col] = parsed
        changes.append(date_col)
        if report is not None:
            if hijri_converted:
                report[f"{date_col}_hijri_converted"] = {
                    "count": len(hijri_converted),
                    "samples": [f"{raw} -> {ts.date()}" for raw, ts in hijri_converted[:10]],
                }
            if hijri_unavailable_raw:
                # Distinct, honest reason: these rows matched a Hijri-style
                # D/M/Y pattern with a plausible Hijri year and were very
                # likely genuine, convertible dates -- they were only
                # dropped because the `hijridate` package wasn't installed
                # in this run. Surfaced loudly and separately so it's never
                # mistaken for "the data itself was invalid."
                report[f"{date_col}_hijri_unavailable"] = {
                    "count": len(hijri_unavailable_raw),
                    "samples": [str(v) for v in hijri_unavailable_raw[:10]],
                    "reason": "matched a Hijri-calendar date pattern but the 'hijridate' "
                              "package is not installed in this environment -- these were "
                              "set to missing, NOT because the dates were invalid. "
                              "Install hijridate and re-run to recover these rows.",
                }
            genuinely_unparseable = [v for v in unparseable_raw if v not in hijri_unavailable_raw]
            if genuinely_unparseable:
                report[f"{date_col}_flagged_raw_values"] = {
                    "count": len(genuinely_unparseable),
                    "samples": [str(v) for v in genuinely_unparseable[:10]],
                    "reason": "year outside plausible range and not a recognizable "
                              "Hijri date either -- set to missing rather than guessed",
                }

    for c in ("gender", "full_name"):
        if c in df.columns:
            df[c] = df[c].astype("string").str.strip()

    if changes and report is not None:
        report["dtype_conversions"] = changes
    return df


# ==============================================================================
# 5B. AGE CALCULATION FROM BIRTH DATE
# ==============================================================================

def calculate_age_from_birth_date(df, report=None):
    """
    Computes completed age as of exam_date from birth_date:

        age = exam_date.year - birth_date.year
              - ((exam_date.month, exam_date.day) < (birth_date.month, birth_date.day))

    This is the "completed years" convention (matches how age is normally
    reported in a health record) -- it does NOT just subtract years, it also
    checks whether the birthday has occurred yet relative to exam_date.

    Per project decision, the calculated value is the AUTHORITATIVE `age`
    wherever both birth_date and exam_date are present and valid: age should
    depend on a hard fact (date of birth) rather than a hand-entered number
    that may be stale, rounded, or simply wrong. The raw reported `age`
    column, if present, is NEVER used to compute or fill the final `age` --
    it is retained only as a cross-check via `age_reported_vs_calculated_diff`
    (same pattern as `bmi_reported_vs_calculated_diff` in
    calculate_bmi_from_height_weight()).

    Fallback: where birth_date or exam_date is missing/invalid (including
    birth_date falling after exam_date, which is treated as invalid rather
    than silently producing a negative age), the calculated age can't be
    determined -- `age` falls back to the raw reported value if present,
    else stays missing. Nothing is guessed.

    Reusable / automatic: this function is called from standardize_source()
    for every source, so any future upload with a birth_date column
    (recognized via COLUMN_ALIASES / SOURCE_REGISTRY, including Hijri dates
    already converted by standardize_dtypes()) gets age calculated the same
    way with no extra wiring.
    """
    df = df.copy()
    raw_age = df["age"].copy() if "age" in df.columns else pd.Series(np.nan, index=df.index)

    if "birth_date" not in df.columns or "exam_date" not in df.columns:
        df["age"] = raw_age
        if report is not None:
            report["age_summary"] = {
                "note": "birth_date and/or exam_date not available; age not "
                        "calculated, raw reported age (if any) kept as-is",
            }
        return df

    bd, ed = df["birth_date"], df["exam_date"]
    inverted = bd.notna() & ed.notna() & (bd > ed)
    valid_pair = bd.notna() & ed.notna() & ~inverted

    calc_age = pd.Series(np.nan, index=df.index, dtype="float64")
    if valid_pair.any():
        bd_v, ed_v = bd[valid_pair], ed[valid_pair]
        years = ed_v.dt.year - bd_v.dt.year
        # (month, day) tuple comparison doesn't vectorize on Series -- expressed
        # explicitly instead, but logically equivalent to:
        #   (ed.month, ed.day) < (bd.month, bd.day)  ->  birthday not yet reached
        birthday_occurred = (
            (ed_v.dt.month > bd_v.dt.month) |
            ((ed_v.dt.month == bd_v.dt.month) & (ed_v.dt.day >= bd_v.dt.day))
        )
        calc_age.loc[valid_pair] = years - (~birthday_occurred).astype(int)

    diff = (raw_age - calc_age).abs()
    both_present = raw_age.notna() & calc_age.notna()
    df["age_reported_vs_calculated_diff"] = np.where(both_present, diff, np.nan)

    df["age"] = calc_age.where(calc_age.notna(), raw_age)

    if report is not None:
        report["age_summary"] = {
            "calculated_from_birth_date": int(calc_age.notna().sum()),
            "fallback_to_raw_reported_age": int((calc_age.isna() & raw_age.notna()).sum()),
            "still_missing_age": int(df["age"].isna().sum()),
            "birth_date_after_exam_date_flagged": int(inverted.sum()),
            "reported_vs_calculated_flagged_diff_gt_1yr": int((diff.notna() & diff.gt(1)).sum()),
        }
    return df


# ==============================================================================
# 6. CATEGORICAL NORMALIZATION  (only obvious, unambiguous equivalences)
# ==============================================================================

_SKIN_TYPE_MAP_RAW = {
    "combination": "Combination", "mixed": "Combination", "مختلطة": "Combination", "مختلط": "Combination",
    "oily": "Oily", "دهنية": "Oily", "دهني": "Oily",
    "dry": "Dry", "جافة": "Dry", "جاف": "Dry",
    "sensitive": "Sensitive", "حساسة": "Sensitive", "حساس": "Sensitive",
}
SKIN_TYPE_MAP = {normalize_arabic_letters(k): v for k, v in _SKIN_TYPE_MAP_RAW.items()}
_YES = {normalize_arabic_letters(k) for k in ("yes", "y", "true", "1", "نعم", "ايوه")}
_NO = {normalize_arabic_letters(k) for k in ("no", "n", "false", "لا", "لايوجد", "لا يوجد")}
_ARABIC_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩", "0123456789")


def _normalize_skin_type(v):
    if pd.isna(v):
        return np.nan
    return SKIN_TYPE_MAP.get(normalize_arabic_letters(str(v).strip().lower()), np.nan)


def _normalize_yes_no(v):
    if pd.isna(v):
        return np.nan
    k = normalize_arabic_letters(str(v).translate(_ARABIC_DIGITS).strip().lower())
    if k.endswith(".0"):
        k = k[:-2]
    if k in _YES:
        return "Yes"
    if k in _NO:
        return "No"
    if k.isdigit():
        return "Yes" if int(k) > 0 else "No"
    return np.nan


def normalize_categoricals(df, report=None):
    """Normalizes gender to male/female where unambiguous, and applies
    Arabic letter-form + whitespace/unicode normalization to name, location,
    and practitioner columns. Never merges visually-different names/places
    that happen to look similar -- only unifies spellings that are already
    character-for-character identical once letter variants are unified."""
    df = df.copy()
    changes = {}

    if "gender" in df.columns:
        norm = df["gender"].astype("string").str.strip().str.lower().map(normalize_arabic_letters)
        mapped = norm.map(GENDER_MAP)
        unmapped_mask = norm.notna() & mapped.isna()
        if report is not None and unmapped_mask.any():
            report["unmapped_gender_values"] = sorted(df.loc[unmapped_mask, "gender"].unique().tolist())
        df["gender"] = mapped.fillna(df["gender"])
        changes["gender"] = "arabic letter-form normalization + mapped to male/female where unambiguous"

    if "location_name" in df.columns:
        df["location_name"] = df["location_name"].astype("string").str.strip().map(normalize_unicode_whitespace)
        changes["location_name"] = "whitespace/unicode normalization"

    arabic_norm_counts = {}
    for col in ARABIC_NORMALIZE_COLUMNS:
        if col not in df.columns:
            continue
        before = df[col].astype("string")
        after = before.map(normalize_arabic_letters)
        n_changed = int((before.notna() & (before != after)).sum())
        df[col] = after
        if n_changed:
            arabic_norm_counts[col] = n_changed

    # Skin type -> exactly Combination / Oily / Dry / Sensitive (the dashboard
    # filter values). Unrecognized values become NaN and are reported.
    if "skin_type" in df.columns:
        mapped = df["skin_type"].map(_normalize_skin_type)
        bad = df["skin_type"].notna() & mapped.isna()
        if report is not None and bad.any():
            report["unmapped_skin_type_values"] = sorted(df.loc[bad, "skin_type"].astype(str).unique().tolist())
        df["skin_type"] = mapped
        changes["skin_type"] = "mapped to Combination / Oily / Dry / Sensitive"

    # Has children -> Yes / No. A number is read as "how many children".
    # Blank stays NaN (not answered) here; the summary tables store it as 'No'.
    if "has_children" in df.columns:
        mapped = df["has_children"].map(_normalize_yes_no)
        bad = df["has_children"].notna() & mapped.isna()
        if report is not None and bad.any():
            report["unmapped_has_children_values"] = sorted(df.loc[bad, "has_children"].astype(str).unique().tolist())
        df["has_children"] = mapped
        changes["has_children"] = "mapped to Yes / No (number of children > 0 = Yes, 0 = No)"

    if report is not None:
        if changes:
            report["categorical_normalizations"] = changes
        if arabic_norm_counts:
            report["arabic_letter_normalizations"] = arabic_norm_counts
    return df


_ARABIC_CHAR_RE = re.compile(r"[\u0600-\u06FF]")

# Major Saudi cities, Arabic + English + common transliteration variants,
# used only to MATCH a location_name segment (see split_location_name()) --
# never to rewrite it. Matching is done after normalize_arabic_letters() +
# casefold(), so letter-form variants (جدة/جده, etc.) are handled
# automatically without needing every spelling listed here.
# NOT EXHAUSTIVE -- this is a maintained, editable list (same convention as
# COLUMN_ALIASES/GENDER_MAP above). Add a city here the same way: any
# segment matching (post-normalization) becomes `city` regardless of its
# position in the string. Add new entries as new cities appear in real data.
#
# Keyed by canonical display name -> its variant spellings, rather than one
# flat list, so a canonical label can be recovered for a city matched as a
# SUBSTRING (not a whole delimited segment) -- see _find_embedded_city() /
# the "no_delimiter" handling in split_location_name(), added for the
# "final data structure" source (ملف_معلومات_الداتا.xlsx): several of that
# source's venue names embed the city with no " - " delimiter at all (e.g.
# "تبوك بارك", "بارك مول (تبوك)"), confirmed across 7,728 rows.
CITY_REGISTRY = {
    "Riyadh": ["Riyadh", "الرياض", "رياض"],
    "Jeddah": ["Jeddah", "Jiddah", "جدة", "جده"],
    "Mecca": ["Mecca", "Makkah", "مكة", "مكه", "مكة المكرمة"],
    "Medina": ["Medina", "Madinah", "المدينة", "المدينة المنورة", "مدينة"],
    "Dammam": ["Dammam", "الدمام", "دمام"],
    "Khobar": ["Khobar", "Al Khobar", "Al-Khobar", "الخبر", "خبر"],
    "Dhahran": ["Dhahran", "الظهران", "ظهران"],
    "Taif": ["Taif", "Al Taif", "الطائف", "طائف"],
    "Abha": ["Abha", "أبها", "ابها"],
    "Jubail": ["Jubail", "Al Jubail", "الجبيل", "جبيل"],
    "Qatif": ["Qatif", "Al Qatif", "القطيف", "قطيف"],
    "Yanbu": ["Yanbu", "ينبع"],
    "Najran": ["Najran", "نجران"],
    "Hail": ["Hail", "Ha'il", "حائل", "حايل"],
    "Tabuk": ["Tabuk", "تبوك"],
    "Buraidah": ["Buraidah", "Buraydah", "بريدة", "بريده"],
    "Unaizah": ["Unaizah", "Unayzah", "عنيزة", "عنيزه"],
    "Khamis Mushait": ["Khamis Mushait", "خميس مشيط"],
    "Jazan": ["Jazan", "Jizan", "جازان", "جيزان"],
    "Al Ahsa": ["Al Ahsa", "Al-Ahsa", "Hofuf", "الأحساء", "الاحساء", "هفوف", "الهفوف"],
    "Arar": ["Arar", "عرعر"],
    "Sakaka": ["Sakaka", "سكاكا"],
    "Al Bahah": ["Al Bahah", "Al-Baha", "الباحة", "الباحه"],
    "Al Kharj": ["Al Kharj", "الخرج"],
    "Rabigh": ["Rabigh", "رابغ"],
    "Al Majmaah": ["Al Majmaah", "المجمعة", "المجمعه"],
    "Sabya": ["Sabya", "صبيا"],
    "Qurayyat": ["Qurayyat", "القريات"],
    # New city, confirmed in the "final data structure" source's embedded
    # (no-delimiter) venue strings -- "ميناء ضباء" (Duba Port), 376 rows.
    "Duba": ["Duba", "Dhiba", "ضباء", "ضبا"],
}

KNOWN_CITIES = {
    normalize_arabic_letters(v).strip().casefold()
    for variants in CITY_REGISTRY.values() for v in variants
}

# normalized variant -> canonical display name, longest variant first so a
# short variant that happens to be a substring of a longer one (none known
# today, but cheap insurance) doesn't win over a more specific match.
_CITY_CANONICAL_BY_VARIANT = dict(sorted(
    (
        (normalize_arabic_letters(v).strip().casefold(), canonical)
        for canonical, variants in CITY_REGISTRY.items() for v in variants
    ),
    key=lambda kv: len(kv[0]), reverse=True,
))


def _find_embedded_city(norm_text):
    """For a location string with NO ' - ' delimiter at all, checks whether
    exactly one known city appears as a plain substring anywhere in it
    (e.g. "تبوك" inside "تبوك بارك" / "بارك مول (تبوك)"). Returns the
    canonical city name, or None if zero or more-than-one distinct cities
    match (never guesses between ambiguous candidates). Only ever used to
    ADD a `city` value -- the original string is always kept, unmodified,
    as `venue_name` (the city name here is typically part of the venue's
    own branding, e.g. "Tabuk Park", not a separate delimited field, so
    there's nothing safe to strip out of it)."""
    hits = {canonical for variant, canonical in _CITY_CANONICAL_BY_VARIANT.items()
            if variant and variant in norm_text}
    return next(iter(hits)) if len(hits) == 1 else None


def split_location_name(df, report=None):
    """
    Splits the raw `location_name` field into `city`, `neighborhood`, and
    `venue_name`.

    IMPORTANT -- this replaces an earlier version of this function that
    assumed `city` was always the first segment and that segments were
    strictly "Arabic block, then Latin block" (city / venue_ar / venue_en).
    That assumption broke on real data outside the `examinations` source:
    confirmed real values include "لولو ماركت الامير فواز - جده" (venue
    FIRST, city LAST) and "Al Qatif - سي فرونت - حي الزهراء - Sea Front -
    Al Zahraa District" (a neighborhood embedded mid-string, in both
    languages). Position alone can no longer reliably identify city or
    neighborhood.

    New approach -- identify each field by what it *is*, not where it sits:

      1. Split on " - " (space-hyphen-space, so hyphenated names like
         "Al-Khobar" are never cut in half).
      2. CITY: every segment is compared (after Arabic letter-form
         normalization and case-folding) against `KNOWN_CITIES` -- a
         maintained list of major Saudi cities in both languages. Whichever
         segment matches, in whatever position, is `city` (the ORIGINAL raw
         segment text is kept, e.g. "جده" is kept as-is, not corrected to
         "جدة" -- KNOWN_CITIES is used only for matching, never to rewrite
         the value). If no segment matches, the FIRST segment is used as a
         fallback (the old assumption), but this is explicitly flagged
         (`city_via_positional_fallback`) since it's a guess, not a lexicon
         match. If more than one segment matches, nothing is guessed --
         `city` is left for the raw `city` column (if any) to supply, and
         the row is flagged `ambiguous_multiple_city_candidates`.
      3. NEIGHBORHOOD: among the remaining segments, any segment that
         starts with the Arabic word "حي" (e.g. "حي الزهراء") or ends with
         the English word "District" (e.g. "Al Zahraa District") is a
         neighborhood segment -- this is a real, reliable marker actually
         used in the raw data, not an inferred position. ALL such segments
         are removed from further consideration (so a bilingual pair, one
         Arabic + one English, doesn't leak the second one into
         `venue_name`); the FIRST one (original left-to-right order) becomes
         `neighborhood`, and any further ones are dropped with a count
         logged under `neighborhood_secondary_segments_dropped` (their
         information is redundant with the one that was kept).
         KNOWN LIMITATION: a neighborhood name that does NOT carry the
         literal "حي"/"District" marker (e.g. a bare "العليا" with no "حي"
         prefix) cannot be distinguished from a venue name by this rule and
         will be folded into `venue_name` instead. This matches every
         multi-segment value confirmed against real data so far, all of
         which do carry the marker -- but is worth re-checking if a future
         source uses bare neighborhood names.
      4. VENUE: whatever segments are left (city and neighborhood segments
         removed), in their original relative order, are rejoined with
         " - " into a single `venue_name` (e.g. "سي فرونت - Sea Front" for
         the Arabic+English venue pair in the example above). This replaces
         the previous separate `venue_name_ar` / `venue_name_en` fields.
      5. Zero delimiters at all (e.g. every value in the CRM file, like
         "كارفور الروضة"): the whole raw value becomes `venue_name` as-is;
         `neighborhood` is always left missing (no marker word to anchor
         on). `city` is also left missing UNLESS exactly one known city
         name is unambiguously embedded as a plain substring of the venue
         text itself -- confirmed in the "final data structure" source,
         where several venue names embed a city with no delimiter at all
         (e.g. "تبوك بارك", "بارك مول (تبوك)" -- Tabuk Park / Park Mall
         (Tabuk), 7,728 rows total). That case is flagged
         `city_embedded_no_delimiter`; the plain no-city case stays flagged
         `no_delimiter`.

    The original `location_name` column is kept as-is alongside the derived
    columns -- nothing is dropped, so the raw recorded value stays available
    for reference/audit.
    """
    if "location_name" not in df.columns:
        if report is not None:
            report["location_split"] = {
                "note": "no location_name column in this source; nothing split",
            }
        return df

    df = df.copy()
    raw = df["location_name"].astype("string")

    def _clean(x):
        if x is None:
            return pd.NA
        x = x.strip()
        return x if x else pd.NA

    def _is_arabic(s):
        return bool(_ARABIC_CHAR_RE.search(s))

    def _norm_for_match(s):
        return normalize_arabic_letters(str(s)).strip().casefold()

    def _is_neighborhood_segment(seg):
        s = seg.strip()
        if s.startswith("حي") and (len(s) == 2 or s[2] == " "):
            return True
        return s.casefold().rstrip().endswith("district")

    def _resolve(value):
        if value is None or pd.isna(value):
            return (pd.NA, pd.NA, pd.NA, "missing", 0)

        parts = [p.strip() for p in str(value).split(" - ") if p.strip()]
        if not parts:
            return (pd.NA, pd.NA, pd.NA, "missing", 0)

        if len(parts) == 1:
            # No delimiter at all -- the whole value is the venue.
            # Neighborhood is always left missing rather than guessed (no
            # marker word to anchor on in unstructured text). City is left
            # missing too UNLESS exactly one known city is unambiguously
            # embedded in the text itself (e.g. "تبوك بارك") -- see
            # _find_embedded_city().
            whole = _clean(parts[0])
            embedded_city = _find_embedded_city(_norm_for_match(parts[0]))
            if embedded_city:
                return (embedded_city, pd.NA, whole, "city_embedded_no_delimiter", 0)
            return (pd.NA, pd.NA, whole, "no_delimiter", 0)

        # ---- 1. Identify city by lexicon match, wherever it sits --------
        matches = [i for i, p in enumerate(parts) if _norm_for_match(p) in KNOWN_CITIES]
        if len(matches) == 1:
            city_idx = matches[0]
            city = _clean(parts[city_idx])
            remaining = [p for i, p in enumerate(parts) if i != city_idx]
            case_tag = "resolved"
        elif len(matches) == 0:
            # No recognized city anywhere in this value. Try the old
            # positional assumption (segment 0 = city) as a fallback, but
            # only trust it if something would still be left over for
            # `venue_name` afterwards. If every remaining segment turns out
            # to be neighborhood-marked (e.g. "بندة - حي حطين" -- a real,
            # confirmed case: venue + neighborhood, no city at all), that's
            # a strong signal segment 0 IS the venue, not a city -- forcing
            # it into `city` would both mislabel it and silently drop the
            # venue name entirely. In that case, back out of the fallback:
            # leave `city` missing and let segment 0 flow into venue_name
            # like any other non-neighborhood segment.
            candidate_city, candidate_remaining = parts[0], parts[1:]
            candidate_nb_idx = [i for i, p in enumerate(candidate_remaining) if _is_neighborhood_segment(p)]
            candidate_would_leave_venue = len(candidate_nb_idx) < len(candidate_remaining)
            if candidate_remaining and candidate_would_leave_venue:
                city = _clean(candidate_city)
                remaining = candidate_remaining
                case_tag = "city_via_positional_fallback"
            else:
                city = pd.NA
                remaining = parts
                case_tag = "city_absent_no_lexicon_match"
        else:
            city = pd.NA
            remaining = parts
            case_tag = "ambiguous_multiple_city_candidates"

        # ---- 2. Identify ALL neighborhood-marked segments, keep the first
        nb_idx = [i for i, p in enumerate(remaining) if _is_neighborhood_segment(p)]
        neighborhood = _clean(remaining[nb_idx[0]]) if nb_idx else pd.NA
        secondary_dropped = max(len(nb_idx) - 1, 0)
        venue_parts = [p for i, p in enumerate(remaining) if i not in nb_idx]

        # ---- 3. Whatever's left, in original order, is the venue --------
        venue = _clean(" - ".join(venue_parts)) if venue_parts else pd.NA

        return (city, neighborhood, venue, case_tag, secondary_dropped)

    resolved = raw.map(_resolve)
    derived_city = resolved.map(lambda t: t[0])
    derived_neighborhood = resolved.map(lambda t: t[1])
    df["venue_name"] = resolved.map(lambda t: t[2])
    case_tag = resolved.map(lambda t: t[3])
    secondary_dropped_total = int(resolved.map(lambda t: t[4]).sum())

    # A source can also supply `city`/`neighborhood` directly as their own
    # raw columns (e.g. "المدينة"/"الحي" -> city/neighborhood via
    # COLUMN_ALIASES). The direct value is authoritative when present --
    # it's what the source itself recorded, not an inference -- so it's
    # only backfilled from the derived value where genuinely missing, never
    # overwritten.
    if "city" in df.columns:
        df["city"] = df["city"].where(df["city"].notna(), derived_city)
    else:
        df["city"] = derived_city

    if "neighborhood" in df.columns:
        df["neighborhood"] = df["neighborhood"].where(df["neighborhood"].notna(), derived_neighborhood)
    else:
        df["neighborhood"] = derived_neighborhood

    if report is not None:
        report["location_split"] = {
            "resolved_city_via_lexicon": int((case_tag == "resolved").sum()),
            "city_via_positional_fallback_not_lexicon": int((case_tag == "city_via_positional_fallback").sum()),
            "city_absent_no_lexicon_match": int((case_tag == "city_absent_no_lexicon_match").sum()),
            "ambiguous_multiple_city_candidates": int((case_tag == "ambiguous_multiple_city_candidates").sum()),
            "no_delimiter_single_segment": int((case_tag == "no_delimiter").sum()),
            "city_recovered_embedded_no_delimiter": int((case_tag == "city_embedded_no_delimiter").sum()),
            "missing_location_name": int((case_tag == "missing").sum()),
            "neighborhood_secondary_segments_dropped": secondary_dropped_total,
        }
    return df


def fill_missing_gender(df, report=None, fill_value=DEFAULT_GENDER_FILL_VALUE):
    """
    Fills blank/missing `gender` cells with `fill_value` (default: "female").

    Runs AFTER normalize_categoricals(), so this only ever touches cells
    that are genuinely missing (NaN) -- a raw value that failed GENDER_MAP
    lookup (e.g. an unrecognized spelling) is left as-is and surfaces via
    `unmapped_gender_values` instead of being silently swallowed into the
    fill value. This is a default-imputation POLICY, not a correction, so
    every fill is counted in the report rather than applied invisibly.

    Does NOT create a `gender` column for a source that doesn't have one at
    all -- asserting a value for a field a source never captured is a
    bigger assumption than filling occasional blanks in a column that IS
    present, so that case is intentionally left untouched (stays NaN, same
    as before).
    """
    if "gender" not in df.columns:
        if report is not None:
            report["gender_missing_filled"] = {
                "note": "no gender column in this source; nothing filled",
                "count": 0,
            }
        return df

    df = df.copy()
    missing_mask = df["gender"].isna()
    n_filled = int(missing_mask.sum())
    if n_filled:
        df.loc[missing_mask, "gender"] = fill_value

    if report is not None:
        report["gender_missing_filled"] = {"fill_value": fill_value, "count": n_filled}
    return df


# ==============================================================================
# 7. UNIT STANDARDIZATION
# ==============================================================================

def _to_cm(series, unit):
    if unit == "cm":
        return series
    if unit == "m":
        return series * 100
    if unit == "in":
        return series * 2.54
    raise ValueError(f"Unknown height unit: {unit}")


def _to_kg(series, unit):
    if unit == "kg":
        return series
    if unit == "lb":
        return series * 0.453592
    raise ValueError(f"Unknown weight unit: {unit}")


def standardize_units(df, source_id=None, report=None):
    """Converts height/weight to cm/kg. Per-source overrides go in
    HEIGHT_UNIT_BY_SOURCE / WEIGHT_UNIT_BY_SOURCE rather than being guessed."""
    df = df.copy()
    h_unit = HEIGHT_UNIT_BY_SOURCE.get(source_id, DEFAULT_HEIGHT_UNIT)
    w_unit = WEIGHT_UNIT_BY_SOURCE.get(source_id, DEFAULT_WEIGHT_UNIT)
    if "height_cm" in df.columns:
        df["height_cm"] = _to_cm(df["height_cm"], h_unit)
    if "weight_kg" in df.columns:
        df["weight_kg"] = _to_kg(df["weight_kg"], w_unit)
    if report is not None:
        report["unit_assumptions"] = {"height_unit": h_unit, "weight_unit": w_unit}
    return df


# ==============================================================================
# 8. VALIDATION FLAGGING  (flag only -- never silently delete)
# ==============================================================================

def flag_out_of_range_values(df, report=None):
    """Adds a `{field}_flag_out_of_range` boolean column for any measurement
    outside PLAUSIBLE bounds. Flags only -- row removal is a separate,
    explicit step (drop_outlier_rows)."""
    df = df.copy()
    flags = {}
    for field, (lo, hi) in PLAUSIBLE.items():
        if field in df.columns:
            s = pd.to_numeric(df[field], errors="coerce")
            bad = s.notna() & ((s < lo) | (s > hi))
            if bad.any():
                flags[field] = int(bad.sum())
                df[f"{field}_flag_out_of_range"] = bad
    if report is not None:
        report["validation_flags"] = flags
    return df


def flag_known_sentinel_phones(df, report=None):
    """Adds `phone_flag_sentinel_placeholder` for phone numbers matching
    KNOWN_SENTINEL_PHONES (e.g. "500000000") -- round, repeated numbers that
    are not plausible as real individual mobile numbers, almost certainly a
    default value used when a real number wasn't captured. Flags only, same
    convention as flag_out_of_range_values(): these rows are NOT dropped,
    nulled, or excluded from anything automatically. In particular, this
    flag matters for drop_duplicate_rows() -- that function keys on
    full_name + phone + exam_date, and several genuinely different people
    sharing the same sentinel phone value should not silently collapse into
    what looks like one repeat visit. See drop_duplicate_rows()'s use of
    this flag."""
    if "phone" not in df.columns:
        return df
    df = df.copy()
    phone_num = pd.to_numeric(df["phone"], errors="coerce")
    is_sentinel = phone_num.isin(KNOWN_SENTINEL_PHONES)
    if is_sentinel.any():
        df["phone_flag_sentinel_placeholder"] = is_sentinel
        if report is not None:
            report["sentinel_phone_values_flagged"] = int(is_sentinel.sum())
    return df


# ==============================================================================
# 9. HEIGHT/WEIGHT SWAP DETECTION + CORRECTION
# ==============================================================================

def fix_height_weight_swap(df, report=None):
    """
    Corrects rows where height_cm and weight_kg were almost certainly entered
    in the wrong columns. Only swaps a row when ALL of the following hold:
      1. bmi calculated from the CURRENT height/weight is implausible
      2. the CURRENT weight value would be a plausible height if swapped in
      3. the CURRENT height value would be a plausible weight if swapped in
      4. bmi calculated from the SWAPPED values is plausible
    This is deliberately strict so genuine extreme-but-real values are never
    touched, only reported. This function never touches the `bmi` column
    itself either way -- swapping height/weight here changes what
    calculate_bmi_from_height_weight() will later calculate from them, but
    that recalculation happens in that separate, later step.
    """
    if "height_cm" not in df.columns or "weight_kg" not in df.columns:
        return df

    df = df.copy()
    h, w = df["height_cm"], df["weight_kg"]
    bmi_lo, bmi_hi = PLAUSIBLE["bmi"]
    h_lo, h_hi = PLAUSIBLE["height_cm"]
    w_lo, w_hi = PLAUSIBLE["weight_kg"]

    valid_pair = h.notna() & w.notna() & (h > 0) & (w > 0)
    orig_bmi = w / ((h / 100) ** 2)
    swapped_bmi = h / ((w / 100) ** 2)

    original_implausible = valid_pair & ((orig_bmi < bmi_lo) | (orig_bmi > bmi_hi))
    swap_would_be_plausible = (
        w.between(h_lo, h_hi) & h.between(w_lo, w_hi) & swapped_bmi.between(bmi_lo, bmi_hi)
    )
    swap_mask = original_implausible & swap_would_be_plausible

    n_swapped = int(swap_mask.sum())
    if n_swapped:
        df.loc[swap_mask, ["height_cm", "weight_kg"]] = df.loc[swap_mask, ["weight_kg", "height_cm"]].values
        if report is not None:
            report["height_weight_swaps_fixed"] = n_swapped

    if report is not None:
        still_implausible = original_implausible & ~swap_would_be_plausible
        if still_implausible.any():
            report["implausible_bmi_not_a_clean_swap"] = int(still_implausible.sum())
    return df


# ==============================================================================
# 10. BMI CALCULATION
# ==============================================================================

def calculate_bmi_from_height_weight(df, report=None):
    """
    Case 1: valid H & W               -> CALCULATED value is authoritative
                                          (overwrites any reported BMI).
    Case 2: BMI missing, H or W missing/invalid -> falls back to the raw
                                          reported BMI, if any; else missing.
    The raw reported value is never discarded -- it's kept for cross-check
    via `bmi_reported_vs_calculated_diff` -- but it is no longer trusted as
    the final `bmi` whenever a real height and weight are available to
    compute it directly. Same authoritative-calculated-value convention as
    `age` in calculate_age_from_birth_date() (a hand-entered/reported number
    depends on the same underlying measurement, so it should agree with it,
    not override it).

    CHANGED for the "final data structure" source (ملف_معلومات_الداتا.xlsx).
    This function used to keep any existing reported BMI untouched and only
    flag disagreement. Checked against the full 78,713-row file, reported
    BMI is EXACTLY ~2.0 higher than the height/weight-calculated value in
    43,909 rows (56%) -- a systematic inflation, not scattered noise (see
    bmi_reported_vs_calculated_diff distribution: a sharp spike at 0.0 and
    another sharp spike at ~2.0, essentially nothing in between). This is
    the same shape of bug already identified and corrected once before for
    the "examinations" source (see project notes: "systematic ~2-unit BMI
    inflation ... significantly distorted the obesity KPI"), so the
    height/weight-calculated value is now treated as authoritative here for
    the same reason: obesity-rate KPIs are computed from `bmi`, and trusting
    an inflated reported value would systematically overstate obesity. This
    was NOT re-confirmed with the original data source (no Supabase access)
    -- verify against the actual intake-device logic if that becomes
    possible.
    """
    df = df.copy()
    if "height_cm" not in df.columns or "weight_kg" not in df.columns:
        if "bmi" not in df.columns:
            df["bmi"] = np.nan
        if report is not None:
            report["bmi_summary"] = {"note": "height/weight not both available; no BMI possible"}
        return df

    if "bmi" not in df.columns:
        df["bmi"] = np.nan
    raw_bmi = df["bmi"].copy()

    h_m = df["height_cm"] / 100
    valid_hw = (df["height_cm"] > 0) & (df["weight_kg"] > 0) & h_m.notna() & df["weight_kg"].notna()
    calc_bmi = pd.Series(np.where(valid_hw, df["weight_kg"] / (h_m ** 2), np.nan), index=df.index)

    reported_valid = raw_bmi.notna()
    both_present = reported_valid & valid_hw
    diff = (raw_bmi - calc_bmi).abs()
    suspicious = both_present & diff.gt(0.5)
    df["bmi_reported_vs_calculated_diff"] = np.where(both_present, diff, np.nan)

    # Calculated value wins whenever computable; reported value is only a
    # fallback for rows where height/weight can't produce a BMI.
    df["bmi"] = calc_bmi.where(valid_hw, raw_bmi)

    if report is not None:
        invalid_hw = (~valid_hw) & (df["height_cm"].notna() | df["weight_kg"].notna())
        report["bmi_summary"] = {
            "calculated_from_height_weight": int(valid_hw.sum()),
            "fallback_to_raw_reported_bmi": int((~valid_hw & reported_valid).sum()),
            "still_missing_bmi": int(df["bmi"].isna().sum()),
            "bmi_not_calculable_invalid_height_or_weight": int((invalid_hw & df["bmi"].isna()).sum()),
            "reported_bmi_overridden_by_calculated_diff_gt_0_5": int(suspicious.sum()),
        }
    return df


# ==============================================================================
# 11. PER-SOURCE STANDARDIZATION PIPELINE
# ==============================================================================

def standardize_source(df, source_id=None, rename_map=None, required_fields=DEFAULT_REQUIRED_FIELDS,
                        report=None):
    """
    Runs one raw source DataFrame through the full standardization chain:
    column mapping -> missing-token cleanup -> dtype coercion -> age
    calculation from birth_date -> categorical normalization -> location
    splitting (city/venue_name_ar/venue_name_en) -> missing-gender fill ->
    unit conversion -> range-validity flagging -> height/weight swap
    correction -> BMI calculation from height/weight (authoritative over
    any reported BMI). Does NOT deduplicate, drop outliers, or
    reorder/finalize columns -- see finalize_dataset() for that (kept
    separate so multi-source projects can standardize each file, then
    combine, before applying dataset-level cleanup once).

    Never mutates the input DataFrame.
    """
    validate_input_df(df)
    if report is None:
        report = {}
    report.setdefault("source_id", source_id)
    report["rows_in"] = len(df)
    report["columns_in"] = list(df.columns)

    df = map_columns(df, source_id=source_id, rename_map=rename_map, report=report)
    validate_required_columns(df, required_fields)
    df = standardize_missing(df, report=report)
    df = standardize_dtypes(df, report=report)
    df = calculate_age_from_birth_date(df, report=report)
    df = normalize_categoricals(df, report=report)
    df = split_location_name(df, report=report)
    df = fill_missing_gender(df, report=report)
    df = standardize_units(df, source_id=source_id, report=report)
    df = flag_out_of_range_values(df, report=report)
    df = flag_known_sentinel_phones(df, report=report)
    df = fix_height_weight_swap(df, report=report)
    df = calculate_bmi_from_height_weight(df, report=report)

    df["data_source"] = source_id if source_id else "unknown"
    report["rows_out"] = len(df)
    return df


# ==============================================================================
# 12. MULTI-SOURCE COMBINATION
# ==============================================================================

def combine_sources(standardized_dfs):
    """Aligns and concatenates already-standardized DataFrames (output of
    standardize_source()) into one combined DataFrame. Any column present in
    one source but not another is filled with NaN rather than causing a
    column mismatch -- nothing is dropped."""
    if not standardized_dfs:
        raise ValueError("combine_sources() received an empty list of DataFrames.")

    all_cols = []
    for df in standardized_dfs:
        for c in df.columns:
            if c not in all_cols:
                all_cols.append(c)

    aligned = []
    for df in standardized_dfs:
        df = df.copy()
        for c in all_cols:
            if c not in df.columns:
                df[c] = np.nan
        aligned.append(df[all_cols])

    return pd.concat(aligned, ignore_index=True, sort=False)


# ==============================================================================
# 13. DUPLICATE HANDLING
# ==============================================================================

def analyze_duplicates(df):
    """Report-only duplicate analysis; does not modify or drop anything.
    Returns a dict summarizing exact duplicates, potential name+phone+date
    duplicates, and repeated phone numbers (which are NOT treated as
    duplicates -- may be a shared household phone)."""
    exact = df.duplicated(subset=[c for c in df.columns if c != "source_file"])
    key_cols = [c for c in ["full_name", "phone", "exam_date"] if c in df.columns]
    result = {"exact_duplicate_rows": int(exact.sum())}

    if key_cols:
        potential = df.duplicated(subset=key_cols, keep=False) & df[key_cols].notna().all(axis=1)
        result["potential_duplicate_rows_by_name_phone_date"] = int(potential.sum())

    if "phone" in df.columns:
        repeat_counts = df["phone"].dropna().value_counts()
        result["phones_appearing_more_than_once"] = int((repeat_counts > 1).sum())

    return result


def find_fuzzy_name_duplicates(df, threshold=FUZZY_NAME_SIMILARITY_THRESHOLD):
    """
    Report-only: flags pairs of records sharing the same phone + exam_date
    but a full_name that's similar-but-not-identical (typo, transliteration
    difference, stray character). Never merges or drops anything --
    deciding whether two similar names are the same person needs human
    judgment. Degrades gracefully if `rapidfuzz` isn't installed.
    """
    if not RAPIDFUZZ_AVAILABLE:
        return {"skipped": "rapidfuzz not installed"}

    key_cols = [c for c in ["phone", "exam_date"] if c in df.columns]
    if "full_name" not in df.columns or not key_cols:
        return {"skipped": "required columns not present"}

    flagged_pairs = []
    for _, group in df.dropna(subset=key_cols + ["full_name"]).groupby(key_cols):
        if len(group) < 2:
            continue
        names, idxs = group["full_name"].tolist(), group.index.tolist()
        for a in range(len(names)):
            for b in range(a + 1, len(names)):
                if names[a] == names[b]:
                    continue
                score = fuzz.ratio(str(names[a]), str(names[b]))
                if score >= threshold:
                    flagged_pairs.append({
                        "row_a": int(idxs[a]), "name_a": names[a],
                        "row_b": int(idxs[b]), "name_b": names[b],
                        "similarity": round(score, 1),
                    })

    return {"threshold": threshold, "count": len(flagged_pairs), "examples": flagged_pairs[:15]}


def drop_missing_name_rows(df, report=None):
    """Removes records with no full_name: an unnamed record can't be
    attributed to a person, matched against other visits, or deduplicated."""
    if "full_name" not in df.columns:
        if report is not None:
            report["rows_removed_missing_full_name"] = 0
        return df
    df = df.copy()
    missing_mask = df["full_name"].isna()
    if report is not None:
        report["rows_removed_missing_full_name"] = int(missing_mask.sum())
    return df.loc[~missing_mask].reset_index(drop=True)


def drop_duplicate_rows(df, report=None):
    """
    Removes exact duplicates matched on full_name + phone + exam_date. Only
    rows where ALL THREE fields are present are eligible -- rows missing any
    key are never dropped this way. The first occurrence is kept.
    IMPORTANT: does NOT drop rows just because a phone repeats with a
    different name (shared/household phone, not a duplicate record).

    Rows flagged by flag_known_sentinel_phones() (a phone number confirmed
    to be a non-real placeholder, e.g. "500000000") are excluded from this
    match entirely -- several genuinely different people who all happened to
    have no real phone captured would otherwise risk being collapsed into
    one, if their name and exam_date ever coincided too. Being conservative
    here costs at most a few unremoved true duplicates; the alternative
    risks deleting real, distinct people.
    """
    key_cols = ["full_name", "phone", "exam_date"]
    if not all(c in df.columns for c in key_cols):
        if report is not None:
            report["duplicates_removed_by_name_phone_date"] = 0
        return df
    df = df.copy()
    have_all_keys = df[key_cols].notna().all(axis=1)
    if "phone_flag_sentinel_placeholder" in df.columns:
        have_all_keys = have_all_keys & ~df["phone_flag_sentinel_placeholder"].fillna(False)
    is_repeat = df.duplicated(subset=key_cols, keep="first")
    drop_mask = have_all_keys & is_repeat
    if report is not None:
        report["duplicates_removed_by_name_phone_date"] = int(drop_mask.sum())
    return df.loc[~drop_mask].reset_index(drop=True)


# ==============================================================================
# 14. OUTLIER REMOVAL
# ==============================================================================

def drop_outlier_rows(df, columns=OUTLIER_COLUMNS, bounds=PLAUSIBLE, report=None):
    """
    Removes rows where ANY listed measurement column falls outside a fixed
    clinical range (see PLAUSIBLE). Missing values are never flagged as
    outliers. The whole row is dropped (not just the field nulled) because
    a data-entry error in one measurement makes the rest of that record's
    provenance suspect too.
    """
    df = df.copy()
    outlier_mask = pd.Series(False, index=df.index)
    bounds_report = {}

    for col in columns:
        if col not in df.columns or col not in bounds:
            continue
        lo, hi = bounds[col]
        s = pd.to_numeric(df[col], errors="coerce")
        col_outlier = s.notna() & ((s < lo) | (s > hi))
        bounds_report[col] = {"lower_bound": lo, "upper_bound": hi, "outlier_count": int(col_outlier.sum())}
        outlier_mask |= col_outlier

    before = len(df)
    df = df.loc[~outlier_mask].reset_index(drop=True)
    if report is not None:
        report["outlier_removal"] = {
            "bounds_and_counts_per_column": bounds_report,
            "rows_removed_total": before - len(df),
            "rows_remaining": len(df),
        }
    return df


# ==============================================================================
# 15. DERIVED FIELDS  (no deletion, no scaling/imputation of raw values)
# ==============================================================================

AGE_GROUP_BINS = [0, 12, 18, 30, 45, 60, 120]
AGE_GROUP_LABELS = ["0-12", "13-18", "19-30", "31-45", "46-60", "60+"]

BMI_CATEGORY_BINS = [
    (18.5, "Underweight"),
    (25, "Normal"),
    (30, "Overweight"),
]


def add_age_group(df):
    df = df.copy()
    if "age" in df.columns:
        df["age_group"] = pd.cut(df["age"], bins=AGE_GROUP_BINS, labels=AGE_GROUP_LABELS, right=True)
    return df


def add_bmi_category(df):
    df = df.copy()
    if "bmi" in df.columns:
        def _cat(v):
            if pd.isna(v):
                return np.nan
            for threshold, label in BMI_CATEGORY_BINS:
                if v < threshold:
                    return label
            return "Obese"
        df["bmi_category"] = df["bmi"].map(_cat)
    return df


# ==============================================================================
# 16. FINAL COLUMN ORDER
# ==============================================================================

def finalize_columns(df, column_order=FINAL_COLUMN_ORDER, sort_by="exam_date"):
    """Selects/orders columns per `column_order` (any not present are added
    as NaN and noted), keeps any extra columns after them, and sorts by
    `sort_by` ascending with missing values last. No record_id is generated
    (see FINAL_COLUMN_ORDER docstring)."""
    df = df.copy()
    missing = [c for c in column_order if c not in df.columns]
    for c in missing:
        df[c] = np.nan
    extra = [c for c in df.columns if c not in column_order]
    df = df[column_order + extra]
    if sort_by in df.columns:
        df = df.sort_values(by=sort_by, ascending=True, na_position="last", kind="mergesort")
    return df.reset_index(drop=True)


# ==============================================================================
# 17. TOP-LEVEL ORCHESTRATION
# ==============================================================================

def finalize_dataset(df, drop_missing_names=True, deduplicate=True, remove_outliers=True, report=None):
    """Dataset-level cleanup applied once, after standardize_source()
    (single source) or combine_sources() (multiple sources): drop unnamed
    records, drop duplicates, drop clinically implausible rows, add derived
    fields, and arrange the final column order."""
    if report is None:
        report = {}
    if drop_missing_names:
        df = drop_missing_name_rows(df, report=report)
    if deduplicate:
        df = drop_duplicate_rows(df, report=report)
    if remove_outliers:
        df = drop_outlier_rows(df, report=report)
    df = add_age_group(df)
    df = add_bmi_category(df)
    df = finalize_columns(df)
    return df


def preprocess_data(df, source_id=None, rename_map=None, required_fields=DEFAULT_REQUIRED_FIELDS,
                     drop_missing_names=True, deduplicate=True, remove_outliers=True,
                     return_report=False):
    """
    Main entry point. Takes one raw DataFrame and returns a standardized,
    analysis-ready `clean_df`.

    Parameters
    ----------
    df : pandas.DataFrame
        Raw input data (one source file / sheet). Never mutated.
    source_id : str, optional
        Identifies a known layout in SOURCE_REGISTRY for explicit column
        renaming, and is recorded in the `data_source` column.
    rename_map : dict, optional
        Extra/override raw-column -> standardized-field renames, applied
        before generic alias matching. Use `None` as a target value to drop
        a column outright (e.g. a source-native ID column).
    required_fields : tuple of str, default ("height_cm", "weight_kg")
        Standardized fields that must be resolvable from `df`'s columns, or
        a ValueError is raised naming exactly what's missing. Pass `()` to
        skip this check for sources that legitimately lack these fields.
    drop_missing_names, deduplicate, remove_outliers : bool
        Toggle dataset-level cleanup stages (see finalize_dataset()).
    return_report : bool, default False
        If True, returns `(clean_df, report)` instead of just `clean_df`,
        where `report` is a JSON-serializable dict describing every
        transformation applied (renames, conversions, rows dropped, etc.)
        Run it through `utils.to_json_safe()` before serializing.

    Returns
    -------
    pandas.DataFrame, or (pandas.DataFrame, dict) if return_report=True
    """
    validate_input_df(df)
    report = {}
    standardized = standardize_source(
        df, source_id=source_id, rename_map=rename_map,
        required_fields=required_fields, report=report,
    )
    clean_df = finalize_dataset(
        standardized, drop_missing_names=drop_missing_names,
        deduplicate=deduplicate, remove_outliers=remove_outliers, report=report,
    )
    if return_report:
        return clean_df, report
    return clean_df
