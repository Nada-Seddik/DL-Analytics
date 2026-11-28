import os
HERE = os.path.dirname(os.path.abspath(__file__))
def _load_env():
    p = os.path.join(HERE, '.env')
    if os.path.exists(p):
        for line in open(p, encoding='utf8'):
            line = line.strip()
            if line and not line.startswith('#') and '=' in line:
                k, v = line.split('=', 1); os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))
_load_env()
DB_HOST = os.environ.get('DB_HOST', '127.0.0.1')
DB_PORT = int(os.environ.get('DB_PORT', '3306'))
DB_USER = os.environ.get('DB_USER', 'dl_app')
DB_PASSWORD = os.environ.get('DB_PASSWORD', '')
DB_NAME = os.environ.get('DB_NAME', 'dl_analytics')
JWT_SECRET = os.environ.get('JWT_SECRET', '')
TOKEN_HOURS = int(os.environ.get('TOKEN_HOURS', '10'))
SITE_DIR = os.environ.get('SITE_DIR', os.path.join(HERE, 'site'))
def db_kwargs():
    return dict(host=DB_HOST, port=DB_PORT, user=DB_USER, password=DB_PASSWORD, database=DB_NAME,
                charset='utf8mb4', connect_timeout=10, read_timeout=300, write_timeout=300)
