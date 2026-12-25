# PostgreSQL 18 isolated verification procedure

This procedure verifies Farmer Store PostgreSQL migrations and concurrency
behavior on a fresh, isolated database. It never uses production data or
production credentials.

## Environment

- PostgreSQL 18 (Docker image `postgres:18` or a native cluster).
- Node.js 22 or newer.
- The Farmer Store backend in `backend/`.
- A disposable database named `farmer_store_pg18_test`.

## 1. Start an isolated PostgreSQL 18 server

Docker:

```bash
docker run -d --name fs-pg18-test \
  -e POSTGRES_PASSWORD=fs_test_password \
  -p 127.0.0.1:55432:5432 \
  postgres:18
```

Native cluster alternative: create a cluster on an unused port and start it.

## 2. Create a fresh test database

```bash
PGPASSWORD=fs_test_password createdb \
  -h 127.0.0.1 -p 55432 -U postgres \
  farmer_store_pg18_test
```

## 3. Configure environment variables

```bash
export NODE_ENV=test
export DEPLOYMENT_ENV=test
export M3_TEST_SECURITY_BYPASS=true
export DATABASE_CLIENT=postgres
export DATABASE_SSL=disable
export DATABASE_URL=postgresql://postgres:fs_test_password@127.0.0.1:55432/farmer_store_pg18_test
export POSTGRES_TEST_DATABASE_URL=$DATABASE_URL
export JWT_SECRET=pg18-verification-secret-not-for-production
export MFA_ENCRYPTION_KEY=$(node -e "process.stdout.write('56'.repeat(32))")
export OAUTH_FLOW_ENCRYPTION_KEY=$(node -e "process.stdout.write('78'.repeat(32))")
export AUTH_RATE_LIMIT_MAX=1000
```

## 4. Apply all migrations

```bash
cd backend
node postgres/migrate.js
```

Expected: 14 migrations applied, 0 failed. Confirm migration 0014 is present:

```bash
PGPASSWORD=fs_test_password psql -h 127.0.0.1 -p 55432 \
  -U postgres -d farmer_store_pg18_test \
  -c "SELECT version, name FROM schema_migrations ORDER BY version;"
```

## 5. Verify migration 0014 specifically

Check that the Google MFA step-up purposes and MFA setup columns exist:

```bash
PGPASSWORD=fs_test_password psql -h 127.0.0.1 -p 55432 \
  -U postgres -d farmer_store_pg18_test \
  -c "\d users" | grep -E "mfa_setup_session_id|mfa_setup_expires_at|mfa_enrolled_at"
```

## 6. Migration rollback and reapplication

PostgreSQL migration runner does not implement down migrations. Use a fresh database snapshot instead:

```bash
# Save a pre-migration snapshot
PGPASSWORD=fs_test_password pg_dump -h 127.0.0.1 -p 55432 \
  -U postgres farmer_store_pg18_test > /tmp/pg18-pre-migration.sql

# Drop and recreate the database
PGPASSWORD=fs_test_password dropdb -h 127.0.0.1 -p 55432 -U postgres farmer_store_pg18_test
PGPASSWORD=fs_test_password createdb -h 127.0.0.1 -p 55432 -U postgres farmer_store_pg18_test

# Reapply all migrations from scratch
cd backend && node postgres/migrate.js

# Second run must report all migrations as already applied
cd backend && node postgres/migrate.js
```

Expected: first run applies 14 migrations; second run applies 0 and reports 14 already applied.

## 7. Concurrency and security tests

Run the PostgreSQL-gated test files:

```bash
cd backend
node scripts/run-tests.cjs \
  test/postgresMigrationRunner.test.js \
  test/postgresConcurrency.test.js \
  test/postgresSchema.integration.test.js \
  test/postgresTriggerSecurity.test.js \
  test/m35-google-mfa.test.js \
  test/m35-migration.test.js \
  test/mfa-release-blockers.test.js
```

These cover:

- Migration runner behavior and checksums.
- Concurrent product/order serialization.
- Schema and trigger security.
- MFA enrollment and recovery-code flows.
- Google subject uniqueness.
- Password and session rotation.
- Security-event transaction rollback where tested.

## 8. Security-event rollback verification

Confirm that a failed security-event insert rolls back the transaction. This is
covered by the security-event and MFA tests when PostgreSQL is available. If a
dedicated test is added, it must run against the isolated database only.

## 9. Cleanup

```bash
docker rm -f fs-pg18-test
```

## Current execution status

Execution is blocked on this Windows host because PostgreSQL 18 backend processes
terminate with `STATUS_DLL_INIT_FAILED` (`0xC0000142`) on the first client
connection. The procedure above is ready for Linux or CI. No production database
or production credentials are used.