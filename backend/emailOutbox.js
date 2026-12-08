"use strict";
const crypto = require("node:crypto");
const { get, run, all, transaction } = require("./sqlite");
const securityMode = require("./securityMode");

function outboxKey() {
  const raw = process.env.EMAIL_OUTBOX_ENCRYPTION_KEY || "";
  if (!raw) return null;
  // Accept 32-byte hex or passphrase (hashed).
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, "hex");
  return crypto.createHash("sha256").update(raw).digest();
}

function encryptPayload(plaintext) {
  const key = outboxKey();
  if (!key) throw new Error("EMAIL_OUTBOX_ENCRYPTION_KEY is required");
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  const tag = c.getAuthTag();
  return [iv.toString("base64url"), tag.toString("base64url"), data.toString("base64url")].join(".");
}

function decryptPayload(ciphertext) {
  const key = outboxKey();
  if (!key) throw new Error("EMAIL_OUTBOX_ENCRYPTION_KEY is required");
  const [iv, tag, data] = String(ciphertext).split(".");
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(data, "base64url")), d.final()]).toString("utf8");
}

// Provider interface. Implementations: { name, send({to, subject, text, html }) -> Promise }.
class TestMailSink {
  constructor() { this.sent = []; }
  async send(msg) { this.sent.push(msg); return { ok: true, provider: "test" }; }
}

class DevMailSink {
  // Logs to console only; never pretends delivery in production.
  async send(msg) {
    if (securityMode.deploymentEnv === "production") {
      throw new Error("Dev mail sink cannot be used in production");
    }
    console.log("[DEV MAIL]", msg.to, msg.subject);
    return { ok: true, provider: "dev" };
  }
}

class ResendMailProvider {
  constructor(apiKey, from, timeoutMs = 10000) {
    if (typeof apiKey !== "string" || !apiKey) throw new Error("RESEND_API_KEY is required");
    if (typeof from !== "string" || !from) throw new Error("EMAIL_FROM is required");
    this.apiKey = apiKey;
    this.from = from;
    this.timeoutMs = timeoutMs;
    this.name = "resend";
  }
  _escapeHtml(value) {
    return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  async send(msg, { signal } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("email provider timeout")), this.timeoutMs);
    if (signal?.aborted) controller.abort(signal.reason || new Error("aborted"));
    else signal?.addEventListener("abort", () => controller.abort(signal.reason || new Error("aborted")), { once: true });
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: this.from,
          to: msg.to,
          subject: msg.subject,
          text: msg.text,
          html: msg.html || `<pre style="white-space:pre-wrap;font-family:inherit">${this._escapeHtml(msg.text || "")}</pre>`,
        }),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(data?.message || data?.error || `Resend request failed (${response.status})`);
        error.status = response.status;
        error.code = response.status === 429 ? "RESEND_THROTTLED" : "RESEND_HTTP_ERROR";
        throw error;
      }
      return { ok: true, provider: "resend", id: data?.id };
    } finally {
      clearTimeout(timer);
    }
  }
}

class SmtpMailProvider {
  constructor({ host, port, secure, user, password, from, timeoutMs = 10000 }) {
    if (typeof host !== "string" || !host) throw new Error("SMTP_HOST is required");
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("SMTP_PORT must be an integer between 1 and 65535");
    if (typeof secure !== "boolean") throw new Error("SMTP_SECURE must be true or false");
    if (typeof from !== "string" || !from) throw new Error("EMAIL_FROM is required");
    if (Boolean(user) !== Boolean(password)) throw new Error("SMTP_USER and SMTP_PASS must be configured together");
    const nodemailer = require("nodemailer");
    this.from = from;
    this.timeoutMs = timeoutMs;
    this.name = "smtp";
    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      ...(user ? { auth: { user, pass: password } } : {}),
      connectionTimeout: timeoutMs,
      greetingTimeout: timeoutMs,
      socketTimeout: timeoutMs,
      pool: false,
    });
  }
  async send(msg) {
    const info = await this.transporter.sendMail({
      from: this.from,
      to: msg.to,
      subject: msg.subject,
      text: msg.text,
      html: msg.html || undefined,
    });
    return { ok: true, provider: "smtp", id: info?.messageId };
  }
}

// Production registration depends on email verification. A provider that cannot
// deliver makes every password registration unusable, so production must configure
// resend or smtp. Development and test deployments may intentionally use none.
function isEmailDeliveryConfigured() {
  const name = (process.env.EMAIL_PROVIDER || "").toLowerCase();
  if (securityMode.deploymentEnv !== "production") return true;
  if (name === "resend") return Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
  if (name === "smtp") return Boolean(process.env.SMTP_HOST && process.env.EMAIL_FROM);
  return false;
}

function createProvider() {
  const name = (process.env.EMAIL_PROVIDER || "").toLowerCase();
  if (name === "resend") {
    return new ResendMailProvider(process.env.RESEND_API_KEY || "", process.env.EMAIL_FROM || "", Number(process.env.EMAIL_PROVIDER_TIMEOUT_MS || 10000));
  }
  if (name === "smtp") {
    return new SmtpMailProvider({
      host: process.env.SMTP_HOST || "",
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === "true",
      user: process.env.SMTP_USER || "",
      password: process.env.SMTP_PASS || "",
      from: process.env.EMAIL_FROM || "",
      timeoutMs: Number(process.env.EMAIL_PROVIDER_TIMEOUT_MS || 10000),
    });
  }
  if (securityMode.deploymentEnv === "production") throw new Error("Production email delivery requires EMAIL_PROVIDER=resend or smtp");
  if (name === "test" && securityMode.testSecurityBypass) return new TestMailSink();
  if (name === "dev" && securityMode.deploymentEnv !== "production") return new DevMailSink();
  if (name === "test" || name === "dev") throw new Error("Test and development email providers require their matching non-production mode");
  if (!name && securityMode.testSecurityBypass) return new TestMailSink();
  // Non-production without explicit provider: fail safely at send time.
  return {
    name: "none",
    async send() { throw new Error("Email provider not configured"); },
  };
}

function validateConfig() {
  const timeout = Number(process.env.EMAIL_PROVIDER_TIMEOUT_MS || 10000);
  if (!Number.isSafeInteger(timeout) || timeout < 100 || timeout > 120000) throw new Error("EMAIL_PROVIDER_TIMEOUT_MS must be an integer between 100 and 120000");
  const provider = String(process.env.EMAIL_PROVIDER || "").toLowerCase();
  if (!["none", "resend", "smtp", "test", "dev"].includes(provider)) throw new Error("EMAIL_PROVIDER must be none, resend, smtp, test, or dev");
  if (provider === "resend") {
    if (typeof process.env.RESEND_API_KEY !== "string" || !process.env.RESEND_API_KEY) throw new Error("RESEND_API_KEY is required when EMAIL_PROVIDER=resend");
    if (typeof process.env.EMAIL_FROM !== "string" || !process.env.EMAIL_FROM) throw new Error("EMAIL_FROM is required when EMAIL_PROVIDER=resend");
  }
  if (provider === "smtp") {
    if (typeof process.env.SMTP_HOST !== "string" || !process.env.SMTP_HOST) throw new Error("SMTP_HOST is required when EMAIL_PROVIDER=smtp");
    const port = Number(process.env.SMTP_PORT || 587);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("SMTP_PORT must be an integer between 1 and 65535");
    if (!["true", "false"].includes(process.env.SMTP_SECURE || "false")) throw new Error("SMTP_SECURE must be true or false");
    if (typeof process.env.EMAIL_FROM !== "string" || !process.env.EMAIL_FROM) throw new Error("EMAIL_FROM is required when EMAIL_PROVIDER=smtp");
    if (Boolean(process.env.SMTP_USER) !== Boolean(process.env.SMTP_PASS)) throw new Error("SMTP_USER and SMTP_PASS must be configured together");
  }
  if (securityMode.deploymentEnv === "production") {
    if (!/^[0-9a-fA-F]{64}$/.test(process.env.EMAIL_OUTBOX_ENCRYPTION_KEY || "")) throw new Error("EMAIL_OUTBOX_ENCRYPTION_KEY must be a 32-byte hexadecimal key in production");
    // Registration requires a deliverable verification email. Allowing none would
    // create pending accounts that can never be activated.
    if (provider !== "resend" && provider !== "smtp") throw new Error("Production email delivery requires EMAIL_PROVIDER=resend or smtp");
    if (provider === "resend" && (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM)) throw new Error("Resend production delivery requires RESEND_API_KEY and EMAIL_FROM");
  }
  return true;
}

async function enqueue(db, { to, category, subject, body, html = null }) {
  // The recipient and body may both contain personal or credential-bearing data.
  // Store them only as AES-256-GCM ciphertext: no plaintext address at rest.
  if (typeof to !== "string" || !to) throw new Error("Email recipient is required");
  const recipientCiphertext = encryptPayload(to);
  // Keep legacy plain-text payloads readable while allowing a branded HTML body
  // alongside the text fallback. The entire envelope is encrypted at rest.
  const payload = html ? JSON.stringify({ version: 1, text: body, html }) : body;
  const ciphertext = encryptPayload(payload);
  const res = await run(db, "INSERT INTO email_outbox(to_email,recipient_ciphertext,category,subject,payload_ciphertext,status,next_attempt_at) VALUES(NULL,?,?,?,?,'pending',CURRENT_TIMESTAMP)", [recipientCiphertext, category, subject, ciphertext]);
  return res.lastID;
}

async function sendBounded(provider, message, timeoutMs, shutdownSignal) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw new Error("EMAIL_PROVIDER_TIMEOUT_MS must be between 100 and 120000");
  const controller = new AbortController();
  let timer;
  const shutdown = () => controller.abort(new Error("outbox worker shutting down"));
  if (shutdownSignal?.aborted) shutdown();
  else shutdownSignal?.addEventListener("abort", shutdown, { once: true });
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error("email provider timeout"));
      const error = new Error("email provider timeout"); error.code = "EMAIL_PROVIDER_TIMEOUT"; reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => provider.send({ ...message, signal: controller.signal })), timeout]);
  } finally {
    clearTimeout(timer);
    shutdownSignal?.removeEventListener("abort", shutdown);
  }
}

async function processOne(db, provider, { workerId = "worker", leaseMs = 60000, timeoutMs = 10000, signal } = {}) {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < timeoutMs || leaseMs > 10 * 60 * 1000) throw new Error("leaseMs must be at least the provider timeout and at most ten minutes");
  // Claim a pending or expired-lease row atomically.
  let claimed = null;
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + leaseMs).toISOString();
  await transaction(db, async () => {
    const row = await get(db, "SELECT id FROM email_outbox WHERE (status='pending' AND next_attempt_at <= CURRENT_TIMESTAMP) OR (status='processing' AND (processing_lease_until IS NULL OR processing_lease_until <= ?)) ORDER BY created_at ASC LIMIT 1", [now.toISOString()]);
    if (!row) return;
    const upd = await run(db, "UPDATE email_outbox SET status='processing', attempts=attempts+1, processing_lease_until=?, processing_worker=? WHERE id=? AND (status='pending' OR (status='processing' AND (processing_lease_until IS NULL OR processing_lease_until <= ?)))", [leaseUntil, workerId, row.id, now.toISOString()]);
    if (upd.changes === 1) claimed = row.id;
  });
  if (!claimed) return false;
  const row = await get(db, "SELECT * FROM email_outbox WHERE id=?", [claimed]);
  let body, recipient, html = null;
  try {
    const decrypted = decryptPayload(row.payload_ciphertext);
    try {
      const envelope = JSON.parse(decrypted);
      if (envelope && envelope.version === 1 && typeof envelope.text === "string") {
        body = envelope.text;
        html = typeof envelope.html === "string" ? envelope.html : null;
      } else body = decrypted;
    } catch { body = decrypted; }
    // New rows encrypt the recipient. Rows written before migration 32 may still
    // carry a legacy plaintext address; process them and clear it after delivery.
    recipient = row.recipient_ciphertext ? decryptPayload(row.recipient_ciphertext) : row.to_email;
    if (typeof recipient !== "string" || !recipient) throw new Error("outbox recipient is missing");
  } catch (e) {
    await run(db, "UPDATE email_outbox SET status='dead', last_error=?,payload_ciphertext=NULL,processing_lease_until=NULL,processing_worker=NULL WHERE id=?", [String(e.message).slice(0,500), claimed]);
    return true;
  }
  try {
    await sendBounded(provider, { to: recipient, subject: row.subject, text: body, html }, timeoutMs, signal);
    // Clear every recipient-bearing field once delivery is acknowledged. The subject
    // is non-personal and is retained for operational reporting.
    await run(db, "UPDATE email_outbox SET status='delivered', delivered_at=CURRENT_TIMESTAMP, payload_ciphertext=NULL,recipient_ciphertext=NULL,to_email=NULL,processing_lease_until=NULL,processing_worker=NULL WHERE id=? AND status='processing' AND processing_worker=? AND processing_lease_until>?", [claimed, workerId, new Date().toISOString()]);
  } catch (e) {
    const attempts = row.attempts;
    const status = Number(e?.status);
    const permanent = Number.isSafeInteger(status) && status >= 400 && status < 500 && status !== 429;
    if (permanent || attempts >= row.max_attempts) {
      await run(db, "UPDATE email_outbox SET status='dead', last_error=?,processing_lease_until=NULL,processing_worker=NULL WHERE id=? AND status='processing' AND processing_worker=?", [String(e.message).slice(0,500), claimed, workerId]);
    } else {
      // exponential backoff
      const backoffSec = Math.min(3600, Math.pow(2, attempts) * 30);
      await run(db, "UPDATE email_outbox SET status='pending', next_attempt_at=datetime('now', ? || ' seconds'), last_error=?,processing_lease_until=NULL,processing_worker=NULL WHERE id=? AND status='processing' AND processing_worker=?", [String(backoffSec), String(e.message).slice(0,500), claimed, workerId]);
    }
  }
  return true;
}

function startWorker(db, { intervalMs = 5000, provider, timeoutMs = 10000, leaseMs = 60000 } = {}) {
  const p = provider || createProvider();
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw new Error("timeoutMs must be between 100 and 120000");
  if (!Number.isSafeInteger(leaseMs) || leaseMs < timeoutMs || leaseMs > 10 * 60 * 1000) throw new Error("leaseMs must be at least timeoutMs and at most ten minutes");
  let handle = null, stopped = false, running = false, inFlight = null;
  const controller = new AbortController();
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    inFlight = (async () => {
      try {
        let did = true;
        while (did && !stopped) { did = await processOne(db, p, { workerId: `outbox-${process.pid}`, leaseMs, timeoutMs, signal: controller.signal }); }
      } catch (e) { console.error("email outbox worker error", e.message); }
    })().finally(() => { running = false; inFlight = null; });
    await inFlight;
  };
  handle = setInterval(tick, intervalMs);
  handle.unref?.();
  // initial
  tick();
  return { stop: async () => { stopped = true; clearInterval(handle); controller.abort(); if (inFlight) await inFlight.catch(()=>{}); } };
}

module.exports = {
  outboxKey,
  encryptPayload,
  decryptPayload,
  enqueue,
  processOne,
  startWorker,
  createProvider,
  isEmailDeliveryConfigured,
  validateConfig,
  sendBounded,
  TestMailSink,
  DevMailSink,
  ResendMailProvider,
  SmtpMailProvider,
};
