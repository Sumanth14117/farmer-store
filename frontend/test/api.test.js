import test from "node:test";
import assert from "node:assert/strict";
import { apiRequest, initializeSession, setAccessToken, clearAccessToken, getProducts, createProduct, uploadProductImage, moderateProduct, getProductImageBlob, getOrderTracking, requestOrderRefund, getFarmerOrders, updateAdminRefundRequest, getNotifications, markNotificationRead, assignAdminLegacyFulfillment } from "../src/api.js";
import { localProductImage } from "../src/productImages.js";
import { applyProductSaveFeedback } from "../src/productSaveFeedback.js";
test("API client keeps access JWT in memory, sends it with credentials, and sets JSON type", async () => {
  const old = globalThis.fetch;
  let seen;
  setAccessToken("memory-only-test-token");
  globalThis.fetch = async (_url, options) => {
    seen = options;
    return new Response(JSON.stringify({
      ok: true
    }), {
      status: 200,
      headers: {
        "Content-Type": "application/json"
      }
    });
  };
  try {
    assert.deepEqual(await apiRequest("/orders", {
      method: "POST",
      body: JSON.stringify({
        items: []
      })
    }), {
      ok: true
    });
    assert.equal(seen.headers.get("Authorization"), "Bearer memory-only-test-token");
    assert.equal(seen.headers.get("Content-Type"), "application/json");
    assert.equal(seen.credentials, "include");
  } finally {
    clearAccessToken();
    globalThis.fetch = old;
  }
});
test("API client fetches protected image blobs with the in-memory access token", async () => {
  const old = globalThis.fetch;
  let seen;
  setAccessToken("private-image-test-token");
  globalThis.fetch = async (_url, options) => {
    seen = options;
    return new Response(new Uint8Array([137, 80, 78, 71]), {
      status: 200,
      headers: { "Content-Type": "image/png" }
    });
  };
  try {
    const blob = await getProductImageBlob("a".repeat(36) + ".png");
    assert.equal(blob.type, "image/png");
    assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [137, 80, 78, 71]);
    assert.equal(seen.headers.get("Authorization"), "Bearer private-image-test-token");
    assert.equal(seen.credentials, "include");
  } finally {
    clearAccessToken();
    globalThis.fetch = old;
  }
});

test("order tracking API wrappers preserve scoped routes, filters, and request payloads", async () => {
  const oldFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, options) => {
    seen.push({ url: String(url), options });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    await getOrderTracking(17);
    await requestOrderRefund(17, { fulfillmentId: 31, amountMinor: 1250 }, "refund-api-key-0001");
    await getFarmerOrders({ status: "packed", from: "2026-04-01" });
    await updateAdminRefundRequest(9, "under_review", "Checking evidence");
    await getNotifications();
    await markNotificationRead(8);
    await assignAdminLegacyFulfillment(44, { farmerUserId: 6, reason: "Admin assigned active work" });

    assert.match(seen[0].url, /\/order-tracking\/orders\/17$/);
    assert.equal(JSON.parse(seen[1].options.body).amountMinor, 1250);
    assert.equal(seen[1].options.headers.get("Idempotency-Key"), "refund-api-key-0001");
    assert.match(seen[2].url, /\/farmer\/orders\?status=packed&from=2026-04-01$/);
    assert.equal(seen[3].options.method, "PATCH");
    assert.equal(JSON.parse(seen[3].options.body).status, "under_review");
    assert.match(seen[4].url, /\/notifications$/);
    assert.match(seen[5].url, /\/notifications\/8\/read$/);
    assert.match(seen[6].url, /\/admin\/order-requests\/fulfillments\/44\/assignment$/);
  } finally {
    globalThis.fetch = oldFetch;
  }
});
test("API client clears memory token and emits expiry after unauthorized session", async () => {
  const oldFetch = globalThis.fetch,
    oldWindow = globalThis.window;
  const events = [];
  globalThis.window = {
    dispatchEvent: e => events.push(e.type)
  };
  setAccessToken("expired-token");
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: "Invalid or expired session"
  }), {
    status: 401,
    headers: {
      "Content-Type": "application/json"
    }
  });
  try {
    await assert.rejects(apiRequest("/orders"), {
      status: 401
    });
    assert.deepEqual(events, ["auth:expired"]);
  } finally {
    clearAccessToken();
    globalThis.fetch = oldFetch;
    globalThis.window = oldWindow;
  }
});
test("simultaneous session restoration shares one CSRF-protected refresh", async () => {
  const oldFetch = globalThis.fetch;
  let refreshCalls = 0;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/auth/csrf")) return new Response(JSON.stringify({
      csrfToken: "csrf-for-tests"
    }), {
      status: 200
    });
    if (String(url).endsWith("/auth/refresh")) {
      refreshCalls += 1;
      assert.equal(options.headers.get("X-CSRF-Token"), "csrf-for-tests");
      return new Response(JSON.stringify({
        accessToken: "short-lived-test-token",
        user: {
          id: 1,
          role: "customer"
        },
        csrfToken: "csrf-for-tests"
      }), {
        status: 200
      });
    }
    throw new Error("Unexpected API request");
  };
  try {
    const [first, second] = await Promise.all([initializeSession(), initializeSession()]);
    assert.equal(first.accessToken, "short-lived-test-token");
    assert.equal(second.accessToken, "short-lived-test-token");
    assert.equal(refreshCalls, 1);
  } finally {
    clearAccessToken();
    globalThis.fetch = oldFetch;
  }
});

test("M4 marketplace, farmer upload and admin moderation clients target role-scoped APIs", async()=>{const old=globalThis.fetch,calls=[];clearAccessToken({broadcast:false});globalThis.fetch=async(url,options)=>{calls.push({url:String(url),options});return new Response("{}",{status:200,headers:{"Content-Type":"application/json"}})};try{await getProducts({q:"spinach",limit:12,offset:0});await createProduct({name:"Spinach"});await uploadProductImage(7,new Blob(["image"]));await moderateProduct(9,"reject","Add clear details before listing.","a".repeat(64));assert.match(calls[0].url,/\/products\?q=spinach&limit=12&offset=0$/);assert.match(calls[1].url,/\/products\/farmer$/);assert.ok(calls[2].options.body instanceof FormData);assert.match(calls[2].url,/\/products\/mine\/7\/images$/);assert.match(calls[3].url,/\/admin\/products\/9\/reject$/);assert.equal(JSON.parse(calls[3].options.body).content_version,"a".repeat(64));}finally{globalThis.fetch=old;clearAccessToken({broadcast:false});}});

 test("local product images resolve legacy filenames and API image keys",()=>{const key="628c008b-4c20-4b08-a5c4-e360d04db7bf.jpg";assert.equal(localProductImage({name:"Tomato",image:"/images/tomatoes-320860_1280.jpg"}),"/images/tomatoes.svg");assert.equal(localProductImage({name:"Hoe",image:"axe.jpg"}),"/images/axe.svg");assert.equal(localProductImage({name:"Tomato",image:null}),"/images/tomatoes.svg");assert.equal(localProductImage({name:"Spinach",image:"photo.png"}),"/images/photo.png");assert.match(localProductImage({name:"Spinach",image:`/api/product-images/${key}`}),new RegExp(`/api/product-images/${key.replaceAll(".","\\.")}$`));assert.equal(localProductImage({name:"Spinach",image:"/api/product-images/test.png"}),"/images/fallback.svg");assert.equal(localProductImage({name:"Unknown item"}),"/images/fallback.svg");});

test("product save feedback survives form reset",()=>{let notice="old",resetCalled=false;applyProductSaveFeedback({reset:()=>{resetCalled=true;notice=""},setNotice:value=>{notice=value},approvalStatus:"pending"});assert.equal(resetCalled,true);assert.equal(notice,"Saved. Product is awaiting admin review.");applyProductSaveFeedback({reset:()=>{},setNotice:value=>{notice=value},approvalStatus:"approved"});assert.equal(notice,"Product saved.");});
