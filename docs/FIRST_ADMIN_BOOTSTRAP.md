# First administrator bootstrap

`backend/scripts/bootstrap-first-admin.js` creates the first and only administrator for a
local Farmer Store 2.0 database. It is a local command-line utility, not an HTTP endpoint.

## What the utility does

- Uses the configured primary database (`DB_FILE`), and refuses any path other than
  `backend/data/m13-demo/farmer-store-demo.sqlite`.
- Refuses in production, when `M3_TEST_SECURITY_BYPASS` is enabled, when the expected
  database is missing, or when the schema has not been migrated.
- Refuses when any administrator already exists (`role = 'admin'` or `is_admin = 1`).
- Creates exactly one account with `role = 'admin'`, `is_admin = 1`, `status = 'active'`,
  `email_verified = 1`, and an scrypt password hash produced by the existing
  `passwordService`.
- Never promotes, edits, or deletes a customer or farmer, never resets a password, and
  never disables or bypasses MFA.
- Writes one `admin_bootstrapped` row to `security_events` in the same transaction as the
  account insert. The event is visible under Account Security after sign-in.
- Accepts no command-line arguments and never accepts a password on the command line.
  Passwords are read through hidden interactive prompts.
- Never prints the password, password hash, MFA secret, recovery codes, or session tokens.

## Preconditions

1. Work on the intended machine and repository only. The utility is local-only and is
   intentionally unavailable over HTTP.
2. Confirm the configured database path. `backend/config.js` reads `DB_FILE` from
   `backend/.env` (or `ENV_FILE`). The expected value for this workspace is:

   ```text
   C:\project\farmer-store-m14\backend\data\m13-demo\farmer-store-demo.sqlite
   ```

3. Confirm no administrator exists. Read-only query:

   ```sql
   SELECT COUNT(*) FROM users WHERE role = 'admin' OR is_admin = 1;
   ```

   The result must be `0`. If it is not zero, use the existing administrator instead of
   running this utility.

4. Confirm the backend has started at least once so migrations completed. The utility
   checks for required `users` columns and the `security_events` table, but it never runs
   migrations itself.

5. Confirm the same `MFA_ENCRYPTION_KEY` is configured for the backend and for the
   bootstrap process. Set it in `backend/.env` (or `ENV_FILE`) so both use the identical
   key. Use a stable 32-byte hexadecimal value (64 hex characters). Changing this key
   later makes existing MFA secrets undecryptable. The utility probes encryption and
   decryption before creating anything, because MFA enrollment must remain possible
   immediately after creation.

6. Take a verified SQLite backup and record its location. Use SQLite's online backup API
   or another consistent SQLite backup method. Verify the backup can be opened and passes
   `PRAGMA integrity_check` before proceeding.

7. Use an interactive terminal. Piped input and non-TTY shells are rejected.

8. If you need a strictly exclusive maintenance window, stop the backend and every other
   writer before running the utility. Otherwise SQLite serializes the short write
   transaction as usual.

## Exact command

From the repository root:

```powershell
cd C:\project\farmer-store-m14\backend
node scripts/bootstrap-first-admin.js
```

Do not pass arguments. The utility rejects any argument.

## Prompt sequence

1. It prints the configured database path and the expected primary database path.
2. It asks you to type the full target database path. A mismatch cancels the run before
   any change.
3. It asks for the administrator display name (2–100 characters) and email address.
4. It asks for the password twice with hidden input. The password must satisfy the
   existing password policy. Because the account starts without MFA, the password-only
   minimum of 15 Unicode code points applies. Common-password blocklist checks also apply.
5. It asks you to type `VERIFIED` to acknowledge that you control the mailbox.
6. It asks you to type `MFA` to acknowledge that you will enroll MFA immediately.
7. It creates the account and prints only the new user ID, email, and role.

No secret is echoed or logged.

## Email verification behavior

The utility marks the account email-verified at creation. Local CLI use cannot complete
the normal one-time-code email flow, and the administrator APIs require a verified email.
The `VERIFIED` acknowledgement is therefore mandatory: it records that the operator
asserts control of that mailbox. The account still cannot use administrator APIs until MFA
enrollment and MFA login completion succeed.

## MFA enrollment procedure

The account is created with `mfa_enabled = 0`. Administrator routes return
`403 MFA enrollment required` until enrollment is complete.

1. Sign in with the new email and password. Password login succeeds without an MFA
   challenge while `mfa_enabled = 0`.
2. Open `/account-security` in the frontend.
3. Under **MFA**, choose **Setup MFA** and re-enter the current password.
4. The page shows a TOTP secret. Add it to an authenticator application using the
   `otpauth://` URI or the displayed secret. The issuer is `FarmerStore`, with 6 digits
   and a 30-second period.
5. Enter the current 6-digit code under **Code** and choose the verify/enable action.
6. Ten recovery codes are shown once. Store them offline before leaving the page. The
   server stores only hashes.
7. Sign out and sign in again. Login now returns an MFA challenge; complete it with the
   authenticator code or a recovery code.

The utility deliberately does not enroll MFA for you. It only refuses to run if MFA
encryption is unavailable, so enrollment cannot be blocked by configuration after the
account has already been created.

## Access verification

- Before MFA enrollment, `GET /api/admin/users` returns `403` with
  `MFA enrollment required`.
- After enrollment and a completed MFA login, open `/admin/users` or `/dashboard` and
  confirm the administrator pages load.
- Confirm the Account Security page lists an `admin_bootstrapped` event.
- Confirm the customer and farmer accounts, catalogue, orders, delivery profiles, roles,
  and authorization behavior are unchanged.

## Avoiding a double bootstrap

The utility checks for an existing administrator before prompting and again inside the
same `BEGIN IMMEDIATE` transaction as the insert. A second run, including two concurrent
runs, fails with `Bootstrap refused: An administrator already exists...` and changes
nothing.

Do not:

- delete the `users` table or an administrator row to make the utility run again;
- promote an existing customer or farmer by editing the database;
- rerun a seed script that resets accounts;
- add a bootstrap HTTP route or a startup auto-create path.

If the utility refuses because an administrator exists, recover access through the
existing account, password recovery, MFA recovery codes, or a reviewed local
maintenance procedure.

## Recovery when enrollment fails

- **Cancelled prompt or mismatched confirmation:** no transaction ran. Nothing changed;
  rerun when ready.
- **Creation failed:** the account insert and audit insert are in one transaction. A
  failure rolls both back. Confirm no administrator was created, then rerun.
- **MFA setup fails after creation** (for example the key was removed or changed): the
  administrator account already exists and remains usable for password login, but
  administrator APIs stay blocked. Fix the MFA configuration with the intended stable key,
  restart the backend through the normal reviewed process, sign in, and run **Setup MFA**
  again. Do not create a second account.
- **Setup succeeded but code verification failed:** the encrypted secret was stored but
  `mfa_enabled` remains `0`. Run **Setup MFA** again; the new secret replaces the old one.
  Use the newest secret in the authenticator.
- **Recovery codes were not saved:** if the authenticator still works, disable and
  re-enable MFA to generate a new set of codes. If both the authenticator and the recovery
  codes are lost, stop and plan a reviewed local recovery from a verified backup. Do not
  hand-edit `mfa_*` columns without a tested recovery plan.
- **Database was restored from backup:** the restored database may predate the account.
  Confirm no administrator exists in the restored copy, then rerun the utility against
  the restored primary database.

## Explicit non-goals

The utility does not:

- run migrations or seeders;
- start, stop, or restart servers;
- change `.env` or other configuration;
- send email or expose a one-time code;
- create, modify, or reset any non-administrator account;
- weaken MFA policy or add a bypass for administrator access.
