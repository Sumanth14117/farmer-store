const test = require("node:test");
const assert = require("node:assert/strict");
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-only-secret-which-is-not-a-real-key-123456";
process.env.DB_FILE = require("node:path").join(require("node:os").tmpdir(), "resend-test.sqlite");
process.env.ENV_FILE = require("node:path").join(require("node:os").tmpdir(), "resend-no-env");
const EO = require("../emailOutbox");

function mockFetch(impl) {
  const original = global.fetch;
  global.fetch = impl;
  return () => { global.fetch = original; };
}

test("Resend provider posts to the documented endpoint with bearer auth", async (t) => {
  const restore = mockFetch(async (url, init) => {
    assert.equal(url, "https://api.resend.com/emails");
    assert.equal(init.method, "POST");
    assert.equal(init.headers.Authorization, "Bearer secret-key");
    assert.equal(init.headers["Content-Type"], "application/json");
    const body = JSON.parse(init.body);
    assert.equal(body.from, "sender@example.com");
    assert.equal(body.to, "recipient@example.com");
    assert.equal(body.subject, "Subject");
    assert.equal(body.text, "plain text");
    assert.match(body.html, /plain text/);
    return new Response(JSON.stringify({ id: "msg-1" }), { status: 200 });
  });
  t.after(restore);
  const provider = new EO.ResendMailProvider("secret-key", "sender@example.com", 1000);
  const result = await provider.send({ to: "recipient@example.com", subject: "Subject", text: "plain text" });
  assert.equal(result.ok, true);
  assert.equal(result.provider, "resend");
  assert.equal(result.id, "msg-1");
});

test("Resend provider treats 401 as a permanent HTTP error", async (t) => {
  const restore = mockFetch(async () => new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 }));
  t.after(restore);
  const provider = new EO.ResendMailProvider("bad", "sender@example.com", 1000);
  await assert.rejects(provider.send({ to: "r@example.com", subject: "s", text: "t" }), (error) => {
    assert.equal(error.status, 401);
    assert.equal(error.code, "RESEND_HTTP_ERROR");
    return true;
  });
});

test("Resend provider treats 400 as a permanent HTTP error", async (t) => {
  const restore = mockFetch(async () => new Response(JSON.stringify({ message: "Invalid" }), { status: 400 }));
  t.after(restore);
  const provider = new EO.ResendMailProvider("key", "sender@example.com", 1000);
  await assert.rejects(provider.send({ to: "r@example.com", subject: "s", text: "t" }), (error) => error.status === 400);
});

test("Resend provider marks 429 as throttled", async (t) => {
  const restore = mockFetch(async () => new Response(JSON.stringify({ message: "Too many" }), { status: 429 }));
  t.after(restore);
  const provider = new EO.ResendMailProvider("key", "sender@example.com", 1000);
  await assert.rejects(provider.send({ to: "r@example.com", subject: "s", text: "t" }), (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.code, "RESEND_THROTTLED");
    return true;
  });
});

test("Resend provider treats 500 as retryable server error", async (t) => {
  const restore = mockFetch(async () => new Response(JSON.stringify({ message: "boom" }), { status: 500 }));
  t.after(restore);
  const provider = new EO.ResendMailProvider("key", "sender@example.com", 1000);
  await assert.rejects(provider.send({ to: "r@example.com", subject: "s", text: "t" }), (error) => error.status === 500);
});

test("Resend provider propagates network failures", async (t) => {
  const restore = mockFetch(async () => { throw new TypeError("fetch failed"); });
  t.after(restore);
  const provider = new EO.ResendMailProvider("key", "sender@example.com", 1000);
  await assert.rejects(provider.send({ to: "r@example.com", subject: "s", text: "t" }), /fetch failed/);
});

test("Resend provider aborts on timeout", async (t) => {
  const restore = mockFetch(async (_url, init) => {
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  });
  t.after(restore);
  const provider = new EO.ResendMailProvider("key", "sender@example.com", 50);
  await assert.rejects(provider.send({ to: "r@example.com", subject: "s", text: "t" }));
});

test("Resend provider escapes HTML content", async (t) => {
  const restore = mockFetch(async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.doesNotMatch(body.html, /<script>/);
    assert.match(body.html, /&lt;script&gt;/);
    return new Response(JSON.stringify({ id: "msg-2" }), { status: 200 });
  });
  t.after(restore);
  const provider = new EO.ResendMailProvider("key", "sender@example.com", 1000);
  await provider.send({ to: "r@example.com", subject: "s", text: "<script>alert(1)</script>" });
});

test("EMAIL_PROVIDER=none reports unavailable delivery", async (t) => {
  const previous = process.env.EMAIL_PROVIDER;
  process.env.EMAIL_PROVIDER = "none";
  t.after(() => { process.env.EMAIL_PROVIDER = previous; });
  const provider = EO.createProvider();
  assert.equal(provider.name, "none");
  await assert.rejects(provider.send({ to: "r@example.com", subject: "s", text: "t" }), /Email provider not configured/);
});