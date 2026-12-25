export const LOCAL_DEVELOPMENT_API_BASE = "http://127.0.0.1:4000/api";

// Resolves the API base URL at build time.
// - Development: defaults to the local backend, but only when running `vite dev`.
// - Production: a missing value means same-origin "/api", which is the documented
//   reverse-proxy deployment; a localhost development URL is never used implicitly.
// - Invalid values fail the build immediately instead of shipping a broken bundle.
export function resolveApiBase(configured, isProduction, allowAbsoluteInProduction = false) {
  const raw = typeof configured === "string" ? configured.trim() : "";
  if (!raw) return isProduction ? "/api" : LOCAL_DEVELOPMENT_API_BASE;
  if (/^localhost:4000/i.test(raw)) {
    throw new Error(`VITE_API_BASE_URL must include a scheme: ${raw}`);
  }
  if (raw.startsWith("/")) {
    if (raw.length < 2) throw new Error('VITE_API_BASE_URL must be an absolute path such as "/api" or an absolute http(s) URL.');
    return isProduction ? "/api" : raw.replace(/\/+$/, "");
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`VITE_API_BASE_URL must be an absolute http(s) URL or an absolute path starting with "/": ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`VITE_API_BASE_URL must use http or https: ${raw}`);
  }
  // Production auth cookies must stay first-party. The Pages Function proxy
  // serves /api on the frontend origin, so do not ship a cross-origin API base
  // unless an explicit E2E build opts in to an isolated absolute API origin.
  if (isProduction && !allowAbsoluteInProduction) return "/api";
  return raw.replace(/\/+$/, "");
}
