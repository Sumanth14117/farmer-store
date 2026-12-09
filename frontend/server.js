import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const DIST = path.resolve(process.env.FRONTEND_DIST_DIR || path.join(HERE, "dist"));
const INDEX = path.join(DIST, "index.html");
const CONNECT_SRC = String(process.env.CSP_CONNECT_SRC || "").trim();
const IMG_SRC = String(process.env.CSP_IMG_SRC || "").trim();

const CONTENT_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".ico", "image/x-icon"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".ttf", "font/ttf"],
  [".txt", "text/plain; charset=utf-8"],
  [".webmanifest", "application/manifest+json"]
]);

function securityHeaders() {
  const connect = ["'self'", ...CONNECT_SRC.split(",").map((value) => value.trim()).filter(Boolean)].join(" ");
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    // Geolocation is opt-in per search on the nearby-farmers page. It is restricted to this
    // origin and never granted to embedded frames, camera or microphone.
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(self)",
    "Content-Security-Policy": [
      "default-src 'self'",
      ["img-src", "'self'", "data:", "blob:", "https://images.pexels.com", ...IMG_SRC.split(",").map((value) => value.trim()).filter(Boolean)].join(" "),
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self'",
      `connect-src ${connect}`,
      "font-src 'self' data:",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "object-src 'none'"
    ].join("; ")
  };
}

function hasFileExtension(pathname) {
  return path.extname(pathname) !== "";
}

async function resolveFile(pathname) {
  const candidate = path.resolve(DIST, `.${pathname}`);
  const relative = path.relative(DIST, candidate);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  try {
    const stats = await fsp.stat(candidate);
    if (stats.isFile()) return { file: candidate, stats };
  } catch {
    // Missing path: fall through to the SPA fallback or a 404 below.
  }
  if (hasFileExtension(pathname)) return null;
  try {
    const stats = await fsp.stat(INDEX);
    return stats.isFile() ? { file: INDEX, stats, fallback: true } : null;
  } catch {
    return null;
  }
}

function cacheControl(pathname, fallback) {
  // Revalidate the service worker and manifest so clients can pick up updates
  // instead of staying on a cached worker for the full asset lifetime.
  if (pathname === "/sw.js" || pathname === "/manifest.webmanifest") return "no-cache";
  if (fallback || pathname === "/" || pathname === "/index.html") return "no-cache";
  if (pathname.startsWith("/assets/")) return "public, max-age=31536000, immutable";
  return "public, max-age=3600";
}

async function handle(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { ...securityHeaders(), Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Method not allowed");
  }
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  } catch {
    res.writeHead(400, { ...securityHeaders(), "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Bad request");
  }
  if (pathname === "/healthz") {
    // Readiness, not just liveness: the build output must be present and readable.
    let ready = false;
    try {
      ready = (await fsp.stat(INDEX)).isFile();
    } catch {
      ready = false;
    }
    res.writeHead(ready ? 200 : 503, { ...securityHeaders(), "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(ready ? "ok" : "unavailable");
  }
  if (pathname.includes("\u0000")) {
    res.writeHead(400, { ...securityHeaders(), "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Bad request");
  }
  const resolved = await resolveFile(pathname);
  if (!resolved) {
    res.writeHead(404, { ...securityHeaders(), "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Not found");
  }
  const type = CONTENT_TYPES.get(path.extname(resolved.file).toLowerCase()) || "application/octet-stream";
  const etag = `"${resolved.stats.size}-${Math.floor(resolved.stats.mtimeMs)}"`;
  const headers = {
    ...securityHeaders(),
    "Content-Type": type,
    "Cache-Control": cacheControl(pathname, resolved.fallback),
    ETag: etag,
    "Last-Modified": resolved.stats.mtime.toUTCString()
  };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  res.writeHead(200, { ...headers, "Content-Length": resolved.stats.size });
  if (req.method === "HEAD") return res.end();
  const stream = fs.createReadStream(resolved.file);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

function createServer() {
  return http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { ...securityHeaders(), "Content-Type": "text/plain; charset=utf-8" });
      }
      res.end("Internal server error");
    });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (!fs.existsSync(INDEX)) {
    console.error("Frontend build output is missing. Run `npm run build` before starting the production server.");
    process.exit(1);
  }
  const server = createServer();
  server.listen(PORT, HOST, () => console.log(`Frontend listening on ${HOST}:${PORT}`));
  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

export { createServer, handle, securityHeaders };
