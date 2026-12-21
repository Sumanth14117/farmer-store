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
process.env.CORS_ALLOWED_ORIGINS = "https://store.example.test";
process.env.FRONTEND_BASE_URL = "https://store.example.test";

process.env.ENV_FILE = "/tmp/m37-devmailsink-absent.env";

const EO = require("../emailOutbox");

function withEnv(values, fn) {
  const previous = {};
  for (const key of Object.keys(values)) {
    previous[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(values)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test("production configuration rejects DevMailSink", () => {
  assert.throws(() => EO.validateConfig(), /Production email delivery requires EMAIL_PROVIDER=resend or smtp/i);
  assert.throws(() => EO.createProvider(), /Production email delivery requires EMAIL_PROVIDER=resend or smtp|Test and development email providers require their matching non-production mode/i);
});

test("production configuration rejects the disabled email provider", () => {
  withEnv({ EMAIL_PROVIDER: "none" }, () => {
    assert.equal(EO.isEmailDeliveryConfigured(), false);
    assert.throws(() => EO.validateConfig(), /Production email delivery requires EMAIL_PROVIDER=resend or smtp/i);
    assert.throws(() => EO.createProvider(), /Production email delivery requires EMAIL_PROVIDER=resend or smtp/i);
  });
});

test("production configuration accepts a fully configured resend provider", () => {
  withEnv({ EMAIL_PROVIDER: "resend", RESEND_API_KEY: "test-key-not-real", EMAIL_FROM: "Farmer Store <no-reply@example.test>" }, () => {
    assert.equal(EO.isEmailDeliveryConfigured(), true);
    assert.equal(EO.validateConfig(), true);
    assert.equal(EO.createProvider().name, "resend");
  });
});

test("DevMailSink refuses to send in production", async () => {
  const sink = new EO.DevMailSink();
  await assert.rejects(() => sink.send({ to: "user@example.test", subject: "x", text: "y" }), /Dev mail sink cannot be used in production/i);
});
