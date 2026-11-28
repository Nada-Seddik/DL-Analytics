"""Diagnose login problems:  python check_login.py   (run in the same folder as server.py)"""
import getpass, bcrypt, importer

conn = importer.connect()
with conn.cursor() as cur:
    cur.execute("SELECT username, role, password_hash FROM users")
    rows = cur.fetchall()
print(f"Users table has {len(rows)} row(s):")
for u, r, h in rows:
    h = h or ""
    print(f"  {u!r:20} role={r!r:10} hash starts with {h[:7]!r}, length {len(h)}")
pw = getpass.getpass("Type one password to test (nothing is shown): ")
ok = False
for u, r, h in rows:
    try:
        if bcrypt.checkpw(pw.encode("utf-8")[:72], h.encode("ascii")):
            print(f"MATCH -> user {u!r}, role {r!r}"); ok = True
    except Exception as e:
        print(f"  could not check {u!r}: {e}")
if not ok:
    print("No user matched that password.")
