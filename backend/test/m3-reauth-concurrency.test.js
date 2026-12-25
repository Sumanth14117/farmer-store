const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m3-reauth-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.MFA_ENCRYPTION_KEY = "56".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "78".repeat(32);
process.env.JWT_SECRET = "m3-reauth-race-test-secret-never-use-in-production";
process.env.DB_FILE = path.join(tempRoot, "m3-reauth.sqlite");
process.env.ENV_FILE = path.join(tempRoot, "absent.env");

const database = require("../db");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");
const MFA = require("../mfaService");
process.env.AUTH_RL_ACCOUNT_MAX = "100";
process.env.AUTH_RL_IP_MAX = "100";
process.env.AUTH_RL_IP_ACCOUNT_MAX = "100";

function cookieJar() {
  return {
    values: {},
    header() { return Object.entries(this.values).map(([name, value]) => `${name}=${value}`).join("; "); },
    capture(header) {
      for (const match of String(header || "").matchAll(/(?:^|,\s*)([^=;,\s]+)=([^;,]*)/g)) {
        if (match[1].startsWith("fs_")) this.values[match[1]] = match[2];
      }
    },
  };
}

test("Google reauthentication callback and password proof are single-use under concurrency", async (t) => {
  const db = database.createDatabase(path.join(tempRoot, "isolated.sqlite"));
  await db.ready;
  let authOptions;
  const googleClient = {
    async generateCodeVerifierAsync() { return { codeVerifier: "m3-code-verifier", codeChallenge: "m3-code-challenge" }; },
    generateAuthUrl(options) { authOptions = options; return "https://accounts.google.test/oauth"; },
    async getToken({ code }) { return { tokens: { id_token: `mock-id-token-${code}` } }; },
    async verifyIdToken({ idToken }) {
      return { getPayload: () => ({
        nonce: authOptions.nonce,
        email: "m3-google-only@example.test",
        email_verified: true,
        sub: "m3-google-subject",
        auth_time: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 600,
        tokenMarker: idToken,
      }) };
    },
  };
  const server = createApp({ database: db, secret: process.env.JWT_SECRET, googleClient, rateLimit: (_req, _res, next) => next() }).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await db.closeAsync().catch(() => {});
    await database.closeAsync().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
  async function request(url, { method = "GET", body, token, cookies, redirect } = {}) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = `Bearer ${token}`;
    if (cookies?.header()) {
      headers.Cookie = cookies.header();
      if (cookies.values.fs_csrf) headers["X-CSRF-Token"] = decodeURIComponent(cookies.values.fs_csrf);
    }
    const response = await fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect });
    cookies?.capture(response.headers.get("set-cookie"));
    let data = {};
    try { data = await response.json(); } catch {}
    return { response, data };
  }

  const cookies = cookieJar();
  const signup = await request("/auth/signup", { method: "POST", cookies, body: { name: "Google Only", email: "m3-google-only@example.test", password: "temporary-password-12345" } });
  assert.equal(signup.response.status, 201);
  const userId = signup.data.user.id;
  const listedSessions = await request("/auth/sessions", { token: signup.data.accessToken });
  assert.equal(listedSessions.response.status, 200);
  const currentSession = listedSessions.data.sessions.find((session) => session.isCurrent);
  assert.ok(currentSession);
  assert.equal((await request(`/auth/sessions/${encodeURIComponent(currentSession.id)}`, { method: "DELETE", token: signup.data.accessToken, cookies })).response.status, 409);
  await run(db, "UPDATE users SET password='legacy-google-only',password_hash=NULL,google_sub='m3-google-subject' WHERE id=?", [userId]);

  const start = await request("/auth/google/reauth/start", { method: "POST", cookies, token: signup.data.accessToken, body: {} });
  assert.equal(start.response.status, 200);
  assert.equal(authOptions.max_age, undefined);
  assert.deepEqual(JSON.parse(authOptions.claims), { id_token: { auth_time: { essential: true } } });
  const state = authOptions.state;
  const callbackUrl = `/auth/google/callback?state=${encodeURIComponent(state)}&code=concurrent`;
  const callbackResults = await Promise.all([
    request(callbackUrl, { cookies, redirect: "manual" }),
    request(callbackUrl, { cookies, redirect: "manual" }),
  ]);
  const proofLocations = callbackResults.map(result => result.response.headers.get("location") || "").filter(location => location.includes("#google-reauth="));
  assert.equal(proofLocations.length, 1, "only one callback may consume the server-side flow");
  const proof = decodeURIComponent(proofLocations[0].split("#google-reauth=")[1]);

  const passwordBody = { newPassword: "stronger-password-12345", googleReauthProof: proof };
  const passwordResults = await Promise.all([
    request("/auth/password", { method: "POST", cookies, token: signup.data.accessToken, body: passwordBody }),
    request("/auth/password", { method: "POST", cookies, token: signup.data.accessToken, body: passwordBody }),
  ]);
  assert.deepEqual(passwordResults.map(result => result.response.status).sort(), [200, 401]);
});

test("TOTP replay and recovery-code races create at most one session", async (t) => {
  fs.mkdirSync(tempRoot, { recursive: true });
  const db = database.createDatabase(path.join(tempRoot, "isolated-mfa.sqlite"));
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, rateLimit: (_req, _res, next) => next() });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await db.closeAsync().catch(() => {});
    await database.closeAsync().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
  async function call(url, body) {
    const response = await fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    let data = {}; try { data = await response.json(); } catch {}
    return { status: response.status, data };
  }
  const email = "m3-totp-race@example.test";
  const signup = await call("/auth/signup", { name: "MFA Race", email, password: "mfa-race-test-password-123456" });
  assert.equal(signup.status, 201);
  const userId = signup.data.user.id;
  const totpSecret = MFA.generateSecret();
  const recovery = "F9AC-72BD-1120-33EF";
  await run(db, "UPDATE users SET mfa_enabled=1,mfa_secret_ciphertext=?,mfa_recovery_codes_json=?,mfa_last_used_step=NULL WHERE id=?", [MFA.encryptSecret(totpSecret), JSON.stringify([MFA.hashRecoveryCode(recovery)]), userId]);
  const otherSignup = await call("/auth/signup", { name: "Other MFA", email: "m3-totp-other@example.test", password: "mfa-race-test-password-123456" });
  assert.equal(otherSignup.status, 201);
  const otherSecret = MFA.generateSecret();
  await run(db, "UPDATE users SET mfa_enabled=1,mfa_secret_ciphertext=?,mfa_recovery_codes_json='[]',mfa_last_used_step=NULL WHERE id=?", [MFA.encryptSecret(otherSecret), otherSignup.data.user.id]);
  async function challenge() {
    const response = await call("/auth/login", { email, password: "mfa-race-test-password-123456" });
    assert.equal(response.status, 200);
    assert.equal(response.data.mfaRequired, true);
    return response.data.challengeToken;
  }
  async function verify(challengeToken, body) { return call("/auth/mfa/verify-login", { challengeToken, ...body }); }

  const userChallenge = await challenge();
  const challengeClaims = require("jsonwebtoken").decode(userChallenge);
  const crossUserChallenge = require("jsonwebtoken").sign({ sub: String(otherSignup.data.user.id), type: "mfa_challenge", cid: challengeClaims.cid, csecret: challengeClaims.csecret }, process.env.JWT_SECRET, { expiresIn: "5m", issuer: "farmer-store", audience: "farmer-store-mfa" });
  assert.equal((await verify(crossUserChallenge, { code: MFA.totpCode(otherSecret) })).status, 401, "a challenge record cannot be consumed under another user id");

  const step = Math.floor(Date.now() / 30_000);
  const distinctChallenges = await Promise.all([challenge(), challenge()]);
  const currentCode = MFA.totpCode(totpSecret, step);
  const distinctRace = await Promise.all(distinctChallenges.map(challengeToken => verify(challengeToken, { code: currentCode })));
  assert.deepEqual(distinctRace.map(result => result.status).sort(), [200, 401]);

  const sameChallenge = await challenge();
  const futureStepCode = MFA.totpCode(totpSecret, Math.floor(Date.now() / 30_000) + 1);
  const sameRace = await Promise.all([verify(sameChallenge, { code: futureStepCode }), verify(sameChallenge, { code: futureStepCode })]);
  assert.deepEqual(sameRace.map(result => result.status).sort(), [200, 401]);
  assert.equal((await verify(distinctChallenges[0], { code: currentCode })).status, 401, "consumed challenge and older TOTP step cannot replay");

  const recoveryChallenges = await Promise.all([challenge(), challenge()]);
  const recoveryRace = await Promise.all(recoveryChallenges.map(challengeToken => verify(challengeToken, { recoveryCode: recovery })));
  assert.deepEqual(recoveryRace.map(result => result.status).sort(), [200, 401]);
  const codes = JSON.parse((await get(db, "SELECT mfa_recovery_codes_json FROM users WHERE id=?", [userId])).mfa_recovery_codes_json);
  assert.deepEqual(codes, []);
  const sessions = await get(db, "SELECT COUNT(*) AS count FROM sessions WHERE user_id=? AND revoked_at IS NULL", [userId]);
  assert.equal(sessions.count, 4, "signup plus one session per successful TOTP, challenge, and recovery-code race");

  const expired = await challenge();
  const claims = require("jsonwebtoken").decode(expired);
  await run(db, "UPDATE mfa_challenges SET expires_at=? WHERE id=?", [new Date(Date.now() - 1000).toISOString(), claims.cid]);
  assert.equal((await verify(expired, { code: MFA.totpCode(totpSecret, Math.floor(Date.now() / 30_000) + 1) })).status, 401);
});
