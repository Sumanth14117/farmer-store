// Cloudflare Pages Function: same-origin /api/* proxy to the deployed backend.
// The backend origin comes only from the BACKEND_ORIGIN environment variable,
// never from the request, so this cannot become an open proxy.
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function resolveBackendOrigin(raw) {
  const value = String(raw || "").trim().replace(/\/+$/, "");
  if (!value) return null;
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return parsed.origin;
}

function collectSetCookies(headers) {
  let cookies;
  if (typeof headers.getAll === "function") cookies = headers.getAll("Set-Cookie");
  else if (typeof headers.getSetCookie === "function") cookies = headers.getSetCookie();
  else {
    // A single get() may contain folded cookies. Never guess at their boundaries.
    if (headers.get("set-cookie") !== null) throw new Error("Cookie headers unavailable");
    return [];
  }
  if (!Array.isArray(cookies) || cookies.some(cookie => typeof cookie !== "string" ||
    !cookie || /,\s*[^\s;,=]+=/.test(cookie))) {
    throw new Error("Invalid cookie headers");
  }
  return cookies;
}

export async function onRequest(context) {
  const backendOrigin = resolveBackendOrigin(context.env && context.env.BACKEND_ORIGIN);
  if (!backendOrigin) return jsonResponse(503, { error: "Service unavailable" });

  const incoming = new URL(context.request.url);
  if (!incoming.pathname.startsWith("/api/")) return jsonResponse(404, { error: "Not found" });
  const target = new URL(incoming.pathname + incoming.search, backendOrigin);

  const headers = new Headers(context.request.headers);
  headers.delete("host");
  headers.delete("content-length");

  const method = context.request.method.toUpperCase();
  const init = { method, headers, redirect: "manual" };
  if (method !== "GET" && method !== "HEAD") {
    init.body = await context.request.arrayBuffer();
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  let upstream;
  try {
    upstream = await fetch(target.toString(), { ...init, signal: controller.signal });
  } catch {
    return jsonResponse(502, { error: "Service unavailable" });
  } finally {
    clearTimeout(timeout);
  }

  const responseHeaders = new Headers();
  for (const [name, value] of upstream.headers) {
    const lower = name.toLowerCase();
    if (lower === "set-cookie" || lower === "content-encoding" || lower === "content-length" || lower === "transfer-encoding" || lower === "connection") continue;
    responseHeaders.set(name, value);
  }
  let cookies;
  try { cookies = collectSetCookies(upstream.headers); }
  catch {
    if (context.env?.GOOGLE_OAUTH_DIAGNOSTICS === "true" && incoming.pathname === "/api/auth/google/callback") {
      console.info("Google OAuth proxy diagnostic", { outcome: "cookie_retrieval_failed" });
    }
    return jsonResponse(502, { error: "Service unavailable" });
  }
  let appendedCookieHeaders = 0;
  for (const cookie of cookies) {
    responseHeaders.append("set-cookie", cookie);
    appendedCookieHeaders += 1;
  }
  if (context.env?.GOOGLE_OAUTH_DIAGNOSTICS === "true" && incoming.pathname === "/api/auth/google/callback") {
    console.info("Google OAuth proxy diagnostic", {
      getAllAvailable: typeof upstream.headers.getAll === "function",
      getSetCookieAvailable: typeof upstream.headers.getSetCookie === "function",
      upstreamCookieHeaders: cookies.length,
      appendedCookieHeaders,
    });
  }

  const body = method === "HEAD" ? null : await upstream.arrayBuffer();
  return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
}

export { resolveBackendOrigin, collectSetCookies };
