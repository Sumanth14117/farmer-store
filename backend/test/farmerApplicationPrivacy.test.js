const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-d3-privacy-"));
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "d3-privacy-tests-use-an-isolated-key-987654321";
process.env.DB_FILE = path.join(root, "privacy.sqlite");
process.env.ENV_FILE = path.join(root, "not-present.env");
const db = require("../db");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");
let server;
let base;
async function request(pathname, { token, method = "GET", body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { response, data: await response.json() };
}
async function signup(name, email, password) {
  const result = await request("/auth/signup", { method: "POST", body: { name, email, password } });
  assert.equal(result.response.status, 201);
  return result.data;
}
async function login(email, password) {
  const result = await request("/auth/login", { method: "POST", body: { email, password } });
  assert.equal(result.response.status, 200);
  return result.data;
}
const v4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const validApplication = {
  farm_name: "Privacy Farm", full_name: "Privacy Applicant", contact_phone: "+91 98765 43211",
  farm_description: "A small mixed crop farm", farm_address: "14 Example Road", state: "Karnataka",
  district: "Mysuru", city_village: "Nanjangud", pincode: "570001", latitude: 12.13, longitude: 76.69,
  farming_type: "individual_farmer", primary_crops: "Ragi, vegetables", additional_crop_info: "Seasonal beans",
  farm_size: 1.5, farm_size_unit: "acre", years_experience: 6, farming_practices: "Crop rotation",
  directory_consent: true
};
const formFields = ["farm_name", "full_name", "contact_phone", "farm_description", "farm_address", "state", "district", "city_village", "pincode", "latitude", "longitude", "farming_type", "primary_crops", "additional_crop_info", "farm_size", "farm_size_unit", "years_experience", "farming_practices", "directory_consent"];
const workflowFields = ["status", "revision", "submitted_at", "admin_feedback", "rejection_reason", "directory_consent_updated_at", "events"];
const safeLifecycleFields = ["status", "revision", "submitted_at", "admin_feedback", "rejection_reason", "directory_consent_updated_at"];
function assertApplicantSafe(application) {
  assert.ok(application, "an application payload is required");
  assert.equal(Object.hasOwn(application, "user_id"), false, "user_id must not be returned");
  assert.equal(Object.hasOwn(application, "reviewer_admin_id"), false, "reviewer_admin_id must not be returned");
  assert.doesNotMatch(JSON.stringify(application), /"user_id"|"reviewer_admin_id"/);
  assert.match(application.public_id, v4, "public_id must be retained");
  for (const field of formFields) assert.ok(Object.hasOwn(application, field), `${field} must remain available to the applicant UI`);
  for (const field of safeLifecycleFields) assert.ok(Object.hasOwn(application, field), `${field} must remain available to the applicant workflow`);
}

test("D3: the applicant application endpoint exposes no internal identifiers", async (t) => {
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"] });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); await db.closeAsync().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });

  const applicant = await signup("Privacy Applicant", "d3-applicant@example.test", "test-password-123");
  const other = await signup("Other Applicant", "d3-other@example.test", "test-password-456");
  const admin = await signup("Privacy Admin", "d3-admin@example.test", "test-password-789");
  await run(db, "UPDATE users SET role='admin',is_admin=1 WHERE id=?", [admin.user.id]);
  const adminLogin = await login("d3-admin@example.test", "test-password-789");

  const third = await signup("Third Applicant", "d3-third@example.test", "test-password-abc");

  let publicId;
  let thirdApplicationId;
  let thirdPublicId;

  await t.test("unauthenticated requests are rejected on every applicant endpoint", async () => {
    assert.equal((await request("/farmer-applications/me")).response.status, 401);
    assert.equal((await request("/farmer-applications", { method: "POST", body: {} })).response.status, 401);
    assert.equal((await request("/farmer-applications/me", { method: "PATCH", body: { farm_name: "Anon" } })).response.status, 401);
    assert.equal((await request("/farmer-applications/me/submit", { method: "POST", body: {} })).response.status, 401);
    assert.equal((await request("/farmer-applications/me/directory-visibility", { method: "PATCH", body: { directory_consent: false } })).response.status, 401);
  });

  await t.test("the applicant retrieves their own application without internal identifiers", async () => {
    const created = await request("/farmer-applications", { token: applicant.accessToken, method: "POST", body: validApplication });
    assert.equal(created.response.status, 201);
    publicId = created.data.application.public_id;

    const me = await request("/farmer-applications/me", { token: applicant.accessToken });
    assert.equal(me.response.status, 200);
    const application = me.data.application;
    assert.equal(Object.hasOwn(application, "user_id"), false, "user_id must not be returned");
    assert.equal(Object.hasOwn(application, "reviewer_admin_id"), false, "reviewer_admin_id must not be returned");
    assert.doesNotMatch(JSON.stringify(application), /"user_id"|"reviewer_admin_id"/);
    assert.match(application.public_id, v4);
    assert.equal(application.public_id, publicId);
    for (const field of formFields) assert.ok(Object.hasOwn(application, field), `${field} must remain available to the applicant UI`);
    for (const field of workflowFields) assert.ok(Object.hasOwn(application, field), `${field} must remain available to the applicant workflow`);
    assert.equal(application.farm_name, validApplication.farm_name);
    assert.equal(application.pincode, validApplication.pincode);
    assert.equal(application.directory_consent, 1);
    assert.equal(application.status, "draft");
    assert.equal(application.revision, 1);
    assert.ok(Array.isArray(application.events) && application.events.length >= 1);
  });

  await t.test("another applicant cannot see this application and the endpoint ignores supplied ids", async () => {
    const otherMe = await request("/farmer-applications/me", { token: other.accessToken });
    assert.equal(otherMe.response.status, 200);
    assert.equal(otherMe.data.application, null, "an applicant without an application must not receive someone else's");

    const supplied = await request(`/farmer-applications/me?user_id=${applicant.user.id}&id=${applicant.user.id}`, { token: other.accessToken });
    assert.equal(supplied.response.status, 200);
    assert.equal(supplied.data.application, null, "query identifiers must not select another applicant's record");

    const own = await request("/farmer-applications", { token: other.accessToken, method: "POST", body: { farm_name: "Other Farm" } });
    assert.equal(own.response.status, 201);
    const otherAfter = await request("/farmer-applications/me", { token: other.accessToken });
    assert.equal(otherAfter.data.application.farm_name, "Other Farm");
    assert.notEqual(otherAfter.data.application.farm_name, validApplication.farm_name);
  });

  await t.test("submit, review and reopen keep the workflow and the public identifier intact", async () => {
    const submitted = await request("/farmer-applications/me/submit", { token: applicant.accessToken, method: "POST", body: {} });
    assert.equal(submitted.response.status, 200);
    assert.equal(submitted.data.application.status, "pending");

    const pending = await request("/farmer-applications/me", { token: applicant.accessToken });
    assert.equal(pending.response.status, 200);
    assert.equal(pending.data.application.status, "pending");
    assert.equal(pending.data.application.public_id, publicId);
    assert.equal(Object.hasOwn(pending.data.application, "user_id"), false);
    assert.equal(Object.hasOwn(pending.data.application, "reviewer_admin_id"), false);

    const rejected = await request(`/admin/farmer-applications/${pending.data.application.id}/reject`, {
      token: adminLogin.accessToken, method: "POST", body: { feedback: "Please describe your farming practices in more detail." }
    });
    assert.equal(rejected.response.status, 200);
    assert.equal(rejected.data.application.status, "rejected");

    const afterRejection = await request("/farmer-applications/me", { token: applicant.accessToken });
    assert.equal(afterRejection.response.status, 200);
    assert.equal(afterRejection.data.application.status, "rejected");
    assert.equal(afterRejection.data.application.rejection_reason, "Please describe your farming practices in more detail.");
    assert.equal(Object.hasOwn(afterRejection.data.application, "reviewer_admin_id"), false, "review attribution must not expose the reviewing admin id");

    const reopened = await request("/farmer-applications", { token: applicant.accessToken, method: "POST", body: {} });
    assert.equal(reopened.response.status, 201);
    assertApplicantSafe(reopened.data.application);
    assert.equal(reopened.data.application.revision, 2);
    assert.equal(reopened.data.application.status, "draft");
    assert.equal(reopened.data.application.public_id, publicId, "reopening must preserve the public identifier");
    assert.equal(reopened.data.application.directory_consent, 0, "reopening must reset directory consent");

    const reopenedMe = await request("/farmer-applications/me", { token: applicant.accessToken });
    assert.equal(reopenedMe.data.application.public_id, publicId);
    assert.equal(Object.hasOwn(reopenedMe.data.application, "user_id"), false);
    assert.equal(Object.hasOwn(reopenedMe.data.application, "reviewer_admin_id"), false);
  });

  await t.test("POST /farmer-applications returns an applicant-safe payload", async () => {
    const created = await request("/farmer-applications", { token: third.accessToken, method: "POST", body: { ...validApplication, farm_name: "Mutation Farm" } });
    assert.equal(created.response.status, 201);
    assertApplicantSafe(created.data.application);
    assert.equal(created.data.application.farm_name, "Mutation Farm");
    assert.equal(created.data.application.status, "draft");
    thirdApplicationId = created.data.application.id;
    thirdPublicId = created.data.application.public_id;
  });

  await t.test("PATCH /me returns an applicant-safe payload and cannot touch another applicant", async () => {
    const updated = await request("/farmer-applications/me", { token: third.accessToken, method: "PATCH", body: { primary_crops: "Ragi" } });
    assert.equal(updated.response.status, 200);
    assertApplicantSafe(updated.data.application);
    assert.equal(updated.data.application.primary_crops, "Ragi");
    assert.equal(updated.data.application.public_id, thirdPublicId);

    const otherMe = await request("/farmer-applications/me", { token: other.accessToken });
    assert.equal(otherMe.data.application.farm_name, "Other Farm", "another applicant's record must be unaffected");
    assert.equal((await get(db, "SELECT farm_name FROM farmer_applications WHERE user_id=?", [other.user.id])).farm_name, "Other Farm");

    const spoofUser = await request("/farmer-applications/me", { token: third.accessToken, method: "PATCH", body: { user_id: applicant.user.id } });
    assert.equal(spoofUser.response.status, 400, "a client cannot supply user_id");
    const spoofReviewer = await request("/farmer-applications/me", { token: third.accessToken, method: "PATCH", body: { reviewer_admin_id: admin.user.id } });
    assert.equal(spoofReviewer.response.status, 400, "a client cannot supply reviewer_admin_id");
    assert.equal((await get(db, "SELECT user_id FROM farmer_applications WHERE id=?", [thirdApplicationId])).user_id, third.user.id);
  });

  await t.test("POST /me/submit returns an applicant-safe payload", async () => {
    const submitted = await request("/farmer-applications/me/submit", { token: third.accessToken, method: "POST", body: {} });
    assert.equal(submitted.response.status, 200);
    assertApplicantSafe(submitted.data.application);
    assert.equal(submitted.data.application.status, "pending");
    assert.equal(submitted.data.application.public_id, thirdPublicId);
  });

  await t.test("PATCH /me/directory-visibility stays safe while reviewer_admin_id is populated", async () => {
    const approved = await request(`/admin/farmer-applications/${thirdApplicationId}/approve`, { token: adminLogin.accessToken, method: "POST", body: {} });
    assert.equal(approved.response.status, 200);
    assert.equal((await get(db, "SELECT reviewer_admin_id FROM farmer_applications WHERE id=?", [thirdApplicationId])).reviewer_admin_id, admin.user.id, "the review attribution must exist in the database");

    const farmerLogin = await login("d3-third@example.test", "test-password-abc");
    assert.equal(farmerLogin.user.role, "farmer");
    const toggled = await request("/farmer-applications/me/directory-visibility", { token: farmerLogin.accessToken, method: "PATCH", body: { directory_consent: false } });
    assert.equal(toggled.response.status, 200);
    assertApplicantSafe(toggled.data.application);
    assert.equal(toggled.data.application.directory_consent, 0);
    assert.equal(toggled.data.application.public_id, thirdPublicId);

    const me = await request("/farmer-applications/me", { token: farmerLogin.accessToken });
    assertApplicantSafe(me.data.application);
    assert.equal(me.data.application.status, "approved");
    assert.equal(me.data.application.public_id, thirdPublicId);
  });
});
