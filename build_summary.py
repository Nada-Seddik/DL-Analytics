"""
Rebuild the dashboard summary tables (dl_cube, dl_vsample) from the `patients` table.

    python build_summary.py

Run it ONCE after the bulk load (and again only if you change `patients` by hand,
for example with an UPDATE statement). Uploads, record edits and deletes made
through the website or importer.py keep the tables up to date by themselves.
Takes roughly 1-3 minutes for millions of rows.
"""
import sys

import derived
import importer


def main():
    conn = importer.connect()
    if not derived.tables_exist(conn):
        sys.exit("The tables dl_cube / dl_vsample do not exist yet. Run summary_tables.sql "
                 "in MySQL Workbench first (as the admin user).")
    result = derived.rebuild_all(conn)
    print("\nDone:", result)
    if result["patients"] != result["cube_total"]:
        print("WARNING: patients and cube totals differ -- tell me about this.")


if __name__ == "__main__":
    main()
