const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "m3-sec-test-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "m3-test-secret-never-use-in-production-1234567890";
process.env.DB_FILE = path.join(root, "m3.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.AUTH_RATE_LIMIT_MAX = "1000";

const db = require("../db");
const { all, get, run } = require("../sqlite");
const PS = require("../passwordService");
const SRL = require("../securityRateLimit");
const { hasFreshGoogleAuthTime, GOOGLE_REAUTH_MAX_AGE_SECONDS } = require("../authRoutes");
const { cleanupReauthTokens } = require("../reauthCleanup");
const { validateSecurityMode } = require("../securityMode");

test("password hashing: new hash verifies", async () => {
  await db.ready;
  const h = await PS.hashPassword("correct horse battery staple 12345");
  assert.ok(PS.isScryptHash(h));
  const v = await PS.verifyPassword("correct horse battery staple 12345", h);
  assert.equal(v.ok, true);
});

test("password hashing: blocklist rejects common password", () => {
  assert.equal(PS.checkBlocklist("password").blocked, true);
});

test("password hashing: invalid hash params rejected", async () => {
  assert.equal(await PS.scryptVerify("x", "scrypt:v1:1:1:1:16:AAAA:AAAA"), false);
});

test("rate limit config: invalid env rejected", () => {
  const prev = process.env.AUTH_RL_IP_MAX;
  process.env.AUTH_RL_IP_MAX = "0";
  assert.throws(() => SRL.validateConfig());
  process.env.AUTH_RL_IP_MAX = "abc";
  assert.throws(() => SRL.validateConfig());
  if (prev === undefined) delete process.env.AUTH_RL_IP_MAX; else process.env.AUTH_RL_IP_MAX = prev;
});

test("migration count includes Google reauthentication protections", async () => {
  const versions = (await all(db, "SELECT version FROM schema_migrations ORDER BY version")).map((row) => row.version);
  assert.ok(versions.includes(27), "the Google reauthentication migration is applied");
  assert.ok(versions.includes(47), "the demo listing migration is applied");
  assert.ok(versions.includes(48), "the Google MFA step-up migration is applied");
});

test("Google reauthentication flow and proof tables are installed", async () => {
  const flows = await all(db, "PRAGMA table_info(google_reauth_flows)");
  const proofs = await all(db, "PRAGMA table_info(google_reauth_proofs)");
  assert.ok(flows.some(c => c.name === "nonce_hash"));
  assert.ok(proofs.some(c => c.name === "id_token_hash"));
});

test("Google reauthentication requires a current auth_time and explicit test bypass", () => {
  const now = 1_800_000_000_000;
  assert.equal(hasFreshGoogleAuthTime(Math.floor(now / 1000), now), true);
  assert.equal(hasFreshGoogleAuthTime(Math.floor(now / 1000) - GOOGLE_REAUTH_MAX_AGE_SECONDS, now), true);
  assert.equal(hasFreshGoogleAuthTime(Math.floor(now / 1000) - GOOGLE_REAUTH_MAX_AGE_SECONDS - 1, now), false);
  assert.equal(hasFreshGoogleAuthTime(Math.floor(now / 1000) + 1, now), false);
  assert.equal(hasFreshGoogleAuthTime(undefined, now), false);
  assert.throws(() => validateSecurityMode({ NODE_ENV: "test", DEPLOYMENT_ENV: "production", M3_TEST_SECURITY_BYPASS: "true" }));
  assert.throws(() => validateSecurityMode({ NODE_ENV: "test", DEPLOYMENT_ENV: "production", M3_TEST_SECURITY_BYPASS: "false" }));
  assert.equal(validateSecurityMode({ NODE_ENV: "test", DEPLOYMENT_ENV: "test", M3_TEST_SECURITY_BYPASS: "true" }).testSecurityBypass, true);
  assert.equal(validateSecurityMode({ NODE_ENV: "test", DEPLOYMENT_ENV: "test" }).testSecurityBypass, false);
});

test("reauth cleanup removes old expired proofs in bounded batches and retains live proofs", async () => {
  await db.ready;
  const now = new Date("2026-12-05T12:00:00.000Z");
  await run(db, "INSERT INTO users(name,email,password,role,status) VALUES('Cleanup','cleanup-m3@example.test','x','customer','active')");
  const user = await get(db, "SELECT id FROM users WHERE email='cleanup-m3@example.test'");
  await run(db, "INSERT INTO sessions(id,user_id,refresh_token_hash,csrf_token,created_at,last_used_at,expires_at) VALUES('cleanup-session',?,?,?, ?,?,?)", [user.id, "x".repeat(64), "csrf-cleanup", now.toISOString(), now.toISOString(), new Date(now.getTime() + 86_400_000).toISOString()]);
  await run(db, "INSERT INTO google_reauth_proofs(id,user_id,session_id,operation,token_hash,id_token_hash,expires_at,created_at) VALUES('old-proof',?,'cleanup-session','set_password',?,?,?,?)", [user.id, "a".repeat(64), "b".repeat(64), new Date(now.getTime() - 31 * 86_400_000).toISOString(), new Date(now.getTime() - 32 * 86_400_000).toISOString()]);
  await run(db, "INSERT INTO google_reauth_proofs(id,user_id,session_id,operation,token_hash,id_token_hash,expires_at,created_at) VALUES('live-proof',?,'cleanup-session','set_password',?,?,?,?)", [user.id, "c".repeat(64), "d".repeat(64), new Date(now.getTime() + 60_000).toISOString(), now.toISOString()]);
  await run(db, "INSERT INTO google_reauth_flows(state_hash,nonce_hash,code_verifier_ciphertext,user_id,session_id,operation,created_at,expires_at) VALUES('expired-flow',?,'encrypted',?,'cleanup-session','set_password',?,?)", ["e".repeat(64), user.id, new Date(now.getTime() - 60_000).toISOString(), new Date(now.getTime() - 1).toISOString()]);
  await run(db, "INSERT INTO google_reauth_flows(state_hash,nonce_hash,code_verifier_ciphertext,user_id,session_id,operation,created_at,expires_at) VALUES('live-flow',?,'encrypted',?,'cleanup-session','set_password',?,?)", ["f".repeat(64), user.id, now.toISOString(), new Date(now.getTime() + 60_000).toISOString()]);
  assert.equal(await cleanupReauthTokens(db, { now, batchSize: 1, retentionMs: 0 }), 2);
  assert.equal(await get(db, "SELECT state_hash FROM google_reauth_flows WHERE state_hash='expired-flow'"), undefined);
  assert.ok(await get(db, "SELECT state_hash FROM google_reauth_flows WHERE state_hash='live-flow'"));
  assert.equal(await get(db, "SELECT id FROM google_reauth_proofs WHERE id='old-proof'"), undefined);
  assert.ok(await get(db, "SELECT id FROM google_reauth_proofs WHERE id='live-proof'"));
});

test("mfa_challenges table exists", async () => {
  const cols = await all(db, "PRAGMA table_info(mfa_challenges)");
  assert.ok(cols.length > 0);
  assert.ok(cols.some(c => c.name === "purpose"));
  assert.ok(cols.some(c => c.name === "context_hash"));
  assert.ok(cols.some(c => c.name === "binding_hash"));
});

test("email_outbox has processing lease columns", async () => {
  const cols = (await all(db, "PRAGMA table_info(email_outbox)")).map(c => c.name);
  assert.ok(cols.includes("processing_lease_until"));
  assert.ok(cols.includes("processing_worker"));
});
