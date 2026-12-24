# Farmer Store Complete Production Deployment Runbook

Status: **Prepared, not yet deployed.** All locally executable preparation is
complete; live checks are pending. Public deployment stops at external account authorization and at
approval to commit and push the uncommitted work. See
`C:\Users\Public\fs-audit\deployment\complete-production-launch\` for the audit
report and verdict.

## 1. Selected architecture (zero recurring cost target)

| Layer | Provider | Plan | Why |
|---|---|---|---|
| Frontend SPA + `/api` proxy | Cloudflare Pages + Pages Functions | Free | Static requests are free and unlimited; commercial use is allowed on Free; 500 builds/month; Functions share the 100,000 requests/day Workers Free quota. |
| Backend API (Docker) | Render Web Service | Free | No card required, 750 instance hours/month, 0.1 CPU / 512 MB RAM, TLS included. Sleeps after 15 minutes idle and wakes in about one minute. No persistent disk, so all state lives in PostgreSQL and object storage. |
| PostgreSQL | Neon | Free | 1 GB storage, 100 CU-hours/project/month, no project expiry, scale-to-zero after 5 minutes, TLS. Better than Render Free Postgres, which expires 30 days after creation. |
| Product images | Backblaze B2 (S3-compatible) | First 10 GB free | No card required, 10 GB storage, free API calls, private bucket, S3 endpoint `https://s3.<region>.backblazeb2.com`. Cloudflare R2 (10 GB free/month) is an alternative but requires enabling an R2 subscription in the Cloudflare dashboard. |
| Transactional email | Resend HTTP API | Free (3,000/month, 100/day) | Render Free blocks outbound SMTP ports 25, 465 and 587, so `EMAIL_PROVIDER=resend` is required. A verified sender domain is needed for real recipients. |
| Google OAuth | Google Cloud Console (existing project) | Free | Reuse the existing client; add production origins and callback URL. |

Rejected options:
- **Vercel Hobby**: terms restrict Hobby to personal, non-commercial use. A store is commercial, so Vercel Pro ($20/month) would be required. Cloudflare Pages Free allows commercial use.
- **Oracle Cloud**: excluded by the mission rules.
- **Render Free Postgres**: deleted 30 days after creation, so not a production database.
- **Render Free persistent disk**: persistent disks require a paid instance.
- **SMTP on Render Free**: outbound SMTP ports are blocked.

### Request flow

```
Browser
  -> https://<pages-project>.pages.dev          (Cloudflare Pages static SPA)
  -> https://<pages-project>.pages.dev/api/*    (Pages Function proxy)
  -> https://<render-service>.onrender.com/api/* (Express backend, Docker)
  -> Neon PostgreSQL (DATABASE_SSL=verify-full)
  -> Backblaze B2 bucket (STORAGE_PROVIDER=s3, S3-compatible HTTPS)
  -> Resend HTTPS API (EMAIL_PROVIDER=resend)
```

The `/api/*` proxy keeps the session cookie first-party on the Pages origin
(`SameSite=Lax`, `Secure`) and avoids cross-site cookie blocking and browser CORS
preflights. `BACKEND_ORIGIN` is the only allowed upstream, so the function is not
an open proxy.

## 2. User actions required before deployment

These require your accounts and explicit authorization. Do not paste secrets
into chat; enter them directly in the provider dashboards.

1. **Approve Git publication.** Cloudflare Pages and Render deploy from GitHub
   (`https://github.com/Sumanth14117/farmer-store`). The repository has many
   uncommitted changes plus new deployment files. Review the changed-file
   inventory in the launch report, then approve a commit and a normal (non-force)
   push to `master` or a release branch. No commit or push has been made.
2. **Neon:** create a free project (PostgreSQL 16+, region closest to users),
   copy the owner connection string. This is used only for role provisioning and
   migrations, never as the runtime URL.
3. **Backblaze B2:** create an account (no card for 10 GB), create a **private**
   bucket, create an application key limited to that bucket (read/write/list/delete),
   note the endpoint `https://s3.<region>.backblazeb2.com` and the key ID/secret.
4. **Resend:** create a free account and API key. Verify a sender domain you own
   and use an address on that domain for `EMAIL_FROM`. Without a verified domain,
   registration OTP and password reset email cannot be delivered.
5. **Render:** sign in with GitHub, create a Blueprint/Web Service from the repo
   using `render.yaml`, and fill the `sync: false` environment variables.
6. **Cloudflare Pages:** sign in, create a Pages project from the same repo with
   root directory `frontend`, build command `npm run build`, output `dist`, and
   add the Pages Function environment variable `BACKEND_ORIGIN` set to the Render
   service origin (no trailing slash, no `/api`).
7. **Google Cloud Console:** in the existing OAuth client, add authorized
   JavaScript origin `https://<pages-project>.pages.dev` and authorized redirect
   URI `https://<render-service>.onrender.com/api/auth/google/callback`. Set
   `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_CALLBACK_URL` on
   Render. Local Google sign-in configuration stays unchanged.

## 3. Environment variable checklist

Never commit filled environment files. Generate each secret independently:
`node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"`
for `JWT_SECRET` (or 32 random bytes as 64 hex chars for the 32-byte keys).

### Backend (Render) — mandatory

| Variable | Purpose |
|---|---|
| `NODE_ENV=production` | Enables production validation in `config.js`. Mandatory. |
| `DEPLOYMENT_ENV=production` | Enables production fail-closed checks. Mandatory. |
| `M3_TEST_SECURITY_BYPASS=false` | Must never be true in production. Mandatory. |
| `INSTANCE_COUNT=1` | Single-instance guard for SQLite-backed rate-limit state. Mandatory. |
| `TRUST_PROXY=1` | Trust one Render proxy hop. Mandatory in production. |
| `DATABASE_CLIENT=postgres` | Selects PostgreSQL. Mandatory for this architecture. |
| `DATABASE_URL` | Neon URL for the least-privilege `farmer_store_runtime` role. No SSL query parameters. Mandatory. |
| `DATABASE_SSL=verify-full` | Verified TLS with hostname check. Mandatory. |
| `STORAGE_PROVIDER=s3` | S3-compatible object storage. Mandatory for this architecture. |
| `STORAGE_BUCKET` | Private bucket name. Mandatory. |
| `STORAGE_S3_ENDPOINT` | `https://s3.<region>.backblazeb2.com` (HTTPS required in production). Mandatory. |
| `STORAGE_S3_REGION` | B2 region, e.g. `us-west-004`. Mandatory. |
| `STORAGE_S3_ACCESS_KEY_ID` | Bucket-scoped application key ID. Mandatory. |
| `STORAGE_S3_SECRET_ACCESS_KEY` | Bucket-scoped application key. Mandatory. |
| `STORAGE_S3_FORCE_PATH_STYLE=true` | Path-style bucket addressing for B2. Recommended. |
| `JWT_SECRET` | Access-token signing secret, at least 32 chars. Mandatory. |
| `MFA_ENCRYPTION_KEY` | 64 hex chars. Mandatory in production. |
| `OAUTH_FLOW_ENCRYPTION_KEY` | 64 hex chars. Mandatory in production. |
| `AUTH_RATE_LIMIT_HMAC_SECRET` | 64 hex chars for IP hashing. Mandatory. |
| `EMAIL_OUTBOX_ENCRYPTION_KEY` | 64 hex chars. Mandatory. |
| `DELIVERY_LOCATION_ENCRYPTION_KEY` | 64 hex chars, independent key. Mandatory. |
| `ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION=1` | Active order-address key version (1 or 2). Mandatory. |
| `ORDER_ADDRESS_ENCRYPTION_KEY_V1` | 64 hex chars, independent key. Mandatory. |
| `EMAIL_PROVIDER=resend` | Production requires `resend` or `smtp`; Render Free blocks SMTP. Mandatory. |
| `RESEND_API_KEY` | Resend API key. Mandatory with `resend`. |
| `EMAIL_FROM` | Verified sender address. Mandatory with `resend`. |
| `FRONTEND_BASE_URL` | Exact Pages origin, e.g. `https://<project>.pages.dev`. Mandatory. |
| `CORS_ALLOWED_ORIGINS` | Exact Pages origin (comma-separated allow-list). Mandatory. |
| `COOKIE_SECURE=true` | HTTPS-only cookies. Mandatory in production. |
| `SESSION_COOKIE_SAME_SITE=lax` | Correct for the same-origin Pages proxy. Mandatory choice. |

### Backend (Render) — optional / tuning

| Variable | Purpose |
|---|---|
| `DATABASE_POOL_MAX`, `DATABASE_CONNECTION_TIMEOUT_MS`, `DATABASE_IDLE_TIMEOUT_MS` | Pool sizing; defaults 10, 10000, 30000. Set within Neon pooler limits. |
| `ORDER_ADDRESS_ENCRYPTION_KEY_V2` | Empty until key rotation to version 2. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL` | Enable Google sign-in; set callback to `https://<render-service>.onrender.com/api/auth/google/callback`. Optional. |
| `PEXELS_API_KEY` | Admin image search; optional. |
| `PUSH_VAPID_PUBLIC_KEY`, `PUSH_VAPID_PRIVATE_KEY`, `PUSH_VAPID_SUBJECT` | Web Push; all three or none. Optional. |
| `DELIVERY_ETA_*` | Explicit ETA model; all eight values or none. Optional. |
| `AUTH_RATE_LIMIT_*`, `MARKETPLACE_READ_RATE_LIMIT_*`, `FARMER_APPLICATION_WRITE_RATE_LIMIT_*` | Process-local limits; defaults in `render.yaml`. Optional tuning. |
| `UPLOAD_MAX_BYTES_PER_FARMER`, `UPLOAD_MAX_UPLOADS_PER_HOUR`, `UPLOAD_MIN_FREE_BYTES` | Upload quotas; defaults in `render.yaml`. Optional tuning. |
| `STORAGE_RECONCILE_JOURNAL` | Writable persistent path for failed-cleanup records. Render Free has no persistent disk; leave unset and run reconciliation from an operations workspace. Optional. |

`DB_FILE`, `UPLOAD_DIR` and `STORAGE_LOCAL_ROOT` are not used in this
PostgreSQL + S3 architecture.

### Frontend (Cloudflare Pages)

| Variable | Scope | Purpose |
|---|---|---|
| `BACKEND_ORIGIN` | Pages Function runtime | Render service origin, e.g. `https://farmer-store-backend.onrender.com`. Mandatory. No trailing slash or `/api`. |
| `VITE_API_BASE_URL` | Build-time | Optional; the production default is same-origin `/api`, which this proxy serves. Do not point it at localhost or a different origin. |

### Migration / provisioning only (local machine, never Render)

| Variable | Purpose |
|---|---|
| `POSTGRES_ADMIN_URL` | Neon owner connection string, no SSL query parameters. |
| `POSTGRES_ADMIN_SSL=verify-full` | Verified TLS for admin operations. |
| `POSTGRES_MIGRATOR_PASSWORD`, `POSTGRES_RUNTIME_PASSWORD` | New passwords for the two application roles. |
| `DATABASE_URL` (migrator) | `farmer_store_migrator` URL used only for `node backend/postgres/migrate.js`. |

## 4. Database provisioning and migration

Run these from the repository on a trusted machine with the Neon owner URL in
the environment. Do not put the migrator URL on Render.

`postgres-roles.cjs provision` uses the administrator URL only to create the
roles and grant database/schema privileges. It then opens a second connection
as `farmer_store_migrator` to grant existing objects and configure default
privileges for objects created by future migrations. This is required on Neon,
where the administrator is not a member of `farmer_store_migrator` and cannot
change that role's default privileges (`42501: permission denied to change
default privileges`). No role membership or elevated privilege is added. Both
steps are transactional, and rerunning `provision` safely completes a partial
failure.

```bash
# 1. Create least-privilege runtime and migrator roles (idempotent).
POSTGRES_ADMIN_URL='postgresql://<owner>:<password>@<host>/<db>' \
POSTGRES_MIGRATOR_PASSWORD='<random-32-plus-chars>' \
POSTGRES_RUNTIME_PASSWORD='<random-32-plus-chars>' \
node backend/scripts/postgres-roles.cjs provision

# 2. Apply migrations 0001-0010 in order with the migrator role.
DATABASE_CLIENT=postgres \
DATABASE_URL='postgresql://farmer_store_migrator:<password>@<host>/<db>' \
DATABASE_SSL=verify-full \
node backend/postgres/migrate.js

# 3. Verify role privileges and migration history.
POSTGRES_ADMIN_URL='postgresql://<owner>:<password>@<host>/<db>' \
node backend/scripts/postgres-roles.cjs verify

# 4. Check schema parity against the manifests.
DATABASE_CLIENT=postgres \
DATABASE_URL='postgresql://farmer_store_runtime:<password>@<host>/<db>' \
DATABASE_SSL=verify-full \
node -e "require('./backend/postgres/schemaParity').runSchemaParity({env:process.env}).then(r=>{console.log(JSON.stringify(r,null,2));process.exit(r.ok?0:1)})"
```

Do not import local development or test databases. The production database
starts empty. Create the first administrator through the normal verified
registration flow (email OTP) and then promote that account with the migrator or
owner connection in the Neon SQL editor:

```sql
UPDATE users SET role = 'admin', is_admin = 1
WHERE email = '<your-verified-admin-email>';
```

Verify the row and keep admin credentials out of chat and source control. The
existing SQLite-only `backend/scripts/bootstrap-admin-production.cjs` is not
used in this PostgreSQL architecture.

## 5. Deploy backend on Render

1. Push the approved commit first.
2. Render Dashboard -> New -> Blueprint -> select the repository; Render reads
   `render.yaml`.
3. Enter every `sync: false` variable from section 3.
4. Deploy. Confirm the deploy log shows configuration validation passing and
   the service listening, and `/health` returns 200 JSON.

Free-tier limits to expect: cold start about one minute after 15 minutes idle;
750 instance hours/month; 512 MB RAM; ephemeral local disk; no shell or one-off
jobs.

## 6. Deploy frontend on Cloudflare Pages

1. Cloudflare Dashboard -> Workers & Pages -> Create -> Pages -> Connect to Git.
2. Repository: the Farmer Store repo; branch: the approved branch.
3. Framework preset: Vite (or None); root directory: `frontend`; build command:
   `npm run build`; build output directory: `dist`.
4. Environment variable: `BACKEND_ORIGIN=https://<render-service>.onrender.com`.
5. Save and deploy. `frontend/public/_redirects` provides SPA fallback to
   `/index.html`; `frontend/functions/api/[[path]].js` proxies `/api/*`.
6. Update Render variables `FRONTEND_BASE_URL` and `CORS_ALLOWED_ORIGINS` to
   the final Pages origin and redeploy if the origin changed.

## 6.1 Mandatory Google OAuth proxy deployment order

**Deploy the Render backend before the Cloudflare Pages frontend.** This order is
mandatory for the Google OAuth proxy fix, not a preference.

Why backend-first is mandatory:

- The new frontend starts production Google login with
  `POST /auth/google/start` and `{"oauth_proxy": true}`, then expects the backend
  to redirect to `/auth/google-relay#state=...&code=...` (fragment, never query).
- The new relay page removes the fragment, then sends a `POST` JSON request to
  the same-origin `/api/auth/google/callback` route. The old backend has no POST
  callback route and expects the old query-string GET relay.
- If the frontend is deployed first, marked proxy logins break until the backend
  deploy completes. If the backend is deployed first, the old frontend and direct
  non-proxy Google OAuth remain compatible while the new relay is verified.

Procedure (run after the reviewed changes are approved):

1. **Run local checks before publishing.** From the repository root:
   - Backend OAuth and MFA tests (`node --test test/googleOAuthFlowRegression.test.js test/m35-google-mfa.test.js` in `backend`), plus the backend lint (`npm run lint` in `backend`).
   - Relevant frontend tests, including Pages Function proxy, service worker, and relay tests (`node --test test/apiConfig.test.js test/googleRelayModel.test.js test/googleRelay.test.js test/googleOAuthCallback.test.js test/pagesFunction.test.js test/serviceWorkerHarness.test.js` in `frontend`), plus frontend lint (`npm run lint` in `frontend`).
   - Production frontend build (`npm run build` in `frontend`) and `git diff --check`.
   - Do not continue if a check introduced by this change fails. Record any confirmed pre-existing failures separately.
2. **Commit and push the reviewed changes** to the deployment branch. Do not include secrets, real OAuth codes, or cookie values in commits, logs, or documentation.
3. **Deploy the backend on Render first.** Trigger a Render deploy from the pushed commit and wait for configuration validation and the service to listen. Do not start the Cloudflare Pages production deploy yet.
4. **Verify the backend before the frontend.** On the Render origin, confirm `GET /health` returns `200` JSON. Then confirm the new relay callback is reachable through the existing Pages `/api` proxy: send a safe `POST` with `Content-Type: application/json` and an empty JSON body `{}` to `/api/auth/google/callback`. It must return `200` JSON with a safe internal `redirect` ending in `/auth/callback?error=invalid_state` (a missing state cookie is rejected). This proves the POST relay route exists and the proxy forwards it without using any real authorization code or state. Also confirm the existing GET callback still responds normally for direct non-proxy OAuth.
5. **Only after step 4 passes, deploy the frontend on Cloudflare Pages** from the same reviewed commit. Confirm `BACKEND_ORIGIN` points to the Render origin and that the deploy includes the updated service worker (`sw.js`), relay page, and Pages Function proxy.
6. **Verify Google sign-in with a non-MFA account.** Sign in through Google on the Pages origin. In browser developer tools, confirm the relay navigation is `/auth/google-relay#state=...&code=...` with an empty query string, the fragment disappears from the address bar before the network request, and the callback is a same-origin `POST /api/auth/google/callback` with a JSON body and no code or state in the URL. Confirm the session reaches the application.
7. **Verify Google sign-in with an MFA-enrolled account.** Complete Google sign-in and confirm the browser lands on `/login#mfa_challenge=...`. Before entering the authenticator code, confirm no authenticated session exists: no application refresh cookie beyond the MFA binding cookie, refresh returns no access token, the navbar does not show account controls, and protected routes remain inaccessible. Complete TOTP or recovery verification and confirm the session is created only after MFA succeeds.
8. **Verify session and account controls.** After each successful sign-in, reload the page and confirm the session persists. Confirm the navbar shows the account controls (profile/account menu and sign-out). Sign out and confirm the session is cleared, refresh no longer restores a session, and protected routes redirect to sign-in.
9. **Check cache storage and history.** Confirm the browser Cache Storage contains no `/auth/*` navigation entries and no URL with OAuth query parameters. Confirm browser history does not retain the relay fragment after the page has loaded.
10. **Rollback considerations if the frontend deployment fails.**
    - If the Pages deploy fails before production switches, leave the new backend deployed. It remains compatible with direct (non-proxy) Google OAuth and is ready for a corrected frontend deploy.
    - If the new frontend is live and broken, roll back Cloudflare Pages to the previous successful production deployment. Keep the new Render backend deployed; it still supports direct GET callbacks and is required when the corrected frontend is redeployed.
    - Do not roll back the Render backend while the new frontend is live: that frontend requires the fragment relay and POST callback. If a backend rollback is unavoidable, roll back the frontend first (or simultaneously).
    - This OAuth relay change makes no database migration. Do not drop or rewrite production data during rollback.

## 7. Post-deploy smoke tests

Run the non-destructive smoke script from the repository:

```bash
SMOKE_FRONTEND_URL='https://<project>.pages.dev' \
SMOKE_BACKEND_URL='https://<render-service>.onrender.com' \
node backend/scripts/smoke-prod.cjs
```

It checks homepage, `/store` SPA fallback, backend `/health`, backend `/healthz`,
`/api/products?limit=1`, admin route protection (401/403) and an unknown image
(404). Then complete the manual authenticated checks with disposable accounts:

- Customer: sign-up with OTP (requires Resend delivery), sign-in, search,
  category/price filters, sorting, pagination, product detail, cart quantity and
  stock cap, wishlist, recently viewed, checkout validation and order creation.
  Payment remains the existing online-payment-later flow; no payment gateway is
  configured, so do not claim real payment processing.
- Farmer: approved farmer sign-in, dashboard, product create/edit, image upload,
  image owner-only view, public image view after approval, image delete, farmer
  orders.
- Admin: unauthenticated admin routes return 401/403; admin sign-in and MFA,
  moderation, featured products, order oversight.
- Infrastructure: restart the Render service and confirm Neon data and B2
  images persist; check `/ready`; confirm logs contain no secret values.

## 8. Operations

### Health checks

- Backend origin `/healthz`: process liveness.
- Backend origin `/health`: bounded `SELECT 1` against the selected database.
- Backend origin `/ready`: database probe plus storage provider health check. These three endpoints are not under `/api`, so check them on the Render origin; the Pages Function proxies only `/api/*`.
- Frontend `/healthz`: built `index.html` exists.
- External uptime monitor: point at the Pages origin `/` and backend `/health`.

### Database backup and restore

Neon Free provides a 6-hour point-in-time restore window and one manual snapshot.
In addition, take logical dumps with the existing script from a machine that has
PostgreSQL client tools (or Docker) and the migrator/runtime URL:

```bash
BACKUP_DIR='./backups' DATABASE_URL='postgresql://farmer_store_runtime:<password>@<host>/<db>' \
DATABASE_SSL=verify-full node backend/scripts/backup-postgres.cjs
```

Restore only into a disposable target whose URL contains `restore` (the script
enforces this) and verify before any production restore. Dumps are plaintext;
store them encrypted and offsite. Product images are not in the database dump:
back up the B2 bucket (B2 versioning or `b2 sync`/S3 copy to a second bucket) at
a compatible point and test restoring database and images together.

### Image backup

Enable B2 object versioning or schedule a periodic copy of the bucket to a
second private bucket. Product image keys are UUIDs; database `product_images`
rows reference them. Reconciliation (`node backend/scripts/reconcile-storage.cjs`
dry-run, then `--apply`) runs from an operations workspace with the production
environment and `m13-image-manifest.json` present; never run `--apply` without
reviewing the dry run.

### Rollback

1. **Backend code:** Render Dashboard -> Deploys -> select the previous
   successful deploy -> Redeploy. Database migrations 0001-0010 are additive; do
   not drop schema on rollback.
2. **Frontend code:** Cloudflare Pages -> Deployments -> select the previous
   production deployment -> Rollback to this deployment.
3. **Configuration:** restore previous Render/Pages environment values.
4. **Database:** for data corruption, restore the Neon snapshot or logical dump
   into a new database, point `DATABASE_URL` to it after verification, then
   redeploy. Never test restores against the live database.
5. **Emergency stop:** suspend the Render service or disable the Pages
   production deployment. No DNS or paid resource cleanup is needed for free
   tiers.

### Troubleshooting

| Symptom | Check |
|---|---|
| Backend exits at startup | Render logs for the configuration validation message; verify all mandatory keys and 64-hex key format. |
| `STORAGE_SDK_UNAVAILABLE` | `@aws-sdk/client-s3` is now in `backend/package.json`; rebuild the Docker image from the pushed commit. |
| `/ready` returns 503 | Database probe (Neon URL, `DATABASE_SSL=verify-full`) or storage `headBucket`/list check (B2 endpoint, bucket, key permissions). |
| Pages `/api/*` returns 503/502 | `BACKEND_ORIGIN` missing/invalid on Pages, or Render service asleep/unreachable. |
| Login cookie not persisted | Confirm the browser is on the Pages origin, `COOKIE_SECURE=true`, and the Pages Function forwards `set-cookie`. |
| Registration OTP not delivered | Resend API key, verified domain and `EMAIL_FROM`; Render Free cannot use SMTP. |
| Images 404 after upload | B2 credentials, bucket privacy, `STORAGE_PROVIDER=s3`, and that the image is approved/public or requested by its owner. |
| Cold start delay | Expected on Render Free after 15 idle minutes; first request takes about one minute. |

## 9. Cost summary

| Resource | Free allowance | Recurring cost if within limits |
|---|---|---|
| Cloudflare Pages | 500 builds/month, static requests free/unlimited, Functions 100,000 req/day | $0 |
| Render Free Web Service | 750 instance hours/month, 512 MB RAM, sleeps after 15 min | $0 |
| Neon Free | 1 GB storage, 100 CU-hours/month, no expiry | $0 |
| Backblaze B2 | 10 GB storage, free API calls, 3x storage free egress/month | $0 |
| Resend Free | 3,000 emails/month, 100/day | $0 |
| Google OAuth | Free | $0 |

No paid resource has been created or is proposed by this runbook. Exceeding a
free limit can interrupt service or require an upgrade; approve any paid plan
before enabling it.

## 10. Known limitations

- Render Free sleeps after 15 minutes idle (about one minute cold start) and may
  restart at any time; it has no persistent disk and no shell.
- Rate-limit buckets and some cleanup bookkeeping are process-local; the
  topology is single-instance (`INSTANCE_COUNT=1`). Multiple replicas need a
  shared limiter.
- `STORAGE_RECONCILE_JOURNAL` cannot persist on Render Free; failed cleanup
  errors are logged and the orphaned objects are found by reconciliation
  dry-run/apply.
- Cloudflare Pages Function proxies from Cloudflare to Render, so the backend
  sees the proxy hop for client-IP resolution; per-IP rate limits are less
  precise. `TRUST_PROXY=1` trusts only the single Render hop.
- Backup scheduling, offsite encrypted copies, PITR automation and measured
  RPO/RTO are not implemented; Neon provides a 6-hour restore window.
- Online payments are not configured; orders use the existing payment-later
  flow.
- Live Google OAuth, Resend delivery, Neon connectivity, B2 operations and
  public URLs are **not verified** until the user completes provisioning and
  deployment.
