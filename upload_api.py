"""Glue between the website's Upload button and importer.run_import()."""
import os, re, tempfile
import pandas as pd
import importer, preprocessing as pp, utils

MAX_BYTES = 300 * 1024 * 1024


def read_upload(path, filename):
    """-> (DataFrame of raw cells as objects, sheet_name or None, ignored_sheet_names)"""
    if re.search(r'\.csv$', filename, re.I):
        return pd.read_csv(path, dtype=object, keep_default_na=True, encoding='utf-8-sig'), None, []
    try:
        import python_calamine  # noqa: F401
        engine = 'calamine'
    except ImportError:
        engine = 'openpyxl'
    xl = pd.ExcelFile(path, engine=engine)
    first = xl.sheet_names[0]
    return xl.parse(first, dtype=object), first, xl.sheet_names[1:]


def site_report(summary, rows_in):
    """Shape the importer's results like the report the website dialog already knows how to draw."""
    rep = dict(summary.get('_report') or {})
    rejects = summary.get('_rejects') or []
    missing = sum(1 for r in rejects if 'missing_full_name' in r['reason'])
    per_col, rows_out = {}, 0
    for r in rejects:
        cols = [x.split(':', 1)[1] for x in r['reason'].split(';') if x.startswith('out_of_range:')]
        if cols: rows_out += 1
        for c in cols:
            lo, hi = pp.PLAUSIBLE.get(c, (None, None))
            d = per_col.setdefault(c, {'lower_bound': lo, 'upper_bound': hi, 'outlier_count': 0})
            d['outlier_count'] += 1
    other = [r for r in rejects if not (r['reason'].startswith('missing_full_name') or r['reason'].startswith('out_of_range'))]
    if missing: rep['rows_removed_missing_full_name'] = missing
    if rows_out: rep['outlier_removal'] = {'rows_removed_total': rows_out, 'bounds_and_counts_per_column': per_col}
    if summary.get('skipped_rows'): rep['duplicates_already_saved'] = int(summary['skipped_rows'])
    rep['other_rows_rejected'] = len(other)
    return utils.to_json_safe({
        'fileName': summary.get('filename'), 'rowsIn': int(rows_in), 'rowsAdded': int(summary.get('inserted_rows', 0)),
        'report': rep, 'batch_id': summary.get('batch_id'), 'summary_tables_ok': bool(summary.get('summary_tables_ok')),
        'other_rejects': [{'row': r['source_row'], 'reason': r['reason']} for r in other[:20]],
    })


def run_upload(conn, data: bytes, filename: str, uploaded_by: str, log=print):
    if len(data) > MAX_BYTES: raise ValueError('File is larger than 300 MB.')
    if not re.search(r'\.(xlsx|xlsm|xls|csv)$', filename, re.I):
        raise ValueError('Please upload an Excel (.xlsx/.xls) or CSV file.')
    suffix = os.path.splitext(filename)[1] or '.xlsx'
    with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tf:
        tf.write(data); path = tf.name
    try:
        df, sheet, ignored = read_upload(path, filename)
        if df.empty: raise ValueError('No rows were found in that file.')
        summary = importer.run_import(conn, df, filename, uploaded_by=uploaded_by, allow_duplicates=False,
                                      file_sha256=importer.sha256_of(path), log=log)
    finally:
        try: os.unlink(path)
        except OSError: pass
    out = site_report(summary, len(df))
    out['sheetName'], out['ignoredSheets'] = sheet, ignored
    return out
