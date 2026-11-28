"""Pure-python filter -> SQL WHERE builder. No third-party imports, so it can be unit-tested anywhere.
The site sends f = {from,to,gender,city,neighborhood,location,practitioner,bmi,age,glu,sys,dia,chol,q}."""
import re

BAND_EDGES = {          # MUST match VITALS[].edges in app.js
    'glu':  [0, 70, 100, 126, 200, 300],
    'sys':  [0, 90, 120, 130, 140, 160],
    'dia':  [0, 60, 80, 90, 100],
    'chol': [0, 200, 240],
}
NO_DATE = '1900-01-01'          # sentinel stored in the summary tables for "no exam date"
BMI_LABELS = ('Underweight', 'Normal', 'Overweight', 'Obese', 'Unknown')
AGE_LABELS = ('0-12', '13-18', '19-30', '31-45', '46-60', '60+', 'Unknown')
_DATE = re.compile(r'^\d{4}-\d{2}-\d{2}$')


def band_of(val, edges):
    """Python twin of the SQL band expression (used only by tests / bounds)."""
    if val is None or val <= 0:
        return None
    return max(sum(1 for e in edges if val >= e) - 1, 0)


def band_sql(col, edges):
    """SQL CASE giving the band index of column `col`, or -1 when there is no usable reading."""
    steps = ' + '.join(f'({col} >= {int(e)})' for e in edges[1:])
    return f'CASE WHEN {col} IS NULL OR {col} <= 0 THEN -1 ELSE ({steps}) END'


def _val(f, key):
    v = f.get(key, 'all')
    return 'all' if v in (None, '') else v


def _range(f, key):
    r = f.get(key)
    if isinstance(r, (list, tuple)) and len(r) == 2:
        try:
            lo, hi = int(r[0]), int(r[1])
        except (TypeError, ValueError):
            return None
        return (max(lo, 0), max(hi, 0))
    return None


def build_where(f, cols, mode):
    """cols maps logical names -> SQL column/expression. mode 'summary' = cube/vsample tables
    (blank values stored as '' and dates as NO_DATE); mode 'patients' = the raw table.
    Returns (sql_fragment, params). Fragment is '1=1' when nothing is filtered."""
    f = f or {}
    parts, params = [], []
    d = cols['d']
    dfrom, dto = f.get('from') or '', f.get('to') or ''
    if dfrom and _DATE.match(dfrom):
        parts.append(f'{d} >= %s'); params.append(dfrom)
    if dto and _DATE.match(dto):
        parts.append(f'{d} <= %s'); params.append(dto)
    if mode == 'summary' and ((dfrom and _DATE.match(dfrom)) or (dto and _DATE.match(dto))):
        parts.append(f"{d} > '{NO_DATE}'")

    g = _val(f, 'gender')
    if g != 'all':
        if g == '__blank__':
            parts.append(f"({cols['gender']} IS NULL OR {cols['gender']} = '')")
        else:
            parts.append(f"{cols['gender']} = %s"); params.append(g)

    for key in ('city', 'neighborhood', 'location', 'practitioner'):
        v = _val(f, key)
        if v == 'all':
            continue
        if mode == 'patients' and key == 'city' and v == 'Unknown':
            parts.append("(city IS NULL OR TRIM(city) = '')")
        elif mode == 'patients' and key == 'neighborhood' and v == 'Not Specified':
            parts.append("(neighborhood IS NULL OR TRIM(neighborhood) = '')")
        else:
            parts.append(f'{cols[key]} = %s'); params.append(v)

    v = _val(f, 'bmi')
    if v != 'all':
        parts.append(f"{cols['bmi_cat']} = %s"); params.append(v)
    v = _val(f, 'age')
    if v != 'all':
        parts.append(f"{cols['age_br']} = %s"); params.append(v)

    for key in BAND_EDGES:
        r = _range(f, key)
        if r:
            parts.append(f"{cols['b_' + key]} BETWEEN %s AND %s"); params.extend(r)

    return (' AND '.join(parts) if parts else '1=1'), params


SUMMARY_COLS = {k: k for k in ('d', 'gender', 'city', 'neighborhood', 'location', 'practitioner',
                               'bmi_cat', 'age_br', 'b_glu', 'b_sys', 'b_dia', 'b_chol')}

BMI_EXPR = ("COALESCE(NULLIF(bmi,0), CASE WHEN height_cm > 0 AND weight_kg > 0 "
            "THEN ROUND(weight_kg / POW(height_cm / 100, 2), 1) END)")
BMI_CAT_EXPR = (f"CASE WHEN {BMI_EXPR} IS NULL THEN 'Unknown' WHEN {BMI_EXPR} < 18.5 THEN 'Underweight' "
                f"WHEN {BMI_EXPR} < 25 THEN 'Normal' WHEN {BMI_EXPR} < 30 THEN 'Overweight' ELSE 'Obese' END")
AGE_BR_EXPR = ("CASE WHEN age IS NULL THEN 'Unknown' WHEN age <= 12 THEN '0-12' WHEN age <= 18 THEN '13-18' "
               "WHEN age <= 30 THEN '19-30' WHEN age <= 45 THEN '31-45' WHEN age <= 60 THEN '46-60' ELSE '60+' END")

PATIENT_COLS = {
    'd': 'exam_date', 'gender': 'gender', 'city': 'city', 'neighborhood': 'neighborhood',
    'location': 'location', 'practitioner': 'practitioner',
    'bmi_cat': f'({BMI_CAT_EXPR})', 'age_br': f'({AGE_BR_EXPR})',
    'b_glu': f"({band_sql('blood_sugar', BAND_EDGES['glu'])})",
    'b_sys': f"({band_sql('bp_systolic', BAND_EDGES['sys'])})",
    'b_dia': f"({band_sql('bp_diastolic', BAND_EDGES['dia'])})",
    'b_chol': f"({band_sql('cholesterol', BAND_EDGES['chol'])})",
}
