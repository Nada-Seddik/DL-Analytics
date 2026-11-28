"""
Create or reset the dashboard logins (two admins + one viewer).

    python create_users.py

You type the usernames and passwords on your own machine (passwords are not
shown while typing). Only a bcrypt hash is stored in the `users` table.
Running it again for an existing username RESETS that user's password.
"""
import getpass
import re
import sys

import bcrypt

import importer


def role_options(conn):
    with conn.cursor() as cur:
        cur.execute("SELECT column_type FROM information_schema.columns "
                    "WHERE table_schema = DATABASE() AND table_name='users' AND column_name='role'")
        row = cur.fetchone()
    if not row:
        sys.exit("The `users` table has no `role` column.")
    ctype = row[0]
    if not ctype.lower().startswith("enum("):
        sys.exit(f"Unexpected role column type: {ctype}")
    return [o.strip("'") for o in ctype[5:-1].split(",")]


def pick_role(options, wanted):
    for o in options:
        if o.lower() == wanted:
            return o
    sys.exit(f"The role column allows {options}; none matches '{wanted}'.")


def upsert_user(conn, username, password, role):
    if not re.fullmatch(r"[A-Za-z0-9_.@-]{3,50}", username):
        raise ValueError("Username: 3-50 characters (letters, digits, _ . @ -).")
    if not (8 <= len(password.encode("utf-8")) <= 72):
        raise ValueError("Password must be 8 to 72 characters.")
    pw_hash = bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt(rounds=12)).decode("ascii")
    with conn.cursor() as cur:
        cur.execute("SELECT id FROM users WHERE username=%s", (username,))
        row = cur.fetchone()
        if row:
            cur.execute("UPDATE users SET password_hash=%s, role=%s WHERE id=%s", (pw_hash, role, row[0]))
            action = "password reset"
        else:
            cur.execute("INSERT INTO users (username, password_hash, role) VALUES (%s,%s,%s)",
                        (username, pw_hash, role))
            action = "created"
    conn.commit()
    return action


def ask_password(label):
    while True:
        p1 = getpass.getpass(f"  Password for {label}: ")
        p2 = getpass.getpass("  Repeat password: ")
        if p1 != p2:
            print("  Passwords do not match, try again.")
            continue
        if not (8 <= len(p1.encode('utf-8')) <= 72):
            print("  Password must be 8 to 72 characters, try again.")
            continue
        return p1


def main():
    conn = importer.connect()
    options = role_options(conn)
    admin_role, viewer_role = pick_role(options, "admin"), pick_role(options, "viewer")
    plan = [("admin 1", admin_role), ("admin 2", admin_role), ("viewer", viewer_role)]
    print(f"Roles in your table: {options}\n")
    for label, role in plan:
        while True:
            username = input(f"Username for {label}: ").strip()
            if re.fullmatch(r"[A-Za-z0-9_.@-]{3,50}", username):
                break
            print("  3-50 characters: letters, digits, _ . @ -")
        pw = ask_password(label)
        print(f"  -> {username}: {upsert_user(conn, username, pw, role)} (role {role})\n")
    with conn.cursor() as cur:
        cur.execute("SELECT id, username, role FROM users ORDER BY id")
        print("Users now in the database:")
        for r in cur.fetchall():
            print("  ", r)


if __name__ == "__main__":
    main()
