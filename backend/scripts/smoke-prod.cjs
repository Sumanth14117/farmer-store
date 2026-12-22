#!/usr/bin/env node
"use strict";

// Non-destructive production smoke check. Run after deployment:
//   SMOKE_FRONTEND_URL=https://<project>.pages.dev \
//   SMOKE_BACKEND_URL=https://<service>.onrender.com \
//   node backend/scripts/smoke-prod.cjs
// Optional override: SMOKE_API_BASE_URL=https://<project>.pages.dev/api
// Only GET requests are made; no accounts, orders or data are created.

const frontendUrl = String(process.env.SMOKE_FRONTEND_URL || "").trim().replace(/\/+$/, "");
const backendUrl = String(process.env.SMOKE_BACKEND_URL || "").trim().replace(/\/+$/, "");
const apiBase = String(process.env.SMOKE_API_BASE_URL || (frontendUrl ? `${frontendUrl}/api` : "")).trim().replace(/\/+$/, "");

if (!frontendUrl || !backendUrl || !apiBase) {
  process.stderr.write("Set SMOKE_FRONTEND_URL and SMOKE_BACKEND_URL to the deployed public URLs.\n");
  process.exitCode = 2;
}

async function check(name, url, validate) {
  const result = { name, url, ok: false, status: null, detail: null };
  try {
    const response = await fetch(url, { redirect: "manual", headers: { Accept: "application/json, text/html;q=0.9" } });
    result.status = response.status;
    const body = await response.text();
    const validation = validate({ status: response.status, headers: response.headers, body });
    result.ok = validation.ok;
    if (!validation.ok) result.detail = validation.detail;
  } catch (error) {
    result.detail = error && error.code ? error.code : "REQUEST_FAILED";
  }
  return result;
}

async function main() {
  if (!frontendUrl || !backendUrl || !apiBase) return;
  const checks = [
    await check("frontend-home", `${frontendUrl}/`, ({ status, headers, body }) => ({
      ok: status === 200 && /text\/html/i.test(headers.get("content-type") || "") && body.length > 0,
      detail: `expected HTML 200, got ${status}`,
    })),
    await check("frontend-spa-store", `${frontendUrl}/store`, ({ status, headers, body }) => ({
      ok: status === 200 && /text\/html/i.test(headers.get("content-type") || "") && body.length > 0,
      detail: `expected HTML 200, got ${status}`,
    })),
    await check("backend-health", `${backendUrl}/health`, ({ status, headers, body }) => {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch {}
      return { ok: status === 200 && parsed?.ok === true, detail: `expected JSON ok=true 200, got ${status}` };
    }),
    await check("backend-healthz", `${backendUrl}/healthz`, ({ status }) => ({
      ok: status === 200,
      detail: `expected 200, got ${status}`,
    })),
    await check("marketplace-products", `${apiBase}/products?limit=1`, ({ status, headers, body }) => {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch {}
      return { ok: status === 200 && parsed !== null && /application\/json/i.test(headers.get("content-type") || ""), detail: `expected JSON 200, got ${status}` };
    }),
    await check("admin-route-protected", `${apiBase}/admin/products/featured`, ({ status }) => ({
      ok: status === 401 || status === 403,
      detail: `expected 401 or 403 without credentials, got ${status}`,
    })),
    await check("unknown-image-not-found", `${apiBase}/product-images/00000000-0000-4000-8000-000000000000.jpg`, ({ status }) => ({
      ok: status === 404,
      detail: `expected 404, got ${status}`,
    })),
  ];
  const report = { frontendUrl, backendUrl, apiBase, ok: checks.every((item) => item.ok), checks };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.ok) process.exitCode = 1;
}

main().catch(() => {
  process.stderr.write("Smoke check failed to run.\n");
  process.exitCode = 1;
});
