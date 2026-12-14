const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const sharp = require("sharp");
const { createPexelsProvider, isProviderUrl } = require("../pexelsProvider");
const { isPublicImageRightsStatus } = require("../imageRights");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m6-"));
process.env.NODE_ENV = "test";
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "dd".repeat(32);
process.env.JWT_SECRET = "m6-isolated-test-secret-never-use-in-production-123";
process.env.DB_FILE = path.join(root, "test.sqlite");
process.env.UPLOAD_DIR = path.join(root, "uploads");
process.env.ENV_FILE = path.join(root, "absent.env");

const db = require("../db");
const { createApp } = require("../index");
const { run, get } = require("../sqlite");
let server;
let base;

async function request(url, { token, method = "GET", body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${url}`, { method, headers, body: form || (body === undefined ? undefined : JSON.stringify(body)) });
  const data = response.status === 204 ? null : await response.json();
  return { response, data };
}

async function signup(name, email) {
  const result = await request("/auth/signup", { method: "POST", body: { name, email, password: "m6-test-password-123" } });
  assert.equal(result.response.status, 201);
  return result.data;
}

test("M6 catalogue attributes, image rights, provider metadata, and role enforcement", async (t) => {
  await db.ready;
  const photo = {
    id: "987654",
    imageUrl: "https://images.pexels.com/photos/987654/pexels-photo-987654.jpeg?auto=compress&cs=tinysrgb&h=350",
    sourceUrl: "https://www.pexels.com/photo/fresh-mangoes-987654/",
    creator: "Test Photographer",
    attributionText: "Photo by Test Photographer on Pexels",
    attributionUrl: "https://www.pexels.com/@test-photographer",
    licenseName: "Pexels License",
    licenseUrl: "https://www.pexels.com/license/",
    alt: "Fresh mangoes"
  };
  const pexelsProvider = {
    search: async () => [photo],
    getPhoto: async (id) => id === photo.id ? [photo] : []
  };
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, allowedOrigins: ["http://localhost:5173"], pexelsProvider });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const farmer = await signup("M6 Farmer", "m6-farmer@example.test");
  const other = await signup("M6 Other", "m6-other@example.test");
  const customer = await signup("M6 Customer", "m6-customer@example.test");
  const secondCustomer = await signup("M6 Second Customer", "m6-second-customer@example.test");
  const thirdCustomer = await signup("M6 Third Customer", "m6-third-customer@example.test");
  const admin = await signup("M6 Admin", "m6-admin@example.test");
  await run(db, "UPDATE users SET role='farmer' WHERE id IN (?,?)", [farmer.user.id, other.user.id]);
  await run(db, "UPDATE users SET role='admin',is_admin=1 WHERE id=?", [admin.user.id]);
  for (const user of [farmer.user, other.user]) {
    await run(db, "INSERT INTO farmer_applications(user_id,status,farm_name,full_name) VALUES(?,'approved',?,?)", [user.id, `${user.name} Farm`, user.name]);
  }

  const seeded = await request("/products/categories");
  assert.equal(seeded.response.status, 200);
  assert.ok(seeded.data.categories.some((category) => category.slug === "fruits"));
  assert.equal((await request("/admin/products/categories", { token: customer.accessToken, method: "POST", body: { name: "Unauthorized" } })).response.status, 403);
  assert.equal((await request("/admin/products/categories", { token: admin.accessToken, method: "POST", body: { name: "Unsafe <script>" } })).response.status, 400);

  const parentResult = await request("/admin/products/categories", {
    token: admin.accessToken,
    method: "POST",
    body: {
      name: "M6 Test Produce",
      attribute_schema: [{ key: "organic", label: "Organic", type: "boolean", required: false }]
    }
  });
  assert.equal(parentResult.response.status, 201);
  const parentId = parentResult.data.category.id;
  const childResult = await request("/admin/products/categories", {
    token: admin.accessToken,
    method: "POST",
    body: {
      name: "M6 Test Mangoes",
      parent_id: parentId,
      attribute_schema: [{ key: "variety", label: "Variety", type: "select", required: true, options: ["Alphonso", "Banganapalli"] }]
    }
  });
  assert.equal(childResult.response.status, 201);
  const childId = childResult.data.category.id;
  const grandchildResult = await request("/admin/products/categories", {
    token: admin.accessToken,
    method: "POST",
    body: { name: "M6 Premium Mangoes", parent_id: childId }
  });
  assert.equal(grandchildResult.response.status, 201);
  const grandchildId = grandchildResult.data.category.id;
  assert.equal((await request("/admin/products/categories", { token: admin.accessToken, method: "POST", body: { name: " M6   Test Mangoes " } })).response.status, 409);
  assert.equal((await request(`/admin/products/categories/${parentId}`, { token: admin.accessToken, method: "PATCH", body: { parent_id: childId } })).response.status, 400);

  const productBody = {
    name: "M6 Alphonso Mango",
    description: "Harvested mangoes for attribute and image tests.",
    category_id: grandchildId,
    attributes: { organic: true, variety: "Alphonso" },
    price: 64.5,
    unit: "kg",
    quantity: 5,
    available: true
  };
  const created = await request("/products/farmer", { token: farmer.accessToken, method: "POST", body: productBody });
  assert.equal(created.response.status, 201);
  const productId = created.data.product.id;
  const topProductResult = await request("/products/farmer", {
    token: farmer.accessToken,
    method: "POST",
    body: { ...productBody, name: "M6 Top-level Produce", category_id: parentId, attributes: { organic: true } }
  });
  assert.equal(topProductResult.response.status, 201);
  const topProductId = topProductResult.data.product.id;
  const childProductResult = await request("/products/farmer", {
    token: farmer.accessToken,
    method: "POST",
    body: { ...productBody, name: "M6 Child-category Mango", category_id: childId, attributes: { organic: true, variety: "Banganapalli" } }
  });
  assert.equal(childProductResult.response.status, 201);
  const childProductId = childProductResult.data.product.id;
  assert.equal((await request("/products/farmer", { token: farmer.accessToken, method: "POST", body: { ...productBody, attributes: { organic: "yes", variety: "Alphonso" } } })).response.status, 400);
  assert.equal((await request("/products/farmer", { token: farmer.accessToken, method: "POST", body: { ...productBody, attributes: { organic: true, variety: "other", injected: "<script>" } } })).response.status, 400);
  assert.equal((await request(`/admin/products/categories/${parentId}`, {
    token: admin.accessToken,
    method: "PATCH",
    body: { attribute_schema: [{ key: "organic", label: "Organic", type: "boolean" }, { key: "certificate", label: "Certificate", type: "text", required: true }] }
  })).response.status, 409, "schema changes must not invalidate products in descendant categories");
  assert.equal((await request(`/products/mine/${productId}`, { token: other.accessToken })).response.status, 404);
  assert.equal((await request(`/products/mine/${productId}/images`, { token: other.accessToken, method: "POST", form: new FormData() })).response.status, 404);

  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#2f6b2f" } }).png().toBuffer();
  const unconfirmed = new FormData();
  unconfirmed.append("image", new Blob([png], { type: "image/png" }), "mango.png");
  assert.equal((await request(`/products/mine/${productId}/images`, { token: farmer.accessToken, method: "POST", form: unconfirmed })).response.status, 400);
  const upload = new FormData();
  upload.append("image", new Blob([png], { type: "image/png" }), "mango.png");
  upload.append("rights_confirmed", "true");
  const uploaded = await request(`/products/mine/${productId}/images`, { token: farmer.accessToken, method: "POST", form: upload });
  assert.equal(uploaded.response.status, 201);
  const imageRow = await get(db, "SELECT rights_status FROM product_images WHERE id=?", [uploaded.data.image.id]);
  assert.equal(imageRow.rights_status, "farmer_attested");
  const imageUrl = `${base.replace(/\/api$/, "")}${uploaded.data.image.url}`;
  const anonymousPendingImage = await fetch(imageUrl);
  assert.equal(anonymousPendingImage.status, 404);
  const ownerPendingImage = await fetch(imageUrl, { headers: { Authorization: `Bearer ${farmer.accessToken}` } });
  assert.equal(ownerPendingImage.status, 200);
  const otherPendingImage = await fetch(imageUrl, { headers: { Authorization: `Bearer ${other.accessToken}` } });
  assert.equal(otherPendingImage.status, 404);
  const adminPendingImage = await fetch(imageUrl, { headers: { Authorization: `Bearer ${admin.accessToken}` } });
  assert.equal(adminPendingImage.status, 200);
  await run(db, "UPDATE product_images SET rights_attribution_text=?,rights_attribution_url=? WHERE id=?", [
    "Farmer-provided attribution", "https://example.test/attribution", uploaded.data.image.id
  ]);
  const verified = await request(`/admin/image-sources/uploads/${uploaded.data.image.id}/rights`, {
    token: admin.accessToken,
    method: "PATCH",
    body: {
      status: "admin_verified",
      source_url: "https://example.test/mango-photo",
      license_name: "Farmer-provided permission",
      license_url: "https://example.test/permission"
    }
  });
  assert.equal(verified.response.status, 200);
  assert.equal(verified.data.image.rights_status, "admin_verified");
  assert.equal(verified.data.image.rights_attribution_text, "Farmer-provided attribution");
  assert.equal(verified.data.image.rights_attribution_url, "https://example.test/attribution");
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM image_rights_events WHERE product_image_id=? AND action='admin_reviewed'", [uploaded.data.image.id])).count, 1, "administrator rights decisions are auditable");

  async function approveProduct(id) {
    const productDetail = await request(`/admin/products/${id}`, { token: admin.accessToken });
    assert.equal(productDetail.response.status, 200);
    const approved = await request(`/admin/products/${id}/approve`, {
      token: admin.accessToken,
      method: "POST",
      body: { content_version: productDetail.data.product.content_version }
    });
    assert.equal(approved.response.status, 200);
  }
  await approveProduct(topProductId);
  await approveProduct(childProductId);

  const detail = await request(`/admin/products/${productId}`, { token: admin.accessToken });
  assert.equal(detail.response.status, 200);
  assert.equal((await request(`/admin/products/${productId}/approve`, { token: admin.accessToken, method: "POST", body: { content_version: detail.data.product.content_version } })).response.status, 200);

  await t.test("image URL access reflects current product, image, and farmer authorization state", async () => {
    assert.equal(isPublicImageRightsStatus(undefined), false, "missing rights status fails closed");
    assert.equal(isPublicImageRightsStatus(null), false, "null rights status fails closed");
    assert.equal(isPublicImageRightsStatus("unknown"), false, "unknown rights status fails closed");

    async function imageStatus(token) {
      const response = await fetch(imageUrl, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined);
      return response;
    }

    await run(db, "UPDATE product_images SET rights_status='farmer_attested' WHERE id=?", [uploaded.data.image.id]);
    const publicImage = await imageStatus();
    assert.equal(publicImage.status, 200, "approved, active, available products have public image delivery");
    assert.equal(publicImage.headers.get("cache-control"), "no-store");
    await run(db, "UPDATE product_images SET rights_status='admin_verified' WHERE id=?", [uploaded.data.image.id]);

    await run(db, "UPDATE products SET approval_status='pending' WHERE id=?", [productId]);
    assert.equal((await imageStatus()).status, 404, "pending image is private");
    assert.equal((await imageStatus(farmer.accessToken)).status, 200, "owner can access a pending product image");
    assert.equal((await imageStatus(other.accessToken)).status, 404, "another farmer cannot access a pending product image");
    assert.equal((await imageStatus(admin.accessToken)).status, 200, "administrator can access a pending image for moderation");

    await run(db, "UPDATE products SET approval_status='rejected' WHERE id=?", [productId]);
    assert.equal((await imageStatus()).status, 404, "rejected product image is private");
    assert.equal((await imageStatus(farmer.accessToken)).status, 200, "owner can access their rejected product image");
    assert.equal((await imageStatus(admin.accessToken)).status, 200, "administrator can access a rejected product image");

    await run(db, "UPDATE products SET approval_status='approved',available=0,quantity=0 WHERE id=?", [productId]);
    assert.equal((await imageStatus()).status, 404, "unavailable and out-of-stock products are not publicly eligible");
    assert.equal((await imageStatus(farmer.accessToken)).status, 200);
    assert.equal((await imageStatus(admin.accessToken)).status, 200);

    await run(db, "UPDATE products SET available=1,quantity=5,archived_at=CURRENT_TIMESTAMP WHERE id=?", [productId]);
    assert.equal((await imageStatus()).status, 404, "archived product image is private even when its URL is already known");
    assert.equal((await imageStatus(farmer.accessToken)).status, 200);
    assert.equal((await imageStatus(admin.accessToken)).status, 200);

    await run(db, "UPDATE products SET archived_at=NULL WHERE id=?", [productId]);
    await run(db, "UPDATE product_images SET rights_status='legacy_unverified' WHERE id=?", [uploaded.data.image.id]);
    assert.equal((await imageStatus()).status, 404, "legacy-unverified image rights never permit public delivery");
    assert.equal((await imageStatus(farmer.accessToken)).status, 200, "the owner may still manage a legacy-unverified image");
    assert.equal((await imageStatus(other.accessToken)).status, 404);
    assert.equal((await imageStatus(admin.accessToken)).status, 200);
    const publicDetailWithPrivateImage = await request(`/products/${productId}`);
    assert.equal(publicDetailWithPrivateImage.response.status, 200);
    assert.equal(publicDetailWithPrivateImage.data.product.images.length, 0);
    assert.equal(JSON.stringify(publicDetailWithPrivateImage.data).includes(uploaded.data.image.url), false, "public product details omit private image URLs");
    const publicListWithPrivateImage = await request("/products?q=Alphonso&limit=5");
    assert.equal(JSON.stringify(publicListWithPrivateImage.data).includes(uploaded.data.image.url), false, "public product listings omit private image URLs");
    const publicOffersWithPrivateImage = await request("/marketplace/price-comparison?q=Alphonso&limit=5");
    assert.equal(publicOffersWithPrivateImage.data.groups[0].offers[0].image, null, "public comparison offers omit private image URLs");

    await run(db, "PRAGMA ignore_check_constraints=ON");
    await run(db, "UPDATE product_images SET rights_status='unknown' WHERE id=?", [uploaded.data.image.id]);
    assert.equal((await imageStatus()).status, 404, "unknown rights statuses fail closed");
    await run(db, "PRAGMA ignore_check_constraints=OFF");

    await run(db, "UPDATE product_images SET rights_status='rejected' WHERE id=?", [uploaded.data.image.id]);
    assert.equal((await imageStatus()).status, 404, "rejected image rights never permit public delivery");
    assert.equal((await imageStatus(farmer.accessToken)).status, 200, "owner can review their private rejected image");
    assert.equal((await imageStatus(admin.accessToken)).status, 200, "administrator can review a rejected image");
    await run(db, "UPDATE product_images SET rights_status='admin_verified' WHERE id=?", [uploaded.data.image.id]);

    await run(db, "UPDATE farmer_applications SET status='rejected' WHERE user_id=?", [farmer.user.id]);
    assert.equal((await imageStatus()).status, 404, "a product from an ineligible farmer is not public");
    assert.equal((await imageStatus(farmer.accessToken)).status, 404, "owner access requires an eligible farmer account");
    assert.equal((await imageStatus(admin.accessToken)).status, 200);
    await run(db, "UPDATE farmer_applications SET status='approved' WHERE user_id=?", [farmer.user.id]);

    await run(db, "UPDATE users SET status='suspended' WHERE id=?", [farmer.user.id]);
    assert.equal((await imageStatus()).status, 404, "suspended farmer images are not public");
    assert.equal((await imageStatus(farmer.accessToken)).status, 401, "suspended owners cannot authenticate for private access");
    assert.equal((await imageStatus(admin.accessToken)).status, 200, "administrator moderation access remains authenticated");
    await run(db, "UPDATE users SET status='active' WHERE id=?", [farmer.user.id]);
    assert.equal((await imageStatus()).status, 200, "current approved state immediately restores public delivery");

    const malformed = await fetch(`${base.replace(/\/api$/, "")}/api/product-images/not-a-valid-image-key`);
    const unknown = await fetch(`${base.replace(/\/api$/, "")}/api/product-images/00000000-0000-4000-8000-000000000000.jpg`);
    assert.equal(malformed.status, 404);
    assert.equal(unknown.status, 404);
    assert.deepEqual(await malformed.json(), { error: "Image not found" });
    assert.deepEqual(await unknown.json(), { error: "Image not found" });
  });

  await t.test("checkout enforces active category ancestry inside its transaction", async () => {
    const address = { name: "M6 Customer", phone: "1234567890", street: "1 Test Street", city: "Test City", pincode: "123456" };
    const checkout = () => request("/orders", {
      token: customer.accessToken,
      method: "POST",
      body: { items: [{ productId, quantity: 1 }], address }
    });
    const active = await checkout();
    assert.equal(active.response.status, 201, "active products in active categories remain purchasable");
    // The review subtest below relies on this customer's own order; reviews require a
    // paid, confirmed purchase under the M1.1.3 order lifecycle.
    await run(db, "UPDATE orders SET status='confirmed', payment_status='paid', paid_at=CURRENT_TIMESTAMP, inventory_reserved=0, reservation_expires_at=NULL WHERE id=?", [active.data.order.id]);

    async function assertRejectedWithoutMutation(reason) {
      const beforeStock = await get(db, "SELECT quantity FROM products WHERE id=?", [productId]);
      const beforeOrders = await get(db, "SELECT COUNT(*) AS count FROM orders WHERE user_id=?", [customer.user.id]);
      const result = await checkout();
      assert.equal(result.response.status, 400, reason);
      assert.equal((await get(db, "SELECT quantity FROM products WHERE id=?", [productId])).quantity, beforeStock.quantity, `${reason}: stock is unchanged`);
      assert.equal((await get(db, "SELECT COUNT(*) AS count FROM orders WHERE user_id=?", [customer.user.id])).count, beforeOrders.count, `${reason}: no order is created`);
    }

    await run(db, "UPDATE product_categories SET active=0 WHERE id=?", [grandchildId]);
    await assertRejectedWithoutMutation("an inactive direct category cannot be purchased");
    await run(db, "UPDATE product_categories SET active=1 WHERE id=?", [grandchildId]);

    await run(db, "UPDATE product_categories SET active=0 WHERE id=?", [parentId]);
    await assertRejectedWithoutMutation("an inactive ancestor category cannot be purchased");
    await run(db, "UPDATE product_categories SET active=1 WHERE id=?", [parentId]);

    await run(db, "UPDATE products SET category_id=NULL WHERE id=?", [productId]);
    await assertRejectedWithoutMutation("a product without category ancestry cannot be purchased");
    await run(db, "UPDATE products SET category_id=? WHERE id=?", [grandchildId, productId]);

    await run(db, "PRAGMA foreign_keys=OFF");
    await run(db, "UPDATE product_categories SET parent_id=999999 WHERE id=?", [parentId]);
    await assertRejectedWithoutMutation("missing category ancestry fails closed");
    await run(db, "UPDATE product_categories SET parent_id=NULL WHERE id=?", [parentId]);
    await run(db, "PRAGMA foreign_keys=ON");

    await run(db, "UPDATE product_categories SET parent_id=? WHERE id=?", [grandchildId, parentId]);
    await assertRejectedWithoutMutation("cyclic category ancestry fails closed");
    await run(db, "UPDATE product_categories SET parent_id=NULL WHERE id=?", [parentId]);
  });

  await t.test("public reviews follow current eligibility and creation remains order-backed", async () => {
    const address = { name: "M6 Second Customer", phone: "1234567891", street: "2 Test Street", city: "Test City", pincode: "123456" };
    const purchase = await request("/orders", {
      token: secondCustomer.accessToken,
      method: "POST",
      body: { items: [{ productId, quantity: 1 }], address }
    });
    assert.equal(purchase.response.status, 201);

    const activeReviews = await request(`/products/${productId}/reviews`);
    assert.equal(activeReviews.response.status, 200);
    assert.deepEqual(activeReviews.data.reviews, []);
    const reviewBody = { rating: 5, review: "Fresh and excellent mangoes." };
    const createdReview = await request(`/products/${productId}/reviews`, {
      token: customer.accessToken, method: "POST", body: reviewBody
    });
    assert.equal(createdReview.response.status, 201, "a customer with an eligible order can submit a review");
    assert.equal((await request(`/products/${productId}/reviews`, {
      token: customer.accessToken, method: "POST", body: reviewBody
    })).response.status, 409, "duplicate reviews remain rejected");
    assert.equal((await request(`/products/${productId}/reviews`, {
      token: thirdCustomer.accessToken, method: "POST", body: reviewBody
    })).response.status, 403, "a non-purchaser cannot review even when another customer has an order");

    async function assertHidden(reason) {
      assert.equal((await request(`/products/${productId}/reviews`)).response.status, 404, reason);
      assert.equal((await request(`/products/${productId}/reviews`, {
        token: secondCustomer.accessToken, method: "POST", body: reviewBody
      })).response.status, 404, `${reason}: creation also requires current public eligibility`);
      assert.equal((await get(db, "SELECT COUNT(*) AS count FROM reviews WHERE product_id=?", [productId])).count, 1, "visibility changes preserve stored reviews");
    }

    await run(db, "UPDATE products SET available=0 WHERE id=?", [productId]);
    await assertHidden("unavailable products do not expose reviews");
    await run(db, "UPDATE products SET available=1,quantity=0 WHERE id=?", [productId]);
    await assertHidden("out-of-stock products do not expose reviews");
    await run(db, "UPDATE products SET quantity=4 WHERE id=?", [productId]);

    await run(db, "UPDATE users SET status='suspended' WHERE id=?", [farmer.user.id]);
    await assertHidden("suspended farmers do not expose reviews");
    await run(db, "UPDATE users SET status='active' WHERE id=?", [farmer.user.id]);
    await run(db, "UPDATE farmer_applications SET status='rejected' WHERE user_id=?", [farmer.user.id]);
    await assertHidden("ineligible farmers do not expose reviews");
    await run(db, "UPDATE farmer_applications SET status='approved' WHERE user_id=?", [farmer.user.id]);

    await run(db, "UPDATE products SET archived_at=CURRENT_TIMESTAMP WHERE id=?", [productId]);
    await assertHidden("archived products do not expose reviews");
    await run(db, "UPDATE products SET archived_at=NULL WHERE id=?", [productId]);

    await run(db, "UPDATE product_categories SET active=0 WHERE id=?", [grandchildId]);
    await assertHidden("inactive product categories do not expose reviews");
    await run(db, "UPDATE product_categories SET active=1 WHERE id=?", [grandchildId]);
    await run(db, "UPDATE product_categories SET active=0 WHERE id=?", [parentId]);
    await assertHidden("inactive ancestor categories do not expose reviews");
    await run(db, "UPDATE product_categories SET active=1 WHERE id=?", [parentId]);

    await run(db, "UPDATE products SET category_id=NULL WHERE id=?", [productId]);
    await assertHidden("missing category ancestry does not expose reviews");
    await run(db, "UPDATE products SET category_id=? WHERE id=?", [grandchildId, productId]);
    await run(db, "UPDATE product_categories SET parent_id=? WHERE id=?", [grandchildId, parentId]);
    await assertHidden("cyclic category ancestry does not expose reviews");
    await run(db, "UPDATE product_categories SET parent_id=NULL WHERE id=?", [parentId]);
    await run(db, "PRAGMA foreign_keys=OFF");
    await run(db, "UPDATE product_categories SET parent_id=999999 WHERE id=?", [parentId]);
    await assertHidden("missing category ancestors do not expose reviews");
    await run(db, "UPDATE product_categories SET parent_id=NULL WHERE id=?", [parentId]);
    await run(db, "PRAGMA foreign_keys=ON");

    const restoredReviews = await request(`/products/${productId}/reviews`);
    assert.equal(restoredReviews.response.status, 200);
    assert.equal(restoredReviews.data.reviews.length, 1, "restoring public eligibility makes the existing review visible again");
  });

  await t.test("public discovery requires every category ancestor and preserves private management", async () => {
    await run(db, "UPDATE farmer_applications SET directory_consent=1,city_village='M6 Test Locality',pincode='123456' WHERE user_id=?", [farmer.user.id]);

    for (const id of [topProductId, childProductId, productId]) {
      assert.equal((await request(`/products/${id}`)).response.status, 200, "active top-level, child, and grandchild products are public");
    }
    const activePage = await request("/products?limit=2&offset=0");
    assert.equal(activePage.data.total, 3);
    assert.equal(activePage.data.products.length, 2);
    assert.ok((await request(`/products?category=${childId}&attr_organic=true&attr_variety=Alphonso&limit=5`)).data.products.some((product) => product.id === productId));
    assert.ok((await request(`/products?category=${parentId}&limit=5`)).data.products.some((product) => product.id === productId), "top-level category filters include active descendants");

    const comparison = await request("/marketplace/price-comparison?q=Alphonso&limit=5");
    assert.equal(comparison.data.total, 1);
    assert.equal(comparison.data.groups[0].offers[0].product_id, productId);
    assert.equal((await request(`/marketplace/products/${productId}/offers`)).data.total, 1);
    const nearby = await request("/marketplace/farmers?location=M6%20Test%20Locality");
    assert.equal(nearby.data.total, 1);
    assert.equal(nearby.data.farmers[0].product_count, 3);

    const categories = await request("/products/categories");
    assert.ok(categories.data.categories.some((category) => category.id === parentId));
    assert.ok(categories.data.categories.some((category) => category.id === childId));
    assert.ok(categories.data.categories.some((category) => category.id === grandchildId));

    const deactivated = await request(`/admin/products/categories/${grandchildId}`, {
      token: admin.accessToken, method: "PATCH", body: { active: false }
    });
    assert.equal(deactivated.response.status, 200);
    const filteredPage = await request("/products?q=Alphonso&limit=1");
    assert.equal(filteredPage.data.total, 0, "search, category filters, pagination totals and page contents exclude the ineligible product");
    assert.equal(filteredPage.data.products.length, 0);
    assert.equal((await request(`/products?q=Alphonso&category=${parentId}&limit=1`)).data.total, 0);
    assert.equal((await request(`/products/${productId}`)).response.status, 404, "direct product detail is denied for an inactive direct category");
    assert.equal((await fetch(imageUrl)).status, 404);
    assert.equal((await request("/products/categories")).data.categories.some((category) => category.id === grandchildId), false);
    assert.equal((await request("/marketplace/price-comparison?q=Alphonso&limit=5")).data.total, 0);
    assert.equal((await request(`/marketplace/products/${productId}/offers`)).response.status, 404);
    const nearbyWithInactiveGrandchild = await request("/marketplace/farmers?location=M6%20Test%20Locality");
    assert.equal(nearbyWithInactiveGrandchild.data.total, 1);
    assert.ok(!nearbyWithInactiveGrandchild.data.farmers[0].sample_products.some((product) => product.product_id === productId));
    assert.equal((await request(`/products/mine/${productId}`, { token: farmer.accessToken })).response.status, 200, "owner management remains available");
    assert.equal((await request(`/admin/products/${productId}`, { token: admin.accessToken })).response.status, 200, "admin moderation remains available");
    let stored = await get(db, "SELECT category_id,attributes_json FROM products WHERE id=?", [productId]);
    assert.equal(stored.category_id, grandchildId);
    assert.deepEqual(JSON.parse(stored.attributes_json), { organic: true, variety: "Alphonso" });
    assert.equal((await get(db, "SELECT id FROM products WHERE id=?", [productId])).id, productId, "category deactivation does not delete products");

    assert.equal((await request(`/admin/products/categories/${grandchildId}`, {
      token: admin.accessToken, method: "PATCH", body: { active: true }
    })).response.status, 200);
    assert.equal((await request(`/products/${productId}`)).response.status, 200, "reactivating the full ancestry restores discovery without product edits");

    await run(db, "UPDATE products SET category_id=NULL WHERE id=?", [productId]);
    assert.equal((await request(`/products/${productId}`)).response.status, 404, "products without an assigned category are not public");
    await run(db, "UPDATE products SET category_id=? WHERE id=?", [grandchildId, productId]);

    await run(db, "UPDATE product_categories SET parent_id=? WHERE id=?", [grandchildId, parentId]);
    assert.equal((await request(`/products/${productId}`)).response.status, 404, "all-active category cycles fail closed");
    assert.equal((await request(`/products?category=${parentId}&limit=5`)).data.total, 0, "category descendant filtering terminates safely on a cycle");
    assert.equal((await request(`/marketplace/products/${productId}/offers`)).response.status, 404);
    await run(db, "UPDATE product_categories SET parent_id=NULL WHERE id=?", [parentId]);
    assert.equal((await request(`/products/${productId}`)).response.status, 200, "repairing the hierarchy restores existing products");

    await run(db, "UPDATE product_categories SET active=0 WHERE id=?", [parentId]);
    const hiddenPage = await request("/products?limit=1&offset=0");
    assert.equal(hiddenPage.data.total, 0, "an inactive high-level ancestor excludes every descendant from totals");
    assert.equal(hiddenPage.data.products.length, 0);
    assert.equal((await request(`/products/${childProductId}`)).response.status, 404);
    assert.equal((await request(`/products/${topProductId}`)).response.status, 404);
    assert.equal((await request(`/products?category=${parentId}&limit=5`)).data.total, 0);
    assert.equal((await request("/marketplace/price-comparison?q=M6%20Test&limit=5")).data.total, 0);
    assert.equal((await request(`/marketplace/products/${productId}/offers`)).response.status, 404);
    assert.equal((await request("/marketplace/farmers?location=M6%20Test%20Locality")).data.total, 0);
    assert.equal((await request("/products/categories")).data.categories.some((category) => category.id === parentId), false);
    assert.equal((await request(`/products/mine/${productId}`, { token: farmer.accessToken })).response.status, 200);
    assert.equal((await request(`/admin/products/${productId}`, { token: admin.accessToken })).response.status, 200);
    stored = await get(db, "SELECT category_id,attributes_json FROM products WHERE id=?", [productId]);
    assert.equal(stored.category_id, grandchildId);
    assert.deepEqual(JSON.parse(stored.attributes_json), { organic: true, variety: "Alphonso" });

    assert.equal((await request(`/admin/products/categories/${parentId}`, {
      token: admin.accessToken, method: "PATCH", body: { active: true }
    })).response.status, 200);
    assert.equal((await request(`/products/${productId}`)).response.status, 200, "restoring the ancestor restores all eligible descendant products");
    assert.equal((await request(`/admin/products/categories/${childId}`, { token: admin.accessToken, method: "DELETE" })).response.status, 409);
  });

  assert.equal((await request("/admin/image-sources/pexels/search?q=mango", { token: customer.accessToken })).response.status, 403);
  const search = await request("/admin/image-sources/pexels/search?q=mango", { token: admin.accessToken });
  assert.equal(search.response.status, 200);
  assert.equal(search.data.photos[0].id, photo.id);
  const selection = await request(`/admin/image-sources/products/${productId}/select`, { token: admin.accessToken, method: "POST", body: { asset_id: photo.id } });
  assert.equal(selection.response.status, 201);
  assert.equal(selection.data.image.source_url, photo.sourceUrl);
  assert.equal(selection.data.image.license_name, "Pexels License");
  const afterSelection = await request(`/admin/products/${productId}`, { token: admin.accessToken });
  assert.ok(afterSelection.data.product.images.some((image) => image.provider === "pexels" && image.attribution_url === photo.attributionUrl));

  const unavailableProvider = createPexelsProvider({ apiKey: "" });
  await assert.rejects(unavailableProvider.search("mango"), (error) => error.code === "PROVIDER_NOT_CONFIGURED");
  const failedProvider = createPexelsProvider({ apiKey: "test-key", fetchImpl: async () => new Response("", { status: 503 }) });
  await assert.rejects(failedProvider.search("mango"), (error) => error.code === "PROVIDER_UNAVAILABLE");
  assert.equal(isProviderUrl("https://images.pexels.com/photos/1/photo.jpeg", "images.pexels.com"), true);
  assert.equal(isProviderUrl("http://127.0.0.1/private", "images.pexels.com"), false);
  assert.equal(isProviderUrl("https://images.pexels.com.attacker.test/photo.jpeg", "images.pexels.com"), false);
});
