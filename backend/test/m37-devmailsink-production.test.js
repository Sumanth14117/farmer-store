"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "production";
process.env.DEPLOYMENT_ENV = "production";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.JWT_SECRET = "m37-devmailsink-production-test-secret-not-real-1234567890";
process.env.MFA_ENCRYPTION_KEY = "11".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "22".repeat(32);
process.env.AUTH_RATE_LIMIT_HMAC_SECRET = "33".repeat(32);
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "44".repeat(32);
process.env.EMAIL_PROVIDER = "dev";
process.env.CORS_ALLOWED_ORIGINS = "http://localhost:5173";
process.env.FRONTEND_BASE_URL = "http://localhost:5173";
process.env.ENV_FILE = "/tmp/m37-devmailsink-absent.env";

const EO = require("../emailOutbox");

test("production configuration rejects DevMailSink", () => {
  assert.throws(() => EO.validateConfig(), /Production email delivery supports only none, resend or smtp/i);
  assert.throws(() => EO.createProvider(), /Unsupported production email provider|Test and development email providers require their matching non-production mode/i);
});

test("DevMailSink refuses to send in production", async () => {
  const sink = new EO.DevMailSink();
  await assert.rejects(() => sink.send({ to: "user@example.test", subject: "x", text: "y" }), /Dev mail sink cannot be used in production/i);
});