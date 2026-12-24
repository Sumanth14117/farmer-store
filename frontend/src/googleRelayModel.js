// Parse the OAuth relay fragment. The backend puts code and state in the URL
// fragment so they never appear in request URLs, CDN/proxy logs or caches.
export function parseRelayFragment(hash) {
  if (typeof hash !== "string" || !hash.startsWith("#")) return null;
  const params = new URLSearchParams(hash.slice(1));
  const state = params.get("state") || "";
  const code = params.get("code") || "";
  const error = params.get("error") || "";
  if (!state || (!code && !error)) return null;
  if (state.length > 4096 || code.length > 4096 || error.length > 256) return null;
  return { state, code, error };
}

// The relay always POSTs JSON to the same-origin /api callback. No OAuth value
// is placed in the request URL.
export function buildRelayCallbackEndpoint(apiBase = "/api") {
  const base = String(apiBase || "/api").replace(/\/+$/, "");
  return `${base}/auth/google/callback`;
}

export function buildRelayRequestBody(relay) {
  const body = { state: relay.state };
  if (relay.code) body.code = relay.code;
  if (relay.error) body.error = relay.error;
  return JSON.stringify(body);
}

export function safeRelayRedirect(value) {
  if (typeof value !== "string" || !value.startsWith("/")) return null;
  if (value.startsWith("//") || value.includes("\\")) return null;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  return value;
}
