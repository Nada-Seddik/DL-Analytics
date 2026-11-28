"""
================================================================================
 DL ANALYTICS -- FastAPI BACKEND
================================================================================
Run (from this folder):   python -m uvicorn server:app --host 127.0.0.1 --port 8000
Then open:                http://127.0.0.1:8000

What it does
  * serves the website (the ./site folder: index.html + app.js)
  * password-only login for the accounts in the `users` table (bcrypt), signed tokens
  * the same dashboard calls your site already makes (dl_bounds, dl_options,
    dl_dashboard, dl_sample, dl_page, dl_vital_bounds) answered from MySQL
  * admin-only: add / edit / delete a record, upload an Excel / CSV file (runs
    the SAME importer + your preprocessing.py), delete all data
================================================================================
"""

import os
import re
import secrets
import shutil
import tempfile
import threading
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

import bcrypt
import jwt
import pymysql
from fastapi import Body, Depends, FastAPI, File, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles

import derived
import importer

BASE = Path(__file__).resolve().parent
importer.load_env(str(BASE / ".env"))

# ------------------------------------------------------------------------------
# SETTINGS
# ------------------------------------------------------------------------------
def _jwt_secret():
    s = os.environ.get("JWT_SECRET", "").strip()
    if len(s) >= 32:
        return s
    s = secrets.token_hex(32)                       # first run: create one and keep it in .env
    with open(BASE / ".env", "a", encoding="utf-8") as fh:
        fh.write(f"\nJWT_SECRET={s}\n")
    os.environ["JWT_SECRET"] = s
    print("Created a new JWT_SECRET in .env (keep that file private).")
    return s


JWT_SECRET = _jwt_secret()
ACCESS_TTL = 3600                 # 1 hour; the site refreshes it silently
REFRESH_TTL = 24 * 3600           # sign in again after 24 h of inactivity
LOGIN_MAX_FAILS, LOGIN_WINDOW = 8, 600
MAX_UPLOAD_BYTES = 400 * 1024 * 1024
SITE_DIR = BASE / "site"

POOL = derived.Pool(importer.connect, size=int(os.environ.get("DB_POOL", "10")))
IMPORT_LOCK = threading.Lock()    # one import / bulk delete at a time
JOBS = {}


@asynccontextmanager
async def lifespan(app):
    try:
        with POOL.conn() as c:
            ok = derived.tables_exist(c)
        print("Database OK." if ok else
              "WARNING: summary tables dl_cube / dl_vsample are missing. Run summary_tables.sql, "
              "then: python build_summary.py")
    except Exception as e:
        print("WARNING: cannot reach the database:", e)
    yield


app = FastAPI(title="DL Analytics", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
_origins = [o.strip() for o in os.environ.get("CORS_ORIGINS", "").split(",") if o.strip()]
if _origins:
    app.add_middleware(CORSMiddleware, allow_origins=_origins, allow_methods=["*"], allow_headers=["*"])


def J(obj, status=200):
    import json
    return Response(json.dumps(obj, default=derived.json_default, ensure_ascii=False),
                    status_code=status, media_type="application/json")


# ------------------------------------------------------------------------------
# AUTH
# ------------------------------------------------------------------------------
_fails = {}
_fails_lock = threading.Lock()


def _token(username, role, typ, ttl, **extra):
    now = int(time.time())
    return jwt.encode({"sub": username, "role": role, "typ": typ, "iat": now, "exp": now + ttl, **extra},
                      JWT_SECRET, algorithm="HS256")


def _decode(tok, typ):
    try:
        p = jwt.decode(tok, JWT_SECRET, algorithms=["HS256"])
    except jwt.PyJWTError:
        raise HTTPException(401, "Invalid or expired token")
    if p.get("typ") != typ:
        raise HTTPException(401, "Wrong token type")
    return p


def require_user(request: Request):
    h = request.headers.get("authorization", "")
    if not h.lower().startswith("bearer "):
        raise HTTPException(401, "Not signed in")
    p = _decode(h[7:].strip(), "access")
    return {"username": p["sub"], "role": p["role"]}


def require_admin(user=Depends(require_user)):
    if user["role"] != "admin":
        raise HTTPException(403, "Admin only")
    return user


def _users():
    with POOL.conn() as c, c.cursor() as cur:
        cur.execute("SELECT username, password_hash, role FROM users")
        return cur.fetchall()


def _match_password(password, only_admin=False):
    pw = password.encode("utf-8")[:72]
    for username, pw_hash, role in _users():
        if only_admin and role != "admin":
            continue
        try:
            if bcrypt.checkpw(pw, pw_hash.encode("ascii")):
                return username, role
        except ValueError:
            continue
    return None


def _tokens(username, role):
    return {"access_token": _token(username, role, "access", ACCESS_TTL),
            "refresh_token": _token(username, role, "refresh", REFRESH_TTL),
            "expires_in": ACCESS_TTL, "role": role, "user": {"email": username}}


@app.post("/api/auth/login")
def login(request: Request, body: dict = Body(...)):
    ip = request.client.host if request.client else "?"
    now = time.time()
    with _fails_lock:
        recent = [t for t in _fails.get(ip, []) if now - t < LOGIN_WINDOW]
        _fails[ip] = recent
        if len(recent) >= LOGIN_MAX_FAILS:
            raise HTTPException(429, "Too many wrong attempts. Wait a few minutes and try again.")
    password = str(body.get("password") or "")
    m = _match_password(password) if password else None
    if not m:
        with _fails_lock:
            _fails.setdefault(ip, []).append(now)
        time.sleep(0.5)
        raise HTTPException(401, "Incorrect password.")
    with _fails_lock:
        _fails.pop(ip, None)
    return J(_tokens(*m))


@app.post("/api/auth/refresh")
def refresh(body: dict = Body(...)):
    p = _decode(str(body.get("refresh_token") or ""), "refresh")
    return J(_tokens(p["sub"], p["role"]))


@app.post("/api/auth/logout")
def logout():
    return J({"ok": True})


@app.post("/api/auth/verify-admin")
def verify_admin(body: dict = Body(...), user=Depends(require_user)):
    """Re-checks an ADMIN password (used before destructive actions); returns a 2-minute grant."""
    m = _match_password(str(body.get("password") or ""), only_admin=True)
    if not m:
        time.sleep(0.5)
        return J({"ok": False})
    return J({"ok": True, "grant": _token(user["username"], "admin", "delete_grant", 120)})


# ------------------------------------------------------------------------------
# DASHBOARD CALLS (same names/shapes as the Supabase functions)
# ------------------------------------------------------------------------------
@app.post("/api/rpc/{name}")
def rpc(name: str, body: dict = Body(default=None), user=Depends(require_user)):
    body = body or {}
    f = body.get("f") if isinstance(body.get("f"), dict) else {}
    try:
        if name == "dl_bounds":
            return J(derived.bounds(POOL))
        if name == "dl_options":
            return J(derived.options(POOL, f))
        if name == "dl_dashboard":
            return J(derived.dashboard(POOL, f))
        if name == "dl_sample":
            return J(derived.sample(POOL, f))
        if name == "dl_page":                       # admins only, like your is_admin() check
            if user["role"] != "admin":
                return J([])
            return J(derived.page(POOL, f, body.get("lim", 200)))
        if name == "dl_vital_bounds":
            return J(derived.vital_bounds(POOL))
        if name == "dl_locations_missing_geo":
            return J([])
    except pymysql.MySQLError as e:
        raise HTTPException(500, f"database error: {e}")
    raise HTTPException(404, f"unknown call {name}")


@app.get("/api/health")
def health():
    try:
        with POOL.conn() as c:
            return J({"ok": True, "summary_tables": derived.tables_exist(c)})
    except Exception as e:
        return J({"ok": False, "error": str(e)}, 503)


# ------------------------------------------------------------------------------
# SINGLE-RECORD EDITS (admin)
# ------------------------------------------------------------------------------
_DATE_COLS = ("exam_date", "birth_date")


def _clean_record(rec):
    out = {}
    for c in derived.PATIENT_WRITE_COLS:
        if c not in rec:
            continue
        v = rec[c]
        if isinstance(v, str):
            v = v.strip()
            if v == "":
                v = None
        if v is not None and c in _DATE_COLS:
            v = str(v)[:10]
        out[c] = v
    return out


def _fetch_rows(conn, ids):
    ph = ", ".join(["%s"] * len(ids))
    with conn.cursor() as cur:
        cur.execute(f"SELECT {', '.join(derived.PATIENT_COLS)} FROM patients WHERE id IN ({ph}) ORDER BY id",
                    tuple(ids))
        return [derived.row_to_dict(r) for r in cur.fetchall()]


@app.post("/api/patients")
def add_patients(rows: list = Body(...), user=Depends(require_admin)):
    if not rows or len(rows) > 1000:
        raise HTTPException(400, "Send between 1 and 1000 records.")
    try:
        with POOL.write() as c:
            ids = []
            with c.cursor() as cur:
                for r in rows:
                    rec = _clean_record(r if isinstance(r, dict) else {})
                    if not rec.get("full_name"):
                        raise HTTPException(400, "Full name is required.")
                    cols = list(rec)
                    cur.execute(f"INSERT INTO patients ({', '.join(cols)}) VALUES ({', '.join(['%s'] * len(cols))})",
                                [rec[k] for k in cols])
                    ids.append(cur.lastrowid)
            derived.apply_ids(c, ids, +1)
            derived.refresh_vsample_ids(c, ids)
            out = _fetch_rows(c, ids)
    except pymysql.MySQLError as e:
        raise HTTPException(400, f"database rejected the record: {e.args[-1] if e.args else e}")
    derived.bump()
    return J(out)


@app.patch("/api/patients/{pid}")
def edit_patient(pid: int, patch: dict = Body(...), user=Depends(require_admin)):
    rec = _clean_record(patch)
    if "full_name" in rec and not rec["full_name"]:
        raise HTTPException(400, "Full name is required.")
    try:
        with POOL.write() as c:
            with c.cursor() as cur:
                cur.execute("SELECT id FROM patients WHERE id = %s FOR UPDATE", (pid,))
                if cur.fetchone() is None:
                    raise HTTPException(404, "Record not found")
            derived.apply_ids(c, [pid], -1)
            if rec:
                with c.cursor() as cur:
                    cur.execute(f"UPDATE patients SET {', '.join(k + '=%s' for k in rec)} WHERE id = %s",
                                list(rec.values()) + [pid])
            derived.apply_ids(c, [pid], +1)
            derived.refresh_vsample_ids(c, [pid])
            out = _fetch_rows(c, [pid])
    except pymysql.MySQLError as e:
        raise HTTPException(400, f"database rejected the change: {e.args[-1] if e.args else e}")
    derived.bump()
    return J(out)


@app.delete("/api/patients/{pid}")
def delete_patient(pid: int, user=Depends(require_admin)):
    with POOL.write() as c:
        with c.cursor() as cur:
            cur.execute("SELECT id FROM patients WHERE id = %s FOR UPDATE", (pid,))
            if cur.fetchone() is None:
                raise HTTPException(404, "Record not found")
        derived.apply_ids(c, [pid], -1)
        with c.cursor() as cur:
            cur.execute("DELETE FROM dl_vsample WHERE id = %s", (pid,))
            cur.execute("DELETE FROM patients WHERE id = %s", (pid,))
            cur.execute("DELETE FROM dl_cube WHERE n = 0 AND n_samp = 0")
    derived.bump()
    return J({"ok": True})


@app.get("/api/patients/duplicates")
def possible_duplicates(full_name: str = Query(...), exclude_id: int = Query(0), user=Depends(require_admin)):
    with POOL.conn() as c, c.cursor() as cur:
        cur.execute("SELECT id, full_name, phone, exam_date FROM patients WHERE full_name = %s AND id <> %s LIMIT 100",
                    (full_name, exclude_id))
        return J([derived.row_to_dict(r, ["id", "full_name", "phone", "exam_date"]) for r in cur.fetchall()])


# ------------------------------------------------------------------------------
# BACKGROUND JOBS (upload, delete all)
# ------------------------------------------------------------------------------
def _new_job(kind, owner):
    jid = uuid.uuid4().hex
    JOBS[jid] = {"id": jid, "kind": kind, "owner": owner, "status": "queued", "message": "Waiting…",
                 "started": time.time()}
    for k in [k for k, v in JOBS.items() if time.time() - v["started"] > 6 * 3600]:   # tidy old jobs
        JOBS.pop(k, None)
    return JOBS[jid]


@app.get("/api/jobs/{jid}")
def job_status(jid: str, user=Depends(require_user)):
    j = JOBS.get(jid)
    if not j or (j["owner"] != user["username"] and user["role"] != "admin"):
        raise HTTPException(404, "Unknown job")
    return J({k: v for k, v in j.items() if k != "owner"})


def _upload_job(job, path, filename, username):
    try:
        with IMPORT_LOCK:
            job.update(status="running", message="Reading the file…")
            df, sheet, ignored = importer.read_table(path, filename)
            if df.empty:
                raise ValueError("No rows were found in that file.")
            job["message"] = f"Processing {len(df):,} rows…"
            conn = importer.connect()
            try:
                s = importer.run_import(conn, df, filename, uploaded_by=username, allow_duplicates=False,
                                        is_test=False, log=lambda m: job.__setitem__("message", m[-160:]))
            finally:
                conn.close()
            derived.bump()
            job.update(status="done", message="Done", result={
                "rows_in": int(len(df)), "rows_added": s["inserted_rows"], "rows_skipped": s["skipped_rows"],
                "rows_rejected": s["rejected_rows"], "sheet_name": sheet, "ignored_sheets": ignored,
                "report": s["report"], "batch_id": s["batch_id"],
                "summary_tables_updated": s["summary_tables_updated"]})
    except ValueError as e:
        msg = str(e)
        if msg.startswith("Required standardized column"):
            lists = re.findall(r"\[(.*?)\]", msg)
            job.update(status="error", code="MISSING_REQUIRED_COLUMNS", error=msg,
                       missing=[x.strip(" '") for x in (lists[0] if lists else "").split(",") if x.strip()],
                       present=[x.strip(" '") for x in (lists[1] if len(lists) > 1 else "").split(",") if x.strip()])
        else:
            job.update(status="error", error=msg)
    except Exception as e:
        job.update(status="error", error=str(e)[:800])
    finally:
        try:
            os.remove(path)
        except OSError:
            pass


@app.post("/api/upload")
async def upload(file: UploadFile = File(...), user=Depends(require_admin)):
    name = Path(file.filename or "upload").name
    if not re.search(r"\.(xlsx|xlsm|xls|csv)$", name, re.I):
        raise HTTPException(400, "Please upload an Excel (.xlsx/.xls) or CSV file.")
    tmpdir = Path(tempfile.gettempdir()) / "dl_uploads"
    tmpdir.mkdir(exist_ok=True)
    path = tmpdir / f"{uuid.uuid4().hex}_{name}"
    size = 0
    with open(path, "wb") as out:
        while chunk := await file.read(1 << 20):
            size += len(chunk)
            if size > MAX_UPLOAD_BYTES:
                out.close()
                os.remove(path)
                raise HTTPException(413, "File is too large (limit 400 MB).")
            out.write(chunk)
    if size == 0:
        os.remove(path)
        raise HTTPException(400, "The selected file is empty (0 bytes).")
    job = _new_job("upload", user["username"])
    threading.Thread(target=_upload_job, args=(job, str(path), name, user["username"]), daemon=True).start()
    return J({"job_id": job["id"]})


def _delete_all_job(job):
    try:
        with IMPORT_LOCK:
            job.update(status="running", message="Deleting…")
            conn = importer.connect()
            try:
                total = 0
                while True:
                    with conn.cursor() as cur:
                        cur.execute("DELETE FROM patients LIMIT 50000")
                        n = cur.rowcount
                    conn.commit()
                    if n == 0:
                        break
                    total += n
                    job["message"] = f"Deleted {total:,} records…"
                with conn.cursor() as cur:
                    cur.execute("DELETE FROM rejected_rows")
                    cur.execute("DELETE FROM import_batches")
                conn.commit()
                derived.clear_all(conn)
            finally:
                conn.close()
            derived.bump()
            job.update(status="done", message="Done", result={"deleted": total})
    except Exception as e:
        job.update(status="error", error=str(e)[:800])


@app.post("/api/patients/delete-all")
def delete_all(body: dict = Body(...), user=Depends(require_admin)):
    g = _decode(str(body.get("grant") or ""), "delete_grant")
    if g["sub"] != user["username"]:
        raise HTTPException(403, "Grant belongs to another user")
    job = _new_job("delete-all", user["username"])
    threading.Thread(target=_delete_all_job, args=(job,), daemon=True).start()
    return J({"job_id": job["id"]})


# ------------------------------------------------------------------------------
# WEBSITE (must stay last)
# ------------------------------------------------------------------------------
if SITE_DIR.exists():
    app.mount("/", StaticFiles(directory=str(SITE_DIR), html=True), name="site")
