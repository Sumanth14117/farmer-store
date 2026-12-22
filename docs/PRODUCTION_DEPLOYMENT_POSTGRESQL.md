# Production Deployment: PostgreSQL and Product Storage

Status: **Not production-ready for cutover.** SQLite remains the default and existing SQLite databases are never silently migrated to PostgreSQL. This runbook documents the implemented controls and the remaining blockers.

## Database selection

- `DATABASE_CLIENT=sqlite` (default) keeps the existing SQLite deployment and data.
- `DATABASE_CLIENT=postgres` requires a validated `DATABASE_URL`; failures stop startup and never fall back to SQLite.
- `DATABASE_SSL=verify-full` is the default (verified TLS with certificate and hostname checks). Only `verify-full`, `true`, `disable`, and `false` are accepted; `require`, `no-verify`, `verify-none`, `prefer`, `allow`, and `verify-ca` are rejected. TLS can be disabled only explicitly (`disable`/`false`) for a trusted local/CI disposable database.
- Do not put SSL query parameters (`sslmode`, `ssl`, `sslcert`, `sslkey`, `sslrootcert`, `uselibpqcompat`, `sslnegotiation`) in either `DATABASE_URL` or `POSTGRES_ADMIN_URL`; both use the same validator (`backend/postgresSsl.js`) and reject URL SSL parameters outright without stripping or ignoring them. Configure TLS exclusively through `DATABASE_SSL` or `POSTGRES_ADMIN_SSL`.
- Pool settings: `DATABASE_POOL_MAX` (1-50, default 10), `DATABASE_CONNECTION_TIMEOUT_MS` (100-120000, default 10000), `DATABASE_IDLE_TIMEOUT_MS` (1000-600000, default 30000). For a hosted pooler, choose values within that pooler's limits.
- `DB_FILE` remains required to be an absolute persistent path in production when SQLite is selected.

## Roles

Provision least-privilege roles with `backend/scripts/postgres-roles.cjs` using a privileged administrator URL:

- `farmer_store_migrator`: login role, `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`; owns migrations, schema DDL and trusted extension creation (including `pgcrypto`).
- `farmer_store_runtime`: login role, `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`; schema `USAGE` and table/sequence DML plus function `EXECUTE` only. It has no schema or database `CREATE` privilege.

```bash
POSTGRES_ADMIN_URL=postgresql://admin:secret@db:5432/farmer_store \
POSTGRES_ADMIN_SSL=verify-full \
POSTGRES_MIGRATOR_PASSWORD=... \
POSTGRES_RUNTIME_PASSWORD=... \
node backend/scripts/postgres-roles.cjs provision
node backend/scripts/postgres-roles.cjs verify
```

- `POSTGRES_ADMIN_URL` must be a valid `postgres://`/`postgresql://` URL without SSL query parameters (same policy as `DATABASE_URL` via `backend/postgresSsl.js`).
- `POSTGRES_ADMIN_SSL`: defaults to `verify-full` in all environments and accepts only `verify-full`, `true`, `disable`, or `false` (rejects `require`, `no-verify`, `verify-none`, `prefer`, `allow`, `verify-ca`); `disable` is only appropriate for an explicitly trusted local/CI disposable database.
- Provisioning runs in two transactions. The administrator connection creates or updates both login roles and grants database/schema privileges. A second connection logs in as `farmer_store_migrator` (same host, port and database as `POSTGRES_ADMIN_URL`, using `POSTGRES_MIGRATOR_PASSWORD`) to grant runtime access on existing objects, revoke `PUBLIC` function execution, and set migrator-owned default privileges.
- Default privileges are changed by the migrator role itself. PostgreSQL rejects `ALTER DEFAULT PRIVILEGES FOR ROLE farmer_store_migrator` when the administrator is not a member of that role; hosted administrators such as Neon are not members. Do not grant role membership or elevated privileges to work around this. The script does not require administrator membership.
- Provisioning is transactional and idempotent. If the migrator transaction fails after the administrator transaction commits, rerunning `provision` safely completes the missing grants and default privileges.
- `verify` fails if either role is missing or over-privileged, if PUBLIC still has `EXECUTE` on a migrator-owned function, if the runtime role can create schema/database objects, if runtime privileges over domain tables/functions have gaps, if migrator default privileges do not grant runtime table DML, sequence `USAGE`/`SELECT`, and function `EXECUTE`, if default function privileges still grant `PUBLIC`, or if the runtime role holds `INSERT`, `UPDATE`, `DELETE`, or `TRUNCATE` on `public.postgres_schema_migrations`.
- The migrator role is required to hold `CREATE` on the target database so the migration can install `pgcrypto`; the runtime role is explicitly denied it.
- Function execution is revoked from `PUBLIC` and granted to runtime through migrator default privileges, so fresh provisioning -> migration does not require pre-existing runtime grants. New functions created by the migrator also do not grant `EXECUTE` to `PUBLIC`.
- If provisioning fails with `42501: permission denied to change default privileges`, the script is out of date or the administrator URL was used manually for default privileges; update the script and rerun `provision`.
- Forward migration `0010_compat_function_security.sql` hardens the eight SQLite compatibility functions from `0009` with `SECURITY INVOKER`, pinned `SET search_path = pg_catalog, pg_temp`, schema-qualified references, and `REVOKE ALL ... FROM PUBLIC` without altering checksummed migration `0009`.

## Migrations

Run migrations as the migrator role before starting application traffic:

```bash
DATABASE_CLIENT=postgres DATABASE_URL=postgresql://farmer_store_migrator:...@db:5432/farmer_store \
DATABASE_SSL=verify-full node backend/postgres/migrate.js
```

- Migrations run in a transaction under a PostgreSQL advisory lock and record version, name and checksum in `postgres_schema_migrations`.
- `backend/postgres/schemaParity.js` compares the live schema with `schema-manifest.json` and `trigger-parity-manifest.json`: tables, columns/types/nullability, primary keys, unique/foreign/check constraints, structural index shape, trigger/function counts and migration checksums/names. Unsupported parity dimensions are reported explicitly rather than claimed as verified.
- The runtime process must use the `farmer_store_runtime` URL, never the migrator URL. The migrator URL belongs only in the migration/CI secret context.

## Product image storage

Storage is provider-based (`backend/storageAdapter.js`):

- `STORAGE_PROVIDER=local` (default): `STORAGE_LOCAL_ROOT` (or `UPLOAD_DIR`) must be an absolute persistent directory in production. Uploaded files are re-encoded and stored under UUID keys with atomic temp-file writes.
- `STORAGE_PROVIDER=s3` or `supabase`: requires `STORAGE_BUCKET`, `STORAGE_S3_ENDPOINT` (HTTPS in production), `STORAGE_S3_REGION`, `STORAGE_S3_ACCESS_KEY_ID` and `STORAGE_S3_SECRET_ACCESS_KEY`. Unknown providers and missing credentials fail startup; there is no implicit local-disk fallback.
- `STORAGE_CLIENT` must not be a string; clients are created from validated configuration or injected by tests only.
- S3-compatible storage uses `@aws-sdk/client-s3`, which is declared in `backend/package.json` and the lockfile. Configuration is validated at startup and remote selection fails closed on missing or invalid credentials. Contract and failure-recovery tests use injected/mock S3 clients; live S3/Supabase behavior is **NOT TESTED** without real bucket credentials.

Routes serve `/api/product-images/:key` through the configured provider after rechecking authorization and public eligibility on every request; responses keep `X-Content-Type-Options: nosniff`, CSP sandbox and `Cross-Origin-Resource-Policy: cross-origin`.

### Storage reconciliation

Run the reconciliation tool from `backend/` with the same database and storage environment as the application:

```bash
# Always review the dry run first.
node scripts/reconcile-storage.cjs
node scripts/reconcile-storage.cjs --apply
```

- It uses the selected database handle (SQLite or PostgreSQL) and the configured storage provider.
- Reports referenced database objects, scanned objects, missing referenced keys, managed unreferenced orphan keys, unmanaged/protected keys and errors.
- Managed keys are UUID filenames (`.jpg`, `.png`, `.webp`). `--apply` deletes only managed, unreferenced keys that are not listed as protected in `backend/catalogue/m13-image-manifest.json`. It never deletes unmanaged names or directory contents outside the provider.
- The production runtime image intentionally excludes catalogue evidence, including that manifest. Startup orphan cleanup therefore preserves all database-referenced keys but cannot preserve manifest-only keys unless reconciliation runs from an operations workspace containing the manifest; keep that manifest available when reconciling production uploads.
- When the provider cannot list objects, orphan detection is skipped and referenced objects are checked individually; the report says so.
- If `STORAGE_RECONCILE_JOURNAL` points to a writable persistent path, failed post-commit image cleanups append a JSONL record; reconciliation surfaces interrupted operations.
- `scripts/reconcile-uploads.cjs` is retained only as an alias to `reconcile-storage.cjs`; it no longer walks/deletes files directly.

## Health, readiness and logging

- `/healthz`: process liveness only.
- `/health`: bounded selected-database probe (`SELECT 1`) returning 200 or 503; it never returns credentials or database URLs.
- `/ready`: bounded selected-database probe **and** storage provider health check (`local` root writable, or S3-compatible bucket/listing check). A database or storage failure returns 503 `not_ready`.
- Application runtime logs use `backend/logger.js` JSON lines with field-name redaction (password, secret, token, authorization, cookie, connection string/URL, JWT, key/credential fields). Messages and fields must still never contain raw secrets. There is no built-in access log shipping, log rotation or central aggregation in this repository; configure those at the platform/container layer.

## Backup and recovery

- SQLite: `backend/scripts/backup-sqlite.cjs`.
- PostgreSQL: `backend/scripts/backup-postgres.cjs` runs `pg_dump` (or `docker exec` with `DOCKER_POSTGRES_CONTAINER`) and writes a plain SQL dump with mode `0600` into `BACKUP_DIR` (or `./backups`). `BACKUP_RETENTION_DAYS` removes matching `farmer-store-postgres-*.sql` files older than the cutoff.
- Restore: `backend/scripts/restore-postgres.cjs` with `RESTORE_FROM` and `RESTORE_TARGET_DATABASE_URL` (target URL must contain `restore` unless `RESTORE_TARGET_CONFIRM=yes`). Always test restores into a disposable database, never an evidence or production database.
- Product images live in the configured storage provider and are **not** included in the database dump. Back up `STORAGE_LOCAL_ROOT`/`UPLOAD_DIR` (or configure provider-native versioning/backup) at a compatible recovery point and test restoring both database and files together.
- Remaining backup/DR gaps: dumps are unencrypted plaintext, there is no scheduled backup job, no offsite/object-lock copy, no WAL archiving/PITR, no restore automation and no measured or verified production RPO/RTO. Do not claim production recovery readiness until these are implemented and restore-tested.

## Remaining production blockers

- Live S3/Supabase storage verification is blocked: the SDK is installed, but no cloud test resources or credentials were used. Only mocked/injected provider contract and failure-recovery tests have run; live bucket operations remain untested.
- PostgreSQL was validated with disposable local PostgreSQL 16 databases, role provisioning/verification and schema parity; a production-provider-specific cutover (managed pooler, certificate chain, backup/PITR, real data import from an existing SQLite database) still requires separate verification.
- Backup/DR lacks offsite storage, encryption, scheduling, PITR and verified RPO/RTO.
- Rate-limit buckets and some cleanup bookkeeping are process-local; the supported topology is a single backend instance (`INSTANCE_COUNT=1`). Multiple replicas need a shared limiter/store design.
- RLS is intentionally not enabled; database access is through the Express API using least-privilege roles. Enable RLS only if direct database access is introduced.
- Production image build/startup must be re-verified after changes; see the P6.16 evidence report for the latest actual result.
