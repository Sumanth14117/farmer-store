const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-application-rate-limit-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "application-rate-limit-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "test.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");

const db = require("../db");
const { createApp } = require("../index");
const { all, get, run } = require("../sqlite");
const { createWriteLimiter } = require("../writeLimits");

const PASSWORD = "application-limit-test-password";
let server;
let base;

async function request(pathname, { token, method = "GET", body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = response.status === 204 ? null : await response.json();
  return { response, data };
}

async function signup(name, email) {
  const result = await request("/auth/signup", {
    method: "POST",
    body: { name, email, password: PASSWORD },
  });
  assert.equal(result.response.status, 201, JSON.stringify(result.data));
  return result.data;
}

async function insertApplication(user, status, consent = 0) {
  const result = await run(db, `INSERT INTO farmer_applications(
    user_id,status,farm_name,full_name,contact_phone,farm_description,farm_address,
    state,district,city_village,pincode,farming_type,primary_crops,farm_size,
    farm_size_unit,years_experience,farming_practices,directory_consent
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
    user.user.id, status, "Rate Limit Farm", user.user.name, "+91 98765 43210",
    "Small mixed-crop farm", "12 Example Road", "Karnataka", "Mysuru", "Mysuru",
    "570001", "individual_farmer", "Rice, vegetables", 2, "acre", 8,
    "Crop rotation and composting", consent,
  ]);
  return result.lastID;
}

test("farmer application writes share an authenticated per-user limit across routes", async (t) => {
  await db.ready;
  let now = 100000;
  const applicationWriteLimit = createWriteLimiter({
    name: "farmer application writes",
    max: 2,
    windowMs: 5000,
    maxBuckets: 8,
    now: () => now,
  });
  const app = createApp({
    database: db,
    secret: process.env.JWT_SECRET,
    allowedOrigins: [],
    farmerApplicationWriteLimit: applicationWriteLimit,
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const applicant = await signup("Limit Applicant", "limit-applicant@example.test");
  const submitter = await signup("Limit Submitter", "limit-submitter@example.test");
  const rejected = await signup("Limit Rejected", "limit-rejected@example.test");
  const farmer = await signup("Limit Farmer", "limit-farmer@example.test");
  const admin = await signup("Limit Admin", "limit-admin@example.test");
  await run(db, "UPDATE users SET role='farmer' WHERE id=?", [farmer.user.id]);
  await run(db, "UPDATE users SET role='admin',is_admin=1 WHERE id=?", [admin.user.id]);

  assert.equal((await request("/farmer-applications", { method: "POST", body: {} })).response.status, 401);
  assert.equal((await request("/farmer-applications", { token: admin.accessToken, method: "POST", body: {} })).response.status, 403);
  assert.equal(applicationWriteLimit.bucketCount(), 0, "authentication and role failures must not consume an account bucket");

  const created = await request("/farmer-applications", {
    token: applicant.accessToken,
    method: "POST",
    body: {},
  });
  assert.equal(created.response.status, 201);
  assert.equal(applicationWriteLimit.bucketCount(), 1);
  assert.equal((await request("/farmer-applications/me", {
    token: applicant.accessToken,
    method: "PATCH",
    body: { farm_name: "Saved before limit" },
  })).response.status, 200);
  assert.equal(applicationWriteLimit.bucketCount(), 1);
  const applicantEventCount = (await get(db, "SELECT COUNT(*) AS n FROM farmer_application_events WHERE application_id=?", [created.data.application.id])).n;
  const applicantBlocked = await request("/farmer-applications", {
    token: applicant.accessToken,
    method: "POST",
    body: { farm_name: "Must not reopen or log" },
  });
  assert.equal(applicantBlocked.response.status, 429);
  assert.equal(applicantBlocked.response.headers.get("ratelimit-limit"), "2");
  assert.equal(applicantBlocked.response.headers.get("ratelimit-remaining"), "0");
  assert.equal(applicantBlocked.response.headers.get("retry-after"), "5");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM farmer_application_events WHERE application_id=?", [created.data.application.id])).n, applicantEventCount);
  assert.equal((await get(db, "SELECT farm_name FROM farmer_applications WHERE id=?", [created.data.application.id])).farm_name, "Saved before limit");

  const submitterApplicationId = await insertApplication(submitter, "draft", 1);
  const submittedOnce = await request("/farmer-applications/me/submit", {
    token: submitter.accessToken,
    method: "POST",
    body: {},
  });
  assert.equal(submittedOnce.response.status, 200);
  await run(db, "UPDATE farmer_applications SET status='needs_changes' WHERE id=?", [submitterApplicationId]);
  const submittedTwice = await request("/farmer-applications/me/submit", {
    token: submitter.accessToken,
    method: "POST",
    body: {},
  });
  assert.equal(submittedTwice.response.status, 200, "a different user gets an independent allowance");
  await run(db, "UPDATE farmer_applications SET status='needs_changes' WHERE id=?", [submitterApplicationId]);
  const submitterEvents = (await get(db, "SELECT COUNT(*) AS n FROM farmer_application_events WHERE application_id=?", [submitterApplicationId])).n;
  assert.equal((await request("/farmer-applications/me/submit", {
    token: submitter.accessToken,
    method: "POST",
    body: {},
  })).response.status, 429);
  assert.equal((await get(db, "SELECT status FROM farmer_applications WHERE id=?", [submitterApplicationId])).status, "needs_changes");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM farmer_application_events WHERE application_id=?", [submitterApplicationId])).n, submitterEvents);

  const rejectedId = await insertApplication(rejected, "rejected", 1);
  assert.equal((await request("/farmer-applications", {
    token: rejected.accessToken,
    method: "POST",
    body: { farm_name: "Revision One" },
  })).response.status, 201);
  await run(db, "UPDATE farmer_applications SET status='rejected' WHERE id=?", [rejectedId]);
  assert.equal((await request("/farmer-applications", {
    token: rejected.accessToken,
    method: "POST",
    body: { farm_name: "Revision Two" },
  })).response.status, 201);
  await run(db, "UPDATE farmer_applications SET status='rejected' WHERE id=?", [rejectedId]);
  const rejectedBeforeBlock = await get(db, "SELECT revision,status FROM farmer_applications WHERE id=?", [rejectedId]);
  const rejectedEventCount = (await get(db, "SELECT COUNT(*) AS n FROM farmer_application_events WHERE application_id=?", [rejectedId])).n;
  assert.equal((await request("/farmer-applications", {
    token: rejected.accessToken,
    method: "POST",
    body: { farm_name: "Blocked Revision" },
  })).response.status, 429);
  assert.deepEqual(await get(db, "SELECT revision,status FROM farmer_applications WHERE id=?", [rejectedId]), rejectedBeforeBlock);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM farmer_application_events WHERE application_id=?", [rejectedId])).n, rejectedEventCount);

  const approvedId = await insertApplication(farmer, "approved");
  for (const consent of [true, false]) {
    assert.equal((await request("/farmer-applications/me/directory-visibility", {
      token: farmer.accessToken,
      method: "PATCH",
      body: { directory_consent: consent },
    })).response.status, 200);
  }
  const consentEventCount = (await get(db, "SELECT COUNT(*) AS n FROM farmer_application_events WHERE application_id=?", [approvedId])).n;
  const consentBlocked = await request("/farmer-applications/me/directory-visibility", {
    token: farmer.accessToken,
    method: "PATCH",
    body: { directory_consent: true },
  });
  assert.equal(consentBlocked.response.status, 429);
  assert.equal((await get(db, "SELECT directory_consent FROM farmer_applications WHERE id=?", [approvedId])).directory_consent, 0);
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM farmer_application_events WHERE application_id=?", [approvedId])).n, consentEventCount);

  const adminReview = async () => request(`/admin/farmer-applications/${submitterApplicationId}/request-changes`, {
    token: admin.accessToken,
    method: "POST",
    body: { feedback: "Please add more application details." },
  });
  await run(db, "UPDATE farmer_applications SET status='pending' WHERE id=?", [submitterApplicationId]);
  assert.equal((await adminReview()).response.status, 200);
  await run(db, "UPDATE farmer_applications SET status='pending' WHERE id=?", [submitterApplicationId]);
  assert.equal((await adminReview()).response.status, 200);
  await run(db, "UPDATE farmer_applications SET status='pending' WHERE id=?", [submitterApplicationId]);
  const adminEvents = (await get(db, "SELECT COUNT(*) AS n FROM farmer_application_events WHERE application_id=?", [submitterApplicationId])).n;
  assert.equal((await adminReview()).response.status, 429, "admin review mutations share the same configured per-user limiter");
  assert.equal((await get(db, "SELECT status FROM farmer_applications WHERE id=?", [submitterApplicationId])).status, "pending");
  assert.equal((await get(db, "SELECT COUNT(*) AS n FROM farmer_application_events WHERE application_id=?", [submitterApplicationId])).n, adminEvents);

  await assert.rejects(run(db, "UPDATE farmer_application_events SET comments='tampered' WHERE application_id=?", [approvedId]));
  await assert.rejects(run(db, "DELETE FROM farmer_application_events WHERE application_id=?", [approvedId]));

  now += 5001;
  const afterExpiry = await request("/farmer-applications", {
    token: applicant.accessToken,
    method: "POST",
    body: {},
  });
  assert.equal(afterExpiry.response.status, 409);
  assert.equal(afterExpiry.response.headers.get("ratelimit-remaining"), "1");
  assert.ok(applicationWriteLimit.bucketCount() <= applicationWriteLimit.maxBuckets);
});

test("new rate-limit settings fail startup when configured outside their bounds", () => {
  for (const [name, value] of [
    ["FARMER_APPLICATION_WRITE_RATE_LIMIT_MAX", "0"],
    ["MARKETPLACE_READ_RATE_LIMIT_GLOBAL_MAX", "0"],
  ]) {
    const result = spawnSync(process.execPath, ["-e", "require('./config')"], {
      cwd: path.join(__dirname, ".."),
      encoding: "utf8",
      env: {
        ...process.env,
        JWT_SECRET: "application-rate-limit-test-secret-never-use-in-production-123",
        [name]: value,
        ENV_FILE: path.join(root, "absent.env"),
      },
    });
    assert.notEqual(result.status, 0, `${name} must reject invalid values`);
    assert.match(`${result.stderr}${result.stdout}`, new RegExp(name));
  }
});

test("bounded user limiter rejects new keys rather than evicting active counters", async () => {
  let now = 1000;
  const limiter = createWriteLimiter({ max: 1, windowMs: 2000, maxBuckets: 2, now: () => now });
  async function invoke(userId) {
    let status = 200;
    let body;
    const headers = {};
    let passed = false;
    limiter(
      { user: { id: userId }, ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" } },
      {
        set(name, value) { headers[name] = value; return this; },
        status(value) { status = value; return this; },
        json(value) { body = value; return this; },
      },
      () => { passed = true; },
    );
    return { status, body, headers, passed };
  }
  assert.equal((await invoke(10)).passed, true);
  assert.equal((await invoke(20)).passed, true);
  const full = await invoke(30);
  assert.equal(full.status, 429);
  assert.equal(full.headers["RateLimit-Remaining"], "0");
  assert.equal(full.headers["Retry-After"], "2");
  assert.equal(limiter.bucketCount(), 2);
  now += 2000;
  assert.equal((await invoke(30)).passed, true);
  assert.equal(limiter.bucketCount(), 1);
});
