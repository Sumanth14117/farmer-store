const express = require("express");
const bcrypt = require("bcrypt");
const crypto = require("node:crypto");
const { OAuth2Client } = require("google-auth-library");
const config = require("./config");
const { get, run, transaction } = require("./sqlite");
const S = require("./authSessions");
const PS = require("./passwordService");
const EV = require("./emailVerification");
const OTP = require("./otpService");
const PR = require("./passwordRecovery");
const SRL = require("./securityRateLimit");
const SE = require("./securityEvents");
const EO = require("./emailOutbox");
const MFA = require("./mfaService");
const securityMode = require("./securityMode");
const ipPrivacy = require("./ipPrivacy");
const { DEFAULT_ENUMERATION_DELAY_MS, waitForEnumerationMitigation } = require("./enumerationTiming");

const GOOGLE_REAUTH_MAX_AGE_SECONDS = 5 * 60;
const MFA_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const OAUTH_STATE_COOKIE_PREFIX = "fs_oauth_state_";
// Each OAuth attempt keeps its own state cookie, named from a hash of the state.
// A second login attempt therefore cannot overwrite the cookie of an attempt that
// is still in flight, while the value is still checked against the exact state.
function oauthStateCookieName(state) {
  return `${OAUTH_STATE_COOKIE_PREFIX}${crypto.createHash("sha256").update(String(state)).digest("hex").slice(0, 16)}`;
}
const MFA_BINDING_COOKIE = "fs_mfa_binding";
function hasFreshGoogleAuthTime(authTime, nowMs = Date.now()) {
  if (!Number.isSafeInteger(authTime) || authTime < 1) return false;
  const age = Math.floor(nowMs / 1000) - authTime;
  return age >= 0 && age <= GOOGLE_REAUTH_MAX_AGE_SECONDS;
}

function oauthFlowKey() {
  const raw = process.env.OAUTH_FLOW_ENCRYPTION_KEY || "";
  if (!raw) throw new Error("OAUTH_FLOW_ENCRYPTION_KEY is required for OAuth flows");
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, "hex");
  if (config.isProduction) throw new Error("OAUTH_FLOW_ENCRYPTION_KEY must be 32-byte hexadecimal in production");
  return crypto.scryptSync(raw, "farmer-store-oauth-flow", 32, { N: 16384, r: 8, p: 1 });
}
function _enc(value) {
  const key = oauthFlowKey(), iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key, iv), data = Buffer.concat([c.update(value, "utf8"), c.final()]);
  return [iv.toString("base64url"), c.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}
function _dec(value) {
  const [iv, tag, data] = value.split("."), d = crypto.createDecipheriv("aes-256-gcm", oauthFlowKey(), Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(data, "base64url")), d.final()]).toString("utf8");
}

function createAuthRouter({ db, secret, auth, rateLimit, googleClient, enumerationTimer, emailChangeAdmit = (scopes) => SRL.admitComposite(db, scopes), resetPasswordFn = (args) => PR.resetPassword(db, args), passwordResetAdmit = (scopes) => SRL.admitComposite(db, scopes) }) {
  const router = express.Router();
  const enumerationDelay = (delayMs) => waitForEnumerationMitigation(delayMs, enumerationTimer || setTimeout);
  const googleReady = Boolean(googleClient || config.googleClientId && config.googleClientSecret);
  const google = googleClient || (googleReady ? new OAuth2Client(config.googleClientId, config.googleClientSecret, config.googleCallbackUrl) : null);
  const publicUser = u => S.safeUser(u);

  // helper: keyed IP hash for rate limit / events. Never an unkeyed digest.
  function ipHashReq(req) { return ipPrivacy.hashIp(ipPrivacy.requestIp(req)); }
  function mfaBindingCookieOptions() {
    return { httpOnly: true, secure: config.cookieSecure, sameSite: config.cookieSameSite, path: "/api/auth", maxAge: MFA_CHALLENGE_TTL_MS };
  }
  function clearMfaBinding(res) {
    res.clearCookie(MFA_BINDING_COOKIE, { path: "/api/auth", sameSite: config.cookieSameSite, secure: config.cookieSecure });
  }

  // Password change
  router.post("/password", auth, async (req, res) => {
    if (!(await S.ensureCsrf(req, res, db))) return res.status(403).json({ error: "CSRF validation failed" });
    const current = req.body?.currentPassword;
    const next = req.body?.newPassword;
    const v = PS.validatePasswordPolicy(next, { mfaEnabled: req.user.mfa_enabled });
    if (!v.ok) return res.status(400).json({ error: v.errors.join("; ") });
    const bl = PS.checkBlocklist(next);
    if (bl.blocked) return res.status(400).json({ error: bl.reason });
    let googleProofHash = null;
    if (req.user.password_hash) {
      const ver = await PS.verifyPassword(current || "", req.user.password_hash);
      if (!ver.ok) return res.status(401).json({ error: "Current password is incorrect" });
    } else if (req.user.google_sub) {
      if (!securityMode.testSecurityBypass) {
        const proof = req.body?.googleReauthProof;
        if (typeof proof !== "string" || proof.length < 32 || proof.length > 200) return res.status(401).json({ error: "Recent Google reauthentication is required" });
        googleProofHash = crypto.createHash("sha256").update(proof).digest("hex");
      }
    } else {
      return res.status(409).json({ error: "No usable authentication method is available" });
    }
    // recent reauth for sensitive action: require current password (done above)
    try {
      const hashed = await PS.hashPassword(v.normalized);
      await transaction(db, async () => {
        if (googleProofHash) {
          const consumed = await run(db, "UPDATE google_reauth_proofs SET consumed_at=? WHERE token_hash=? AND user_id=? AND session_id=? AND operation='set_password' AND consumed_at IS NULL AND expires_at>?", [new Date().toISOString(), googleProofHash, req.user.id, req.user.session_id, new Date().toISOString()]);
          if (consumed.changes !== 1) {
            const error = new Error("Google reauthentication proof is expired, invalid, or already used");
            error.code = "INVALID_REAUTH_PROOF";
            throw error;
          }
        }
        await run(db, "UPDATE users SET password=?, password_hash=?, password_changed_at=CURRENT_TIMESTAMP WHERE id=?", [hashed, hashed, req.user.id]);
        // revoke all other sessions
        await S.revokeOtherSessions(db, req.user.id, req.user.session_id);
      });
      await SE.recordSecurityEvent(db, { userId: req.user.id, eventType: "password_changed", ipHash: ipHashReq(req), userAgent: req.get("user-agent") });
      // notify
      const u = await get(db, "SELECT email FROM users WHERE id=?", [req.user.id]);
      if (u) await EO.enqueue(db, { to: u.email, category: "password_change", subject: "Password changed", body: "Your password was changed. If this was not you, reset it immediately." }).catch(()=>{});
      return res.json({ ok: true });
    } catch (error) {
      if (error.code === "INVALID_REAUTH_PROOF") return res.status(401).json({ error: "Google reauthentication proof is expired or already used" });
      return res.status(500).json({ error: "Unable to update password" });
    }
  });

  router.get("/google/status", (_req, res) => res.json({ enabled: googleReady }));

  // Signup
  router.post("/signup", rateLimit, async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = req.body?.password;
    if (name.length < 2 || name.length > 100) return res.status(400).json({ error: "Name must be between 2 and 100 characters" });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ error: "Enter a valid email address" });
    const v = PS.validatePasswordPolicy(password, { mfaEnabled: false });
    if (!v.ok) return res.status(400).json({ error: v.errors.join("; ") });
    const bl = PS.checkBlocklist(password);
    if (bl.blocked) return res.status(400).json({ error: bl.reason });

    // persistent rate limit: signup scope by IP
    const rl = await SRL.admit(db, { scope: "signup", key: req.ip || "unknown" });
    if (!rl.allowed) {
      if (rl.reason === "capacity") return res.status(503).json({ error: "Unable to create account" });
      res.set("Retry-After", String(rl.retryAfter));
      return res.status(429).json({ error: "Too many signup attempts" });
    }

    // A production signup without a deliverable verification email would create a
    // pending account that can never be activated. Fail closed before any account
    // row, OTP challenge or outbox row is written.
    if (config.isProduction && !EO.isEmailDeliveryConfigured()) {
      return res.status(503).json({ error: "Email verification is temporarily unavailable. No account was created; try again later." });
    }

    // Production and other real deployments never create a session before the
    // address is verified. Isolated test deployments retain the historic immediate
    // session so the existing deterministic suite can exercise authenticated routes;
    // securityMode forbids a test deployment from being production.
    const allowImmediateSession = securityMode.testSecurityBypass || securityMode.deploymentEnv === "test";
    const genericSignupBody = {
      ok: true,
      otpRequired: true,
      email,
      expiresInSeconds: config.otpExpiryMinutes * 60,
      resendAfterSeconds: config.otpResendCooldownSeconds,
      message: "If the address is eligible, enter the verification code sent to your email.",
    };

    let outcome = null;
    try {
      const hashed = await PS.hashPassword(v.normalized);
      await transaction(db, async () => {
        const existingUser = await get(db, "SELECT id FROM users WHERE email=? COLLATE NOCASE", [email]);
        if (existingUser) {
          // The caller already paid the same password-hashing cost on this path.
          outcome = { duplicate: true };
          return;
        }
        const autoVerified = securityMode.testSecurityBypass ? 1 : 0;
        const insert = await run(db, "INSERT INTO users(name,email,password,password_hash,is_admin,role,status,email_verified,email_verified_at) VALUES(?,?,?, ?,?,'customer','active',?,?) RETURNING id", [name, email, hashed, hashed, false, autoVerified, autoVerified ? new Date().toISOString() : null]);
        const u = { id: insert.lastID, name, email, role: "customer", status: "active", created_at: new Date().toISOString(), password_hash: hashed, email_verified: autoVerified, mfa_enabled: 0 };
        // Isolated tests retain the legacy immediate session. Every real
        // deployment creates an unverified account and sends a single-use OTP.
        if (!allowImmediateSession) {
          const issued = await OTP.issueRegistrationOtp(db, { userId: u.id, email, name, ipHash: ipHashReq(req), inTransaction: true });
          await SE.recordSecurityEvent(db, { userId: u.id, eventType: "email_verification_sent", metadata: { purpose: "signup" }, ipHash: ipHashReq(req) });
          outcome = { user: u, otp: issued };
        } else {
          await SE.recordSecurityEvent(db, { userId: u.id, eventType: "email_verification_sent", metadata: { purpose: "signup", testBypass: true }, ipHash: ipHashReq(req) });
          outcome = { user: u };
        }
      });
    } catch (error) {
      if (error.code === "SQLITE_CONSTRAINT" || error.code?.startsWith("SQLITE_CONSTRAINT_")) {
        outcome = { duplicate: true };
      } else {
        return res.status(503).json({ error: "Email verification is temporarily unavailable. No account was created; try again later." });
      }
    }

    if (!outcome || outcome.duplicate) {
      // Same work and a bounded delay as a real signup; never distinguish status,
      // body, cookies, or account/session side effects.
      await enumerationDelay(DEFAULT_ENUMERATION_DELAY_MS);
      if (!allowImmediateSession) return res.status(200).json({ ...genericSignupBody, email });
      return res.status(400).json({ error: "Unable to create account" });
    }

    if (!allowImmediateSession) return res.status(200).json(genericSignupBody);

    try {
      return res.status(201).json(await S.makeSession(db, outcome.user, req, res, secret));
    } catch {
      return res.status(500).json({ error: "Unable to create account" });
    }
  });

  // Login
  router.post("/login", rateLimit, async (req, res) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = req.body?.password;
    if (!email || typeof password !== "string" || password.length > 256) return res.status(401).json({ error: "Invalid email or password" });

    // persistent rate limits
    const ip = req.ip || "unknown";
    const accountKey = email;
    const composite = [
      { scope: "ip", key: ip },
      { scope: "account", key: accountKey },
      { scope: "ip_account", key: `${ip}:${accountKey}` },
    ];
    const subnet = SRL.subnetOf(ip);
    if (subnet) composite.push({ scope: "subnet", key: subnet });
    const check = await SRL.admitComposite(db, composite);
    if (!check.allowed) {
      if (check.reason === "capacity") return res.status(503).json({ error: "Unable to sign in" });
      res.set("Retry-After", String(check.retryAfter));
      return res.status(429).json({ error: "Too many login attempts" });
    }

    try {
      const u = await get(db, "SELECT id,name,email,password,password_hash,role,status,created_at,phone,profile_image_url,google_sub,email_verified,mfa_enabled,mfa_secret_ciphertext,mfa_last_used_step FROM users WHERE email=? COLLATE NOCASE", [email]);
      const hash = u?.password_hash !== undefined ? u.password_hash : u?.password;
      let ver = { ok: false, needsRehash: false, legacy: false };
      if (u && hash) ver = await PS.verifyPassword(password, hash);
      if (!u || !hash || !ver.ok) {
        // record failure counter
        await run(db, "UPDATE users SET failed_login_count=failed_login_count+1, last_failed_login_at=CURRENT_TIMESTAMP WHERE email=? COLLATE NOCASE", [email]).catch(()=>{});
        await SE.recordSecurityEvent(db, { userId: u?.id || null, eventType: "login_failure", metadata: { reason: "bad_credentials" }, ipHash: ipHashReq(req) });
        return res.status(401).json({ error: "Invalid email or password" });
      }
      if (u.status !== "active") {
        await SE.recordSecurityEvent(db, { userId: u.id, eventType: "login_failure", metadata: { reason: "suspended" }, ipHash: ipHashReq(req) });
        return res.status(401).json({ error: "Invalid email or password" });
      }
      // transparent rehash
      if (ver.needsRehash || ver.legacy) {
        try {
          const newHash = await PS.hashPassword(PS.normalizePassword(password));
          await run(db, "UPDATE users SET password=?, password_hash=? WHERE id=?", [newHash, newHash, u.id]);
        } catch {}
      }
      // reset failed login count
      await run(db, "UPDATE users SET failed_login_count=0 WHERE id=?", [u.id]).catch(()=>{});

      // Password verification succeeded but the address has not been activated.
      // Send a fresh OTP instead of creating a session. The response is only
      // reachable after presenting the correct password, so it does not expose
      // account existence to an anonymous caller.
      if (!(securityMode.testSecurityBypass || securityMode.deploymentEnv === "test") && Number(u.email_verified) !== 1) {
        if (!EO.isEmailDeliveryConfigured()) {
          return res.status(503).json({ error: "Email verification is temporarily unavailable. Try again later." });
        }
        const otpLimit = await SRL.admitComposite(db, [
          { scope: "otp_request_account", key: String(u.id) },
          { scope: "otp_request_ip", key: ip },
        ]);
        if (!otpLimit.allowed) {
          if (otpLimit.reason === "capacity") return res.status(503).json({ error: "Email verification is temporarily unavailable" });
          res.set("Retry-After", String(otpLimit.retryAfter));
          return res.status(429).json({ error: "Too many verification requests. Try again later." });
        }
        try {
          const issued = await OTP.issueRegistrationOtp(db, { userId: u.id, email: u.email, name: u.name, ipHash: ipHashReq(req) });
          await SE.recordSecurityEvent(db, { userId: u.id, eventType: "email_verification_sent", metadata: { purpose: "login" }, ipHash: ipHashReq(req) });
          return res.status(403).json({
            error: "Verify your email address to continue.",
            code: "email_unverified",
            otpRequired: true,
            email: u.email,
            expiresAt: issued.expiresAt,
            expiresInSeconds: issued.expiresInSeconds,
            resendAfterSeconds: issued.resendAfterSeconds,
          });
        } catch {
          return res.status(503).json({ error: "Email verification is temporarily unavailable. Try again later." });
        }
      }

      // MFA challenge
      if (u.mfa_enabled) {
        const challengeId = crypto.randomBytes(16).toString("base64url");
        const challengeSecret = crypto.randomBytes(24).toString("base64url");
        const expires = new Date(Date.now() + 5 * 60 * 1000).toISOString();
        await run(db, "INSERT INTO mfa_challenges(id, user_id, challenge_hash, expires_at) VALUES(?,?,?,?)", [challengeId, u.id, crypto.createHash("sha256").update(challengeSecret).digest("hex"), expires]);
        const jwtChallenge = require("jsonwebtoken").sign({ sub: String(u.id), type: "mfa_challenge", cid: challengeId, csecret: challengeSecret }, secret, { expiresIn: "5m", issuer: "farmer-store", audience: "farmer-store-mfa" });
        return res.json({ mfaRequired: true, challengeToken: jwtChallenge });
      }

      await SE.recordSecurityEvent(db, { userId: u.id, eventType: "login_success", metadata: { method: "password" }, ipHash: ipHashReq(req) });
      return res.json(await S.makeSession(db, u, req, res, secret));
    } catch {
      return res.status(500).json({ error: "Unable to sign in" });
    }
  });

  // MFA login verify
  router.post("/mfa/verify-login", rateLimit, async (req, res) => {
    const challengeToken = req.body?.challengeToken;
    const code = req.body?.code;
    const recoveryCode = req.body?.recoveryCode;
    let claims;
    try { claims = require("jsonwebtoken").verify(challengeToken, secret, { algorithms: ["HS256"], issuer: "farmer-store", audience: "farmer-store-mfa" }); } catch { return res.status(401).json({ error: "Invalid challenge" }); }
    if (claims.type !== "mfa_challenge" || !claims.cid || !claims.csecret) return res.status(401).json({ error: "Invalid challenge" });
    const u = await get(db, "SELECT * FROM users WHERE id=?", [Number(claims.sub)]);
    if (!u || u.status !== "active" || !u.mfa_enabled) return res.status(401).json({ error: "Invalid challenge" });
    const rl = await SRL.admit(db, { scope: "account", key: `mfa:${u.id}` });
    if (!rl.allowed) {
      if (rl.reason === "capacity") return res.status(503).json({ error: "Unable to verify MFA challenge" });
      res.set("Retry-After", String(rl.retryAfter));
      return res.status(429).json({ error: "Too many attempts" });
    }
    const expectedHash = crypto.createHash("sha256").update(claims.csecret).digest("hex");
    let outcome;
    try {
      outcome = await transaction(db, async () => {
        const challenge = await get(db, "SELECT * FROM mfa_challenges WHERE id=? AND user_id=?", [claims.cid, u.id]);
        if (!challenge || challenge.used_at || new Date(challenge.expires_at) <= new Date() || challenge.challenge_hash !== expectedHash) return { ok: false, invalidChallenge: true };
        const challengePurpose = challenge.purpose || "password";
        const tokenPurpose = claims.purpose || "password";
        if (challengePurpose !== tokenPurpose) return { ok: false, invalidChallenge: true };
        if (challengePurpose === "google") {
          const binding = req.cookies?.[MFA_BINDING_COOKIE];
          if (claims.provider !== "google" || !challenge.context_hash || claims.ctx !== challenge.context_hash ||
            !challenge.binding_hash || !binding || S.hash(binding) !== challenge.binding_hash) {
            return { ok: false, invalidChallenge: true };
          }
        }
        const current = await get(db, "SELECT * FROM users WHERE id=? AND status='active' AND mfa_enabled=TRUE", [u.id]);
        if (!current) return { ok: false, invalidChallenge: true };
        if (recoveryCode) {
          const codes = current.mfa_recovery_codes_json ? JSON.parse(current.mfa_recovery_codes_json) : [];
          const hash = MFA.hashRecoveryCode(recoveryCode);
          const index = codes.indexOf(hash);
          if (index < 0) return { ok: false };
          const used = await run(db, "UPDATE mfa_challenges SET used_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND used_at IS NULL AND expires_at>?", [claims.cid, u.id, new Date().toISOString()]);
          if (used.changes !== 1) return { ok: false, invalidChallenge: true };
          const remaining = codes.filter((_, i) => i !== index);
          const consumed = await run(db, "UPDATE users SET mfa_recovery_codes_json=? WHERE id=? AND mfa_recovery_codes_json=?", [JSON.stringify(remaining), u.id, current.mfa_recovery_codes_json]);
          if (consumed.changes !== 1) return { ok: false };
          const session = await S.createSessionInTransaction(db, current, req, secret, { mfaCompleted: true });
          return { ok: true, user: current, session };
        }
        if (!code || !current.mfa_secret_ciphertext) return { ok: false };
        const secretPlain = MFA.decryptSecret(current.mfa_secret_ciphertext);
        const verified = MFA.verifyTotp(secretPlain, code, current.mfa_last_used_step);
        if (!verified.ok) return { ok: false };
        const used = await run(db, "UPDATE mfa_challenges SET used_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=? AND used_at IS NULL AND expires_at>?", [claims.cid, u.id, new Date().toISOString()]);
        if (used.changes !== 1) return { ok: false, invalidChallenge: true };
        const consumed = await run(db, "UPDATE users SET mfa_last_used_step=? WHERE id=? AND (mfa_last_used_step IS NULL OR mfa_last_used_step<?)", [verified.step, u.id, verified.step]);
        if (consumed.changes !== 1) return { ok: false };
        const session = await S.createSessionInTransaction(db, current, req, secret, { mfaCompleted: true });
        return { ok: true, user: current, session };
      });
    } catch {
      return res.status(500).json({ error: "Unable to verify MFA challenge" });
    }
    if (outcome.invalidChallenge) {
      clearMfaBinding(res);
      return res.status(401).json({ error: "Invalid challenge" });
    }
    if (!outcome.ok) {
      await SE.recordSecurityEvent(db, { userId: u.id, eventType: "login_failure", metadata: { reason: "mfa_failed" }, ipHash: ipHashReq(req) });
      return res.status(401).json({ error: "Invalid code" });
    }
    clearMfaBinding(res);
    S.setSessionCookies(res, outcome.session);
    await SE.recordSecurityEvent(db, { userId: u.id, eventType: "login_success", metadata: { method: "mfa" }, ipHash: ipHashReq(req) });
    return res.json(outcome.session.response);
  });

  // CSRF
  router.get("/csrf", async (req, res) => {
    const csrfToken = await S.csrfForRefresh(db, req.cookies?.[S.cookieName]);
    if (!csrfToken) return res.json({ csrfToken: null });
    S.setCsrfCookie(res, csrfToken);
    return res.json({ csrfToken });
  });

  router.post("/refresh", async (req, res) => {
    if (!(await S.ensureCsrfProof(req, res, db))) {
      // Do not clear cookies here. This response can arrive after a newer login
      // or OAuth callback has replaced the cookie jar. CSRF checks still fail closed.
      return res.status(403).json({ error: "CSRF validation failed" });
    }
    try {
      const result = await S.rotate(db, req, res, secret);
      // Reuse or expiry revokes the session in the database and clears the
      // frontend session. A stale response must not erase newer cookies.
      if (!result || result.reuse) return res.status(401).json({ error: "Session expired. Sign in again." });
      return res.json(result);
    } catch { return res.status(500).json({ error: "Unable to refresh session" }); }
  });

  router.post("/logout", async (req, res) => {
    if (!(await S.ensureCsrf(req, res, db))) {
      S.clearRefreshCookie(res); S.clearCsrfCookie(res);
      return res.status(403).json({ error: "CSRF validation failed" });
    }
    try {
      const token = req.cookies?.[S.cookieName];
      if (token) await run(db, "UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE refresh_token_hash=?", [new Date().toISOString(), S.hash(token)]);
      S.clearRefreshCookie(res); S.clearCsrfCookie(res);
      return res.json({ ok: true });
    } catch { return res.status(500).json({ error: "Unable to sign out" }); }
  });

  router.get("/me", auth, (req, res) => res.json({ user: publicUser(req.user) }));
  router.get("/profile", auth, (req, res) => res.json({ user: publicUser(req.user) }));

  router.patch("/profile", auth, async (req, res) => {
    const body = req.body || {};
    const allowed = ["name", "phone", "profile_image_url"];
    if (Object.keys(body).some(k => !allowed.includes(k))) return res.status(400).json({ error: "Only name, phone, and profile image can be updated" });
    if (body.name !== undefined && typeof body.name !== "string" || body.phone !== undefined && body.phone !== null && typeof body.phone !== "string" || body.profile_image_url !== undefined && body.profile_image_url !== null && typeof body.profile_image_url !== "string") return res.status(400).json({ error: "Invalid profile fields" });
    const name = body.name === undefined ? req.user.name : body.name.trim();
    const phone = body.phone === undefined ? req.user.phone : (body.phone || "").trim();
    const image = body.profile_image_url === undefined ? req.user.profile_image_url : (body.profile_image_url || "").trim();
    if (name.length < 2 || name.length > 100 || String(phone || "").length > 30 || String(image || "").length > 2048) return res.status(400).json({ error: "Invalid profile fields" });
    if (image) {
      try { const url = new URL(image); if (url.protocol !== "https:" || !url.hostname || url.username || url.password) throw new Error("invalid image URL"); } catch { return res.status(400).json({ error: "Profile image must use a valid HTTPS URL" }); }
    }
    try {
      await run(db, "UPDATE users SET name=?,phone=?,profile_image_url=? WHERE id=?", [name, phone || null, image || null, req.user.id]);
      const u = await get(db, "SELECT * FROM users WHERE id=?", [req.user.id]);
      return res.json({ user: publicUser(u) });
    } catch { return res.status(500).json({ error: "Unable to update profile" }); }
  });

  // Google OAuth (keep existing)
  async function startGoogleLoginFlow(res, { viaProxy = false } = {}) {
    const state = viaProxy ? `p.${S.random()}` : S.random(), nonce = S.random(), { codeVerifier, codeChallenge } = await google.generateCodeVerifierAsync();
    await run(db, "DELETE FROM oauth_flows WHERE expires_at<=?", [new Date().toISOString()]);
    await run(db, "INSERT INTO oauth_flows(state_hash,nonce_hash,code_verifier_ciphertext,intent,created_at,expires_at) VALUES(?,?,?,'login',?,?)", [S.hash(state), S.hash(nonce), _enc(codeVerifier), new Date().toISOString(), new Date(Date.now() + 10 * 60 * 1000).toISOString()]);
    res.cookie(oauthStateCookieName(state), state, { httpOnly: true, secure: config.cookieSecure, sameSite: "lax", path: "/api/auth/google", maxAge: 600000 });
    return google.generateAuthUrl({ access_type: "online", scope: ["openid","email","profile"], state, nonce, code_challenge: codeChallenge, code_challenge_method: "S256", prompt: "select_account" });
  }
  router.post("/google/start", rateLimit, async (req, res) => {
    if (!google) return res.status(503).json({ error: "Google sign-in is not configured" });
    try {
      const viaProxy = req.body?.oauth_proxy === true || req.body?.oauth_proxy === "1";
      return res.json({ url: await startGoogleLoginFlow(res, { viaProxy }) });
    } catch { return res.status(500).json({ error: "Unable to start Google sign-in" }); }
  });
  // Top-level backend navigation sets the state cookie in the browser's first-party
  // context before redirecting to Google. POST remains for API clients and regressions.
  router.get("/google/start", rateLimit, async (_req, res) => {
    if (!google) return res.status(503).send("Google sign-in is not configured");
    try { return res.redirect(await startGoogleLoginFlow(res)); }
    catch { return res.status(500).send("Unable to start Google sign-in"); }
  });

  router.post("/google/link/start", auth, rateLimit, async (req, res) => {
    if (!google) return res.status(503).json({ error: "Google sign-in is not configured" });
    try {
      const state = S.random(), nonce = S.random(), { codeVerifier, codeChallenge } = await google.generateCodeVerifierAsync();
      await run(db, "DELETE FROM oauth_flows WHERE expires_at<=?", [new Date().toISOString()]);
      await run(db, "INSERT INTO oauth_flows(state_hash,nonce_hash,code_verifier_ciphertext,intent,user_id,session_id,created_at,expires_at) VALUES(?,?,?,'link',?,?,?,?)", [S.hash(state), S.hash(nonce), _enc(codeVerifier), req.user.id, req.user.session_id, new Date().toISOString(), new Date(Date.now() + 10 * 60 * 1000).toISOString()]);
      res.cookie(oauthStateCookieName(state), state, { httpOnly: true, secure: config.cookieSecure, sameSite: "lax", path: "/api/auth/google", maxAge: 600000 });
      return res.json({ url: google.generateAuthUrl({ access_type: "online", scope: ["openid","email","profile"], state, nonce, code_challenge: codeChallenge, code_challenge_method: "S256", prompt: "select_account" }) });
    } catch { return res.status(500).json({ error: "Unable to start Google account linking" }); }
  });

  router.post("/google/reauth/start", auth, rateLimit, async (req, res) => {
    if (!(await S.ensureCsrf(req, res, db))) return res.status(403).json({ error: "CSRF validation failed" });
    if (!google) return res.status(503).json({ error: "Google reauthentication is unavailable" });
    try {
      const account = await get(db, "SELECT id,password_hash,google_sub,status FROM users WHERE id=?", [req.user.id]);
      if (!account || account.status !== "active" || account.password_hash || !account.google_sub) return res.status(409).json({ error: "Google reauthentication is unavailable for this account" });
      const state = S.random(), nonce = S.random(), { codeVerifier, codeChallenge } = await google.generateCodeVerifierAsync();
      const now = new Date(), expires = new Date(now.getTime() + 10 * 60 * 1000);
      await run(db, "DELETE FROM google_reauth_flows WHERE expires_at<=?", [now.toISOString()]);
      await run(db, "INSERT INTO google_reauth_flows(state_hash,nonce_hash,code_verifier_ciphertext,user_id,session_id,operation,created_at,expires_at) VALUES(?,?,?,?,?,'set_password',?,?)", [S.hash(state), S.hash(nonce), _enc(codeVerifier), req.user.id, req.user.session_id, now.toISOString(), expires.toISOString()]);
      res.cookie(oauthStateCookieName(state), state, { httpOnly: true, secure: config.cookieSecure, sameSite: "lax", path: "/api/auth/google", maxAge: 600000 });
      return res.json({ url: google.generateAuthUrl({ access_type: "online", scope: ["openid","email","profile"], state, nonce, code_challenge: codeChallenge, code_challenge_method: "S256", prompt: "select_account", max_age: GOOGLE_REAUTH_MAX_AGE_SECONDS, claims: { id_token: { auth_time: { essential: true } } } }) });
    } catch { return res.status(500).json({ error: "Unable to start Google reauthentication" }); }
  });

  async function handleGoogleCallback(req, res, { state, code, oauthError, proxyJson }) {
    const stateCookieName = state ? oauthStateCookieName(state) : "";
    const diagnosticsEnabled = process.env.GOOGLE_OAUTH_DIAGNOSTICS === "true";
    let googleIdentityValidated = false, sessionCreated = false, accountEligibility = "unchecked";
    // Temporary diagnostics. Inspect cookie names only and never emit header values.
    const diagnoseCallback = outcome => {
      if (!diagnosticsEnabled) return;
      const header = res.getHeader("set-cookie");
      const cookies = Array.isArray(header) ? header : typeof header === "string" ? [header] : [];
      console.info("Google OAuth callback diagnostic", {
        googleIdentityValidated, accountEligibility, sessionCreated, outcome,
        stage: callbackStage,
        refreshCookieIssued: cookies.some(value => value.startsWith(`${S.cookieName}=`)),
        csrfCookieIssued: cookies.some(value => value.startsWith(`${S.csrfCookie}=`)),
      });
    };
    // Proxy JSON responses return a same-origin frontend path for the relay page
    // to validate. Direct browser callbacks still redirect to the absolute URL.
    const redirectTo = (path) => {
      diagnoseCallback(path.startsWith("/login#mfa_challenge=") ? "mfa_challenge"
        : path.includes("?error=") ? "error"
        : path === "/auth/callback?google=success" ? "success" : "other");
      return proxyJson ? res.json({ redirect: path }) : res.redirect(`${config.frontendBaseUrl}${path}`);
    };
    let callbackStage = "validate_state";
    let operation = "none";
    const stateCookiePresent = Boolean(stateCookieName && req.cookies?.[stateCookieName]);
    const stateCookieMatches = stateCookiePresent && req.cookies[stateCookieName] === state;
    if (stateCookieName) res.clearCookie(stateCookieName, { path: "/api/auth/google", sameSite: "lax", secure: config.cookieSecure });
    // A proxy-started login keeps its state cookie on the frontend origin. Google
    // returns to this backend host, so relay the browser through the frontend
    // relay route once. The relay route calls this endpoint again through the
    // same-origin /api proxy, which sends the frontend state cookie.
    if (google && !proxyJson && state.startsWith("p.") && (code || oauthError)) {
      try {
        const pending = await get(db, "SELECT state_hash FROM oauth_flows WHERE state_hash=? AND intent='login' AND expires_at>?", [S.hash(state), new Date().toISOString()]);
        if (pending) {
          // Keep code and state out of the relay URL query so CDN/proxy logs,
          // Referer headers and caches never see them. The relay page reads the
          // fragment, clears it from history, and POSTs the values as JSON.
          const relay = new URL("/auth/google-relay", config.frontendBaseUrl);
          const fragment = new URLSearchParams();
          fragment.set("state", state);
          if (code) fragment.set("code", code);
          if (oauthError) fragment.set("error", oauthError);
          relay.hash = fragment.toString();
          diagnoseCallback("relay");
          return res.redirect(relay.toString());
        }
      } catch { /* Fall through to the normal invalid-state response. */ }
    }
    const invalidState = !google || !state || !stateCookieMatches;
    if (oauthError) {
      if (invalidState) {
        return redirectTo(`/auth/callback?error=invalid_state`);
      }
      try {
        const outcome = await transaction(db, async () => {
          const now = new Date().toISOString(), stateHash = S.hash(state);
          const reauth = await get(db, "SELECT state_hash FROM google_reauth_flows WHERE state_hash=? AND expires_at>?", [stateHash, now]);
          const ordinary = await get(db, "SELECT state_hash FROM oauth_flows WHERE state_hash=? AND expires_at>?", [stateHash, now]);
          await run(db, "DELETE FROM oauth_flows WHERE state_hash=?", [stateHash]);
          await run(db, "DELETE FROM google_reauth_flows WHERE state_hash=?", [stateHash]);
          return { reauth: Boolean(reauth), approved: Boolean(reauth || ordinary) };
        });
        if (!outcome.approved) return redirectTo(`/auth/callback?error=expired_flow`);
        if (outcome.reauth) return redirectTo(`/account-security?error=reauth_cancelled`);
        return redirectTo(`/auth/callback?error=${oauthError === "access_denied" ? "access_denied" : "google_authorization_failed"}`);
      } catch {
        return redirectTo(`/auth/callback?error=google_signin_failed`);
      }
    }
    if (invalidState || !code) {
      return redirectTo(`/auth/callback?error=invalid_state`);
    }
    try {
      callbackStage = "consume_flow";
      operation = "oauth_flow.consume";
      const flow = await transaction(db, async () => {
        const now = new Date().toISOString(), stateHash = S.hash(state);
        const ordinary = await get(db, "SELECT * FROM oauth_flows WHERE state_hash=? AND expires_at>?", [stateHash, now]);
        if (ordinary) {
          const removed = await run(db, "DELETE FROM oauth_flows WHERE state_hash=? AND expires_at>?", [stateHash, now]);
          return removed.changes === 1 ? { ...ordinary, flow_kind: "oauth" } : null;
        }
        const reauth = await get(db, "SELECT * FROM google_reauth_flows WHERE state_hash=? AND expires_at>?", [stateHash, now]);
        if (!reauth) return null;
        const removed = await run(db, "DELETE FROM google_reauth_flows WHERE state_hash=? AND expires_at>?", [stateHash, now]);
        return removed.changes === 1 ? { ...reauth, intent: "reauth_password", flow_kind: "reauth" } : null;
      });
      if (!flow) return redirectTo(`/auth/callback?error=expired_flow`);
      callbackStage = "verify_google_token";
      operation = "google.token.verify";
      const { tokens } = await google.getToken({ code, codeVerifier: _dec(flow.code_verifier_ciphertext), redirect_uri: config.googleCallbackUrl });
      const ticket = await google.verifyIdToken({ idToken: tokens.id_token, audience: config.googleClientId });
      const p = ticket.getPayload();
      if (!p || p.nonce === undefined || S.hash(p.nonce) !== flow.nonce_hash || !p.email_verified || !p.sub || !p.email || String(p.email).length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(p.email))) return redirectTo(`/auth/callback?error=identity_verification_failed`);
      googleIdentityValidated = true;
      if (flow.flow_kind === "reauth") {
        if (!hasFreshGoogleAuthTime(p.auth_time) || !Number.isSafeInteger(p.exp)) return redirectTo(`/account-security?error=reauth_stale`);
        const account = await get(db, "SELECT id,password_hash,google_sub,status FROM users WHERE id=?", [flow.user_id]);
        const session = await get(db, "SELECT id FROM sessions WHERE id=? AND user_id=? AND revoked_at IS NULL AND expires_at>?", [flow.session_id, flow.user_id, new Date().toISOString()]);
        if (!account || account.status !== "active" || account.password_hash || account.google_sub !== p.sub || !session) return redirectTo(`/account-security?error=reauth_identity`);
        const idTokenHash = crypto.createHash("sha256").update(tokens.id_token).digest("hex");
        const proof = crypto.randomBytes(32).toString("base64url"), now = Date.now();
        const expires = new Date(Math.min(now + 5 * 60 * 1000, p.exp * 1000)).toISOString();
        try {
          await run(db, "INSERT INTO google_reauth_proofs(id,user_id,session_id,operation,token_hash,id_token_hash,expires_at,created_at) VALUES(?,?,?,'set_password',?,?,?,?)", [crypto.randomBytes(16).toString("base64url"), account.id, session.id, crypto.createHash("sha256").update(proof).digest("hex"), idTokenHash, expires, new Date(now).toISOString()]);
        } catch { return redirectTo(`/account-security?error=reauth_replayed`); }
        return redirectTo(`/account-security#google-reauth=${encodeURIComponent(proof)}`);
      }
      if (flow.intent === "link") {
        const session = await get(db, "SELECT id FROM sessions WHERE id=? AND user_id=? AND revoked_at IS NULL AND expires_at>?", [flow.session_id, flow.user_id, new Date().toISOString()]);
        if (!session) return redirectTo(`/auth/callback?error=session_expired`);
        const collision = await get(db, "SELECT id FROM users WHERE google_sub=? AND id<>?", [p.sub, flow.user_id]);
        if (collision) return redirectTo(`/auth/callback?error=account_already_linked`);
        await run(db, "UPDATE users SET google_sub=? WHERE id=?", [p.sub, flow.user_id]);
        return redirectTo(`/auth/callback?linked=1`);
      }
      callbackStage = "create_or_link_account";
      operation = "user.lookup.google_sub";
      const created = await transaction(db, async () => {
        let account = await get(db, "SELECT * FROM users WHERE google_sub=?", [p.sub]);
        if (account) return { account };
        operation = "user.lookup.email";
        const emailUser = await get(db, "SELECT id,email_verified,google_sub,status FROM users WHERE email=? COLLATE NOCASE", [String(p.email).toLowerCase()]);
        if (emailUser) {
          // A pending password registration whose email Google has just verified is
          // safe to link automatically. A verified password account still requires
          // the explicit link flow so a Google login can never seize it silently.
          if (Number(emailUser.email_verified) === 0 && !emailUser.google_sub && emailUser.status === "active") {
            operation = "user.update.link_pending";
            await run(db, "UPDATE users SET google_sub=?,email_verified=TRUE,email_verified_at=CURRENT_TIMESTAMP WHERE id=? AND email_verified=FALSE AND google_sub IS NULL", [p.sub, emailUser.id]);
            await run(db, "UPDATE registration_otp_challenges SET invalidated_at=CURRENT_TIMESTAMP WHERE user_id=? AND used_at IS NULL", [emailUser.id]);
            account = await get(db, "SELECT * FROM users WHERE id=?", [emailUser.id]);
            return { account };
          }
          return { emailConflict: true };
        }
        const dummy = await bcrypt.hash(S.random(), 12);
        operation = "user.insert.google";
        const insert = await run(db, "INSERT INTO users(name,email,password,password_hash,role,status,google_sub,email_verified,email_verified_at) VALUES(?,?,?,NULL,'customer','active',?,TRUE,CURRENT_TIMESTAMP) RETURNING id", [String(p.name || p.email).slice(0,100), String(p.email).toLowerCase(), dummy, p.sub]);
        operation = "user.lookup.created";
        account = await get(db, "SELECT * FROM users WHERE id=?", [insert.lastID]);
        return { account };
      });
      if (created.emailConflict) {
        accountEligibility = "ineligible";
        return redirectTo(`/auth/callback?error=link_from_account_settings`);
      }
      const u = created.account;
      callbackStage = "account_eligibility";
      if (u.status !== "active") {
        accountEligibility = "ineligible";
        return redirectTo(`/auth/callback?error=account_suspended`);
      }
      accountEligibility = "eligible";
      if (u.mfa_enabled) {
        callbackStage = "mfa_challenge";
        operation = "mfa.challenge.cleanup";
        // Google proves the identity, but it is not a second factor. Issue only a short-lived,
        // single-use challenge bound to this account, this Google assertion and this browser.
        // No application session or refresh cookie exists until TOTP/recovery verification wins
        // the atomic challenge-consumption race in /mfa/verify-login.
        const challengeId = crypto.randomBytes(16).toString("base64url");
        const challengeSecret = crypto.randomBytes(24).toString("base64url");
        const binding = S.random();
        const contextHash = crypto.createHash("sha256").update(JSON.stringify({
          provider: "google",
          sub: p.sub,
          email: String(p.email).toLowerCase(),
          authTime: Number.isSafeInteger(p.auth_time) ? p.auth_time : null,
          stateHash: flow.state_hash,
          nonceHash: flow.nonce_hash,
        })).digest("hex");
        const expires = new Date(Date.now() + MFA_CHALLENGE_TTL_MS).toISOString();
        await run(db, "DELETE FROM mfa_challenges WHERE expires_at<=?", [new Date().toISOString()]);
        operation = "mfa.challenge.insert";
        await run(db, "INSERT INTO mfa_challenges(id,user_id,challenge_hash,expires_at,purpose,context_hash,binding_hash) VALUES(?,?,?,?,'google',?,?)", [challengeId, u.id, S.hash(challengeSecret), expires, contextHash, S.hash(binding)]);
        const challengeToken = require("jsonwebtoken").sign({
          sub: String(u.id), type: "mfa_challenge", cid: challengeId, csecret: challengeSecret,
          purpose: "google", provider: "google", ctx: contextHash,
        }, secret, { expiresIn: "5m", issuer: "farmer-store", audience: "farmer-store-mfa" });
        res.cookie(MFA_BINDING_COOKIE, binding, mfaBindingCookieOptions());
        return redirectTo(`/login#mfa_challenge=${encodeURIComponent(challengeToken)}`);
      }
      callbackStage = "session_create";
      operation = "session.create";
      await S.makeSession(db, u, req, res, secret);
      sessionCreated = true;
      return redirectTo(`/auth/callback?google=success`);
   } catch (error) {
  if (diagnosticsEnabled) console.error("Google OAuth callback failed", { stage: callbackStage, operation });
  if (res.headersSent) return;
  return redirectTo(`/auth/callback?error=google_signin_failed`);
 }
 }

  router.get("/google/callback", async (req, res) => handleGoogleCallback(req, res, {
    state: String(req.query.state || ""),
    code: String(req.query.code || ""),
    oauthError: typeof req.query.error === "string" ? req.query.error : "",
    proxyJson: false,
  }));

  router.post("/google/callback", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    return handleGoogleCallback(req, res, {
      state: typeof body.state === "string" ? body.state : "",
      code: typeof body.code === "string" ? body.code : "",
      oauthError: typeof body.error === "string" ? body.error : "",
      proxyJson: true,
    });
  });

  router.delete("/google/link", auth, async (req, res) => {
    if (!req.user.google_sub) return res.status(404).json({ error: "No Google account is linked" });
    if (!req.user.password_hash) return res.status(409).json({ error: "Add an email password before unlinking Google" });
    try { await run(db, "UPDATE users SET google_sub=NULL WHERE id=?", [req.user.id]); return res.json({ ok: true }); }
    catch { return res.status(500).json({ error: "Unable to unlink Google account" }); }
  });

  // ---------- Email OTP registration verification ----------
  router.post("/register/otp/verify", rateLimit, async (req, res) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const code = req.body?.code ?? req.body?.otp;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || typeof code !== "string" || !OTP.OTP_PATTERN.test(code)) {
      return res.status(400).json({ error: OTP.INVALID_MESSAGE, code: "invalid_otp" });
    }
    const ip = req.ip || "unknown";
    const admission = await SRL.admitComposite(db, [
      { scope: "otp_verify_account", key: email },
      { scope: "otp_verify_ip", key: ip },
    ]);
    if (!admission.allowed) {
      if (admission.reason === "capacity") return res.status(503).json({ error: "Unable to verify this code" });
      res.set("Retry-After", String(admission.retryAfter));
      return res.status(429).json({ error: "Too many verification attempts. Try again later." });
    }
    const result = await OTP.verifyRegistrationOtp(db, { email, otp: code });
    if (!result.ok) {
      await SE.recordSecurityEvent(db, { eventType: "login_failure", metadata: { reason: "otp_failed", scope: "registration" }, ipHash: ipHashReq(req) }).catch(() => {});
      return res.status(400).json({ error: result.message, code: result.reason, ...(Number.isInteger(result.attemptsRemaining) ? { attemptsRemaining: result.attemptsRemaining } : {}) });
    }
    await SE.recordSecurityEvent(db, { userId: result.user.id, eventType: "email_verified", metadata: { purpose: "signup", method: "otp" }, ipHash: ipHashReq(req) }).catch(() => {});
    if (result.alreadyVerified) {
      // An already-verified address never receives a session from this endpoint;
      // the customer signs in normally so password/MFA policy is always applied.
      // Do not echo the account state: a valid code is all the client needs.
      return res.json({ ok: true });
    }
    try {
      return res.json(await S.makeSession(db, result.user, req, res, secret));
    } catch {
      return res.status(500).json({ error: "Email verified, but sign-in could not be completed. Sign in normally." });
    }
  });

  router.post("/register/otp/resend", rateLimit, async (req, res) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ error: "Enter a valid email address" });
    if (!EO.isEmailDeliveryConfigured()) {
      return res.status(503).json({ error: "Email verification is temporarily unavailable. Try again later." });
    }
    const ip = req.ip || "unknown";
    const admission = await SRL.admitComposite(db, [
      { scope: "otp_request_account", key: email },
      { scope: "otp_request_ip", key: ip },
    ]);
    if (!admission.allowed) {
      if (admission.reason === "capacity") return res.status(503).json({ error: "Unable to process verification request" });
      res.set("Retry-After", String(admission.retryAfter));
      return res.status(429).json({ error: "Too many verification requests. Try again later." });
    }
    const result = await OTP.resendRegistrationOtp(db, { email, ipHash: ipHashReq(req) });
    return res.json({ ok: true, resendAfterSeconds: result.resendAfterSeconds, ...(result.expiresAt ? { expiresAt: result.expiresAt, expiresInSeconds: result.expiresInSeconds } : {}), message: "If an unverified account exists for this address, a new code has been sent." });
  });

  // ---------- Email verification ----------
  router.post("/verify-email", async (req, res) => {
    const token = req.body?.token;
    const purpose = req.body?.purpose || "signup";
    if (typeof token !== "string" || !token) return res.status(400).json({ error: "Token required" });
    if (purpose !== "signup" && purpose !== "email_change") return res.status(400).json({ error: "Invalid purpose" });
    let cons = { ok: false, reason: "invalid" };
    try {
      await transaction(db, async () => {
        // Token consumption and the account transition (plus the audit event) are
        // one unit. A conflict or write failure leaves the token unused.
        cons = await EV.consumeVerificationToken(db, { token, purpose, inTransaction: true });
        if (!cons.ok) return;
        const row = cons.row;
        if (purpose === "signup") {
          await run(db, "UPDATE users SET email_verified=TRUE, email_verified_at=CURRENT_TIMESTAMP WHERE id=?", [row.user_id]);
        } else if (purpose === "email_change") {
          const user = await get(db, "SELECT pending_email FROM users WHERE id=?", [row.user_id]);
          const newEmail = row.new_email || user?.pending_email;
          if (!newEmail) throw new Error("missing pending email");
          const conflict = await get(db, "SELECT id FROM users WHERE email=? COLLATE NOCASE AND id<>?", [newEmail, row.user_id]);
          if (conflict) throw new Error("email already in use");
          await run(db, "UPDATE users SET email=?, email_verified=TRUE, email_verified_at=CURRENT_TIMESTAMP, pending_email=NULL WHERE id=?", [newEmail, row.user_id]);
          await S.revokeAllSessions(db, row.user_id);
        }
        await SE.recordSecurityEvent(db, { userId: row.user_id, eventType: "email_verified", metadata: { purpose }, ipHash: ipHashReq(req) });
      });
    } catch {
      return res.status(400).json({ error: "Verification failed" });
    }
    if (!cons.ok) return res.status(400).json({ error: "Verification failed" });
    return res.json({ ok: true });
  });

  router.post("/resend-verification", auth, async (req, res) => {
    // rate limit
    const rl = await SRL.admit(db, { scope: "email_verification_resend", key: String(req.user.id) });
    if (!rl.allowed) {
      if (rl.reason === "capacity") return res.status(503).json({ error: "Unable to process request" });
      res.set("Retry-After", String(rl.retryAfter));
      return res.status(429).json({ error: "Too many requests" });
    }
    const u = await get(db, "SELECT email FROM users WHERE id=?", [req.user.id]);
    await EV.sendVerificationEmail(db, { userId: req.user.id, email: u.email, purpose: "signup", frontendBaseUrl: config.frontendBaseUrl }).catch(()=>{});
    await SE.recordSecurityEvent(db, { userId: req.user.id, eventType: "email_verification_sent", metadata: { purpose: "signup" }, ipHash: ipHashReq(req) });
    // generic response
    return res.json({ ok: true });
  });

  // Email change request
  router.post("/email-change", auth, async (req, res) => {
    if (!(await S.ensureCsrf(req, res, db))) return res.status(403).json({ error: "CSRF validation failed" });
    let admission;
    try {
      admission = await emailChangeAdmit([
        { scope: "email_change_account", key: String(req.user.id) },
        { scope: "email_change_ip", key: SRL.clientIp(req) },
      ]);
    } catch {
      return res.status(503).json({ error: "Unable to process email change" });
    }
    if (!admission.allowed) {
      if (admission.reason === "capacity") return res.status(503).json({ error: "Unable to process email change" });
      res.set("Retry-After", String(admission.retryAfter));
      await SE.recordSecurityEvent(db, {
        userId: req.user.id,
        eventType: "email_change_rate_limited",
        metadata: { scope: admission.scope },
        ipHash: ipHashReq(req),
        userAgent: req.get("user-agent"),
      }).catch(() => {});
      return res.status(429).json({ error: "Too many requests. Try again later." });
    }
    const newEmail = typeof req.body?.newEmail === "string" ? req.body.newEmail.trim().toLowerCase() : "";
    const currentPassword = req.body?.currentPassword;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail) || newEmail.length > 254) return res.status(400).json({ error: "Enter a valid email address" });
    // reauth
    if (req.user.password_hash) {
      const ver = await PS.verifyPassword(currentPassword || "", req.user.password_hash);
      if (!ver.ok) return res.status(401).json({ error: "Current password is incorrect" });
    } else {
      return res.status(409).json({ error: "Password required to change email" });
    }
    // Uniqueness checks, pending-email claim, notification, verification token and
    // outbox row, and the audit event all commit together. The partial unique index
    // on pending_email is the cross-request backstop if two writers race.
    let outcome = null;
    try {
      await transaction(db, async () => {
        const existing = await get(db, "SELECT id FROM users WHERE email=? COLLATE NOCASE AND id<>?", [newEmail, req.user.id]);
        if (existing) { outcome = { duplicate: true }; return; }
        const pending = await get(db, "SELECT id FROM users WHERE pending_email=? COLLATE NOCASE AND id<>?", [newEmail, req.user.id]);
        if (pending) { outcome = { duplicate: true }; return; }

        await run(db, "UPDATE users SET pending_email=? WHERE id=?", [newEmail, req.user.id]);
        // notify old email
        const u = await get(db, "SELECT email FROM users WHERE id=?", [req.user.id]);
        await EO.enqueue(db, { to: u.email, category: "email_change", subject: "Email change requested", body: `A request was made to change your email to ${newEmail}. If this was not you, secure your account.` });
        await EV.sendVerificationEmail(db, { userId: req.user.id, email: newEmail, purpose: "email_change", newEmail, frontendBaseUrl: config.frontendBaseUrl, inTransaction: true });
        await SE.recordSecurityEvent(db, { userId: req.user.id, eventType: "email_change_requested", metadata: { }, ipHash: ipHashReq(req) });
        outcome = { ok: true };
      });
    } catch (error) {
      if (error.code === "SQLITE_CONSTRAINT" || error.code?.startsWith("SQLITE_CONSTRAINT_")) {
        outcome = { duplicate: true };
      } else {
        return res.status(503).json({ error: "Unable to process email change" });
      }
    }
    // Duplicate and accepted requests are indistinguishable to the caller. The
    // delay is outside the write transaction so it never holds the SQLite lock.
    if (!outcome || outcome.duplicate) await enumerationDelay(DEFAULT_ENUMERATION_DELAY_MS);
    return res.json({ ok: true });
  });

  // ---------- Password recovery ----------
  router.post("/forgot-password", rateLimit, async (req, res) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    // generic response
    const rl = await SRL.admit(db, { scope: "password_reset", key: SRL.resetIpKey(req) });
    if (!rl.allowed) {
      if (rl.reason === "capacity") return res.status(503).json({ error: "Unable to process password reset" });
      res.set("Retry-After", String(rl.retryAfter));
      return res.status(429).json({ error: "Too many requests" });
    }

    // process account if exists (no enumeration)
    const u = await get(db, "SELECT id,email FROM users WHERE email=? COLLATE NOCASE", [email]);
    if (u) {
      try {
        await transaction(db, async () => {
          const { token } = await PR.issueResetToken(db, { userId: u.id, ipHash: ipHashReq(req), inTransaction: true });
          // Fragment, not query string: the token is never sent to a server or proxy.
          const resetUrl = `${config.frontendBaseUrl}/reset-password#token=${encodeURIComponent(token)}`;
          await EO.enqueue(db, { to: u.email, category: "password_reset", subject: "Reset your password", body: `Reset your password: ${resetUrl}\nExpires in 45 minutes.` });
          await SE.recordSecurityEvent(db, { userId: u.id, eventType: "password_reset_requested", ipHash: ipHashReq(req) });
        });
      } catch {}
    }
    // similar timing: small delay
    await new Promise((r) => setTimeout(r, 200));
    return res.json({ ok: true, message: "If an account exists, a reset link has been sent." });
  });

  router.post("/reset-password", async (req, res) => {
    const token = req.body?.token;
    const newPassword = req.body?.newPassword;
    if (typeof token !== "string" || !token || token.length > 512) return res.status(400).json({ error: "Token required" });
    const v = PS.validatePasswordPolicy(newPassword, { mfaEnabled: false });
    if (!v.ok) return res.status(400).json({ error: v.errors.join("; ") });
    const bl = PS.checkBlocklist(newPassword);
    if (bl.blocked) return res.status(400).json({ error: bl.reason });

    // Admit before PR.resetPassword and before any scrypt work. The token is represented
    // only by its SHA-256 hash here; securityRateLimit HMACs that again with the
    // independent rate-limit secret. The two namespaced keys keep reset attempts separate
    // from login/forgot-password counters that use the same scopes.
    const tokenHash = PR.hashToken(token);
    let admission;
    try {
      admission = await passwordResetAdmit([
        { scope: "password_reset_ip", key: SRL.resetIpKey(req) },
        { scope: "password_reset_token", key: `password-reset-token:${tokenHash}` },
      ]);
    } catch {
      return res.status(503).json({ error: "Unable to process password reset" });
    }
    if (!admission.allowed) {
      if (admission.reason === "capacity") return res.status(503).json({ error: "Unable to process password reset" });
      res.set("Retry-After", String(admission.retryAfter));
      return res.status(429).json({ error: "Too many password reset attempts. Try again later." });
    }

    let result;
    try {
      result = await resetPasswordFn({ token, newPassword: v.normalized, secret });
    } catch {
      return res.status(500).json({ error: "Unable to process password reset" });
    }
    if (!result.ok) {
      if (result.overloaded) {
        res.set("Retry-After", "1");
        return res.status(503).json({ error: "Unable to process password reset" });
      }
      return res.status(400).json({ error: "Invalid or expired reset token" });
    }
    await SE.recordSecurityEvent(db, { userId: result.userId, eventType: "password_reset_completed", ipHash: ipHashReq(req) });
    return res.json({ ok: true });
  });

  // ---------- Sessions management ----------
  router.get("/sessions", auth, async (req, res) => {
    const sessions = await S.listSessions(db, req.user.id, req.user.session_id);
    return res.json({ sessions });
  });

  router.delete("/sessions/:id", auth, async (req, res) => {
    // CSRF
    if (!(await S.ensureCsrf(req, res, db))) return res.status(403).json({ error: "CSRF validation failed" });
    const id = req.params.id;
    if (id === req.user.session_id) return res.status(409).json({ error: "Use revoke other sessions to manage the current session" });
    const ok = await S.revokeSession(db, req.user.id, id);
    if (!ok) return res.status(404).json({ error: "Session not found" });
    await SE.recordSecurityEvent(db, { userId: req.user.id, eventType: "session_revoked", metadata: { sessionId: id }, ipHash: ipHashReq(req) });
    return res.json({ ok: true });
  });

  router.delete("/sessions/others", auth, async (req, res) => {
    if (!(await S.ensureCsrf(req, res, db))) return res.status(403).json({ error: "CSRF validation failed" });
    await S.revokeOtherSessions(db, req.user.id, req.user.session_id);
    await SE.recordSecurityEvent(db, { userId: req.user.id, eventType: "session_revoked_others", ipHash: ipHashReq(req) });
    return res.json({ ok: true });
  });

  // ---------- MFA ----------
  router.post("/mfa/setup", auth, async (req, res) => {
    if (!(await S.ensureCsrf(req, res, db))) return res.status(403).json({ error: "CSRF validation failed" });
    // reauth via current password
    const current = req.body?.currentPassword;
    if (req.user.password_hash) {
      const ver = await PS.verifyPassword(current || "", req.user.password_hash);
      if (!ver.ok) return res.status(401).json({ error: "Current password is incorrect" });
    }
    const secretPlain = MFA.generateSecret();
    const encrypted = MFA.encryptSecret(secretPlain);
    await run(db, "UPDATE users SET mfa_secret_ciphertext=? WHERE id=?", [encrypted, req.user.id]);
    const otpauth = `otpauth://totp/FarmerStore:${encodeURIComponent(req.user.email)}?secret=${secretPlain}&issuer=FarmerStore&digits=6&period=30`;
    return res.json({ secret: secretPlain, otpauthUrl: otpauth });
  });

  router.post("/mfa/verify-enable", auth, async (req, res) => {
    if (!(await S.ensureCsrf(req, res, db))) return res.status(403).json({ error: "CSRF validation failed" });
    const code = req.body?.code;
    const u = await get(db, "SELECT mfa_secret_ciphertext FROM users WHERE id=?", [req.user.id]);
    if (!u?.mfa_secret_ciphertext) return res.status(400).json({ error: "MFA not set up" });
    const secretPlain = MFA.decryptSecret(u.mfa_secret_ciphertext);
    const r = MFA.verifyTotp(secretPlain, code, null, 1);
    if (!r.ok) return res.status(400).json({ error: "Invalid code" });
    const recoveryCodes = MFA.generateRecoveryCodes(10);
    const hashedCodes = recoveryCodes.map(MFA.hashRecoveryCode);
    await run(db, "UPDATE users SET mfa_enabled=TRUE, mfa_enrolled_at=CURRENT_TIMESTAMP, mfa_recovery_codes_json=?, mfa_last_used_step=? WHERE id=?", [JSON.stringify(hashedCodes), r.step, req.user.id]);
    await SE.recordSecurityEvent(db, { userId: req.user.id, eventType: "mfa_enrolled", ipHash: ipHashReq(req) });
    return res.json({ ok: true, recoveryCodes });
  });

  router.post("/mfa/disable", auth, async (req, res) => {
    if (!(await S.ensureCsrf(req, res, db))) return res.status(403).json({ error: "CSRF validation failed" });
    const current = req.body?.currentPassword;
    const code = req.body?.code;
    const recoveryCode = req.body?.recoveryCode;
    if (req.user.password_hash) {
      const ver = await PS.verifyPassword(current || "", req.user.password_hash);
      if (!ver.ok) return res.status(401).json({ error: "Current password is incorrect" });
    } else {
      return res.status(409).json({ error: "Password required to disable MFA" });
    }
    const u = await get(db, "SELECT mfa_enabled,mfa_secret_ciphertext,mfa_recovery_codes_json,mfa_last_used_step FROM users WHERE id=?", [req.user.id]);
    if (!u?.mfa_enabled) return res.json({ ok: true });
    try {
      await transaction(db, async () => {
        const currentRow = await get(db, "SELECT mfa_enabled,mfa_secret_ciphertext,mfa_recovery_codes_json,mfa_last_used_step FROM users WHERE id=?", [req.user.id]);
        if (!currentRow?.mfa_enabled) return;
        if (recoveryCode) {
          const codes = currentRow.mfa_recovery_codes_json ? JSON.parse(currentRow.mfa_recovery_codes_json) : [];
          const hash = MFA.hashRecoveryCode(recoveryCode);
          const index = codes.indexOf(hash);
          if (index < 0) throw new Error("invalid recovery code");
          const remaining = codes.filter((_, i) => i !== index);
          const consumed = await run(db, "UPDATE users SET mfa_recovery_codes_json=? WHERE id=? AND mfa_recovery_codes_json=?", [JSON.stringify(remaining), req.user.id, currentRow.mfa_recovery_codes_json]);
          if (consumed.changes !== 1) throw new Error("concurrent MFA disable");
        } else {
          if (!code || !currentRow.mfa_secret_ciphertext) throw new Error("MFA verification required");
          let secretPlain;
          try { secretPlain = MFA.decryptSecret(currentRow.mfa_secret_ciphertext); }
          catch { throw new Error("MFA verification required"); }
          const r = MFA.verifyTotp(secretPlain, code, currentRow.mfa_last_used_step, 1);
          if (!r.ok) throw new Error("Invalid code");
        }
        const disabled = await run(db, "UPDATE users SET mfa_enabled=FALSE, mfa_secret_ciphertext=NULL, mfa_recovery_codes_json=NULL, mfa_last_used_step=NULL WHERE id=? AND mfa_enabled=TRUE", [req.user.id]);
        if (disabled.changes !== 1) throw new Error("concurrent MFA disable");
        await S.revokeOtherSessions(db, req.user.id, req.user.session_id);
      });
    } catch (error) {
      if (String(error.message).includes("recovery code") || String(error.message).includes("MFA verification") || String(error.message).includes("Invalid code")) {
        return res.status(400).json({ error: "Invalid code" });
      }
      return res.status(409).json({ error: "MFA could not be disabled" });
    }
    await SE.recordSecurityEvent(db, { userId: req.user.id, eventType: "mfa_disabled", ipHash: ipHashReq(req) });
    return res.json({ ok: true });
  });

  // Security events list
  router.get("/security-events", auth, async (req, res) => {
    const events = await SE.listSecurityEvents(db, { userId: req.user.id, limit: 50 });
    return res.json({ events });
  });

  // Verification status
  router.get("/verification-status", auth, async (req, res) => {
    const u = await get(db, "SELECT email_verified, email_verified_at, pending_email,password_hash,google_sub FROM users WHERE id=?", [req.user.id]);
    return res.json({ emailVerified: Boolean(u.email_verified), verifiedAt: u.email_verified_at, pendingEmail: u.pending_email, canSetPasswordWithGoogle: !u.password_hash && Boolean(u.google_sub) });
  });

  return router;
}

module.exports = { createAuthRouter, hasFreshGoogleAuthTime, GOOGLE_REAUTH_MAX_AGE_SECONDS, oauthStateCookieName };
