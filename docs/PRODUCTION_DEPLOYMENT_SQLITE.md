# Production deployment guide — SQLite launch (Farmer Store 2.0)

This guide supports the first production launch on SQLite. It does not migrate to PostgreSQL.

## Architecture

- Frontend: Cloudflare Pages (React/Vite build from `frontend/dist`).
- Backend: Render paid Web Service (Docker image `backend/Dockerfile.production`), one instance.
- Database: SQLite on Render persistent disk (`/data/db/db.sqlite`).
- Uploads: Render persistent disk (`/data/uploads`).
- Email: Resend (or SMTP) with a verified sender domain.

## Backend configuration

Set these environment variables on the backend (values are placeholders):

```text
NODE_ENV=production
DEPLOYMENT_ENV=production
M3_TEST_SECURITY_BYPASS=false
INSTANCE_COUNT=1
DB_FILE=/data/db/db.sqlite
UPLOAD_DIR=/data/uploads
JWT_SECRET=<32+ random chars>
MFA_ENCRYPTION_KEY=<64 hex>
OAUTH_FLOW_ENCRYPTION_KEY=<64 hex>
AUTH_RATE_LIMIT_HMAC_SECRET=<64 hex>
EMAIL_OUTBOX_ENCRYPTION_KEY=<64 hex>
DELIVERY_LOCATION_ENCRYPTION_KEY=<32-byte hex>
ORDER_ADDRESS_ENCRYPTION_KEY_V1=<32-byte hex>
ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION=1
OTP_HASH_SECRET=<32+ chars>
CORS_ALLOWED_ORIGINS=https://app.example.com
FRONTEND_BASE_URL=https://app.example.com
COOKIE_SECURE=true
SESSION_COOKIE_SAME_SITE=lax
TRUST_PROXY=1
EMAIL_PROVIDER=resend
RESEND_API_KEY=re_...
EMAIL_FROM=noreply@example.com
GOOGLE_CLIENT_ID=<optional>
GOOGLE_CLIENT_SECRET=<optional>
GOOGLE_CALLBACK_URL=https://api.example.com/api/auth/google/callback
```

## Frontend configuration

Build with:

```text
VITE_API_BASE_URL=https://api.example.com/api
npm run build
```

Or keep `/api` and proxy through Cloudflare Pages.

## Persistent disk

Mount persistent disks at `/data/db` and `/data/uploads`. Ensure `DB_FILE` and `UPLOAD_DIR` point there.

## Trusted proxy

Set `TRUST_PROXY` to the number of proxy hops (1 behind Render/Cloudflare).

## Session cookies

Use custom domains under one root (`app.example.com`, `api.example.com`) so `SameSite=Lax; Secure` cookies work. Set `COOKIE_DOMAIN` to `.example.com` or leave unset.

## Admin bootstrap

Run once after the application has started and migrated:

```powershell
cd C:\project\farmer-store-m14\backend
$env:NODE_ENV = "production"
$env:DEPLOYMENT_ENV = "production"
$env:BOOTSTRAP_ADMIN_TOKEN = "<32+ char secret>"
$env:BOOTSTRAP_ADMIN_NAME = "Administrator"
$env:BOOTSTRAP_ADMIN_EMAIL = "admin@example.com"
$env:BOOTSTRAP_ADMIN_ALLOWED_DB_ROOT = "/data"
# Password is entered through a hidden prompt. Never put it in an env var.
node scripts/bootstrap-admin-production.cjs
```

The CLI prints the environment, approved database root and resolved database path before asking for confirmation. Type the full database path exactly to confirm. Then enter and repeat the password through the hidden prompt.

Expected success output ends with `Administrator created: id=... email=... role=admin`.
Expected failure output starts with `Bootstrap refused (CODE): message` and exits non-zero.

For controlled automation (no TTY), use stdin mode:

```powershell
$confirmation = "/data/db/db.sqlite"
$password = "<strong password>"
"$confirmation`n$password`n$password" | node scripts/bootstrap-admin-production.cjs
```
with `BOOTSTRAP_ADMIN_PASSWORD_STDIN=1` set.

Remove `BOOTSTRAP_ADMIN_TOKEN` afterwards. The script refuses to run if any administrator already exists.

If the bootstrap is interrupted, confirm no administrator exists with `SELECT COUNT(*) FROM users WHERE role='admin' OR is_admin=1;` before retrying.

## Health checks

- Liveness: `GET /healthz` returns `{ ok: true, status: "live" }`.
- Readiness: `GET /health` runs `SELECT 1` against SQLite and returns `{ ok: true }` or 503.

Configure Render to use `/health` as the health-check path.

## Backups

Daily backup:

```powershell
cd C:\project\farmer-store-m14\backend
$env:BACKUP_DIR = "C:\backups\farmer-store"
$env:BACKUP_RETENTION_DAYS = "30"
node scripts/backup-sqlite.cjs
```

Restore verification:

```powershell
$env:RESTORE_FROM = "C:\backups\farmer-store\farmer-store-....sqlite"
node scripts/restore-sqlite.cjs
```

## Safe restart

1. Take a backup.
2. Deploy the new image.
3. Verify `/health`.
4. Run smoke tests.

Never delete the persistent disk or the SQLite file.