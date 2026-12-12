"use strict";

// M22.1 push endpoint security. A push endpoint is a URL that the server will
// contact with an HTTP POST, so it is an SSRF sink. The rules below are
// deliberately strict: only known browser push services, HTTPS with no
// non-default port, no credentials, no fragments, no IP literals and only public
// DNS answers. An explicitly written `:443` is accepted because the WHATWG URL
// parser removes the default port during normalisation.
//
// Registration validates the endpoint (including DNS). Delivery validates the
// stored endpoint again and the outbound connection performs its own guarded
// DNS lookup, so a hostname that changes its answer between validation and
// connection (DNS rebinding) is rejected at connect time.

const dns = require("node:dns");
const https = require("node:https");
const net = require("node:net");

// Hostnames owned by the browser push services. A subdomain is accepted only
// when the full registrable suffix is listed here; `evil-fcm.googleapis.com`
// does not match `fcm.googleapis.com` because the comparison uses a dot
// boundary.
const PROVIDER_HOSTS = Object.freeze([
  "fcm.googleapis.com", // Chrome, Edge (Chromium), Brave, Opera
  "push.services.mozilla.com", // Firefox (updates.push.services.mozilla.com)
  "notify.windows.com", // Windows Push Notification Service
  "push.apple.com", // Safari (web.push.apple.com)
]);

const MAX_ENDPOINT_LENGTH = 2048;
const MIN_ENDPOINT_LENGTH = 20;
const MAX_PATH_LENGTH = 1024;

function endpointError(code, message) {
  return Object.assign(new Error(message), { code });
}

const BLOCKED_V4 = Object.freeze([
  [0x00000000, 8], // "this network"
  [0x0a000000, 8], // 10.0.0.0/8 private
  [0x64400000, 10], // 100.64.0.0/10 carrier-grade NAT
  [0x7f000000, 8], // loopback
  [0xa9fe0000, 16], // link-local
  [0xac100000, 12], // 172.16.0.0/12 private
  [0xc0000000, 24], // 192.0.0.0/24 IETF
  [0xc0000200, 24], // 192.0.2.0/24 TEST-NET-1
  [0xc0a80000, 16], // 192.168.0.0/16 private
  [0xc6120000, 15], // 198.18.0.0/15 benchmarking
  [0xc6336400, 24], // 198.51.100.0/24 TEST-NET-2
  [0xcb007100, 24], // 203.0.113.0/24 TEST-NET-3
  [0xe0000000, 4], // multicast
  [0xf0000000, 4], // reserved
  [0xffffffff, 32], // broadcast
]);

function ipv4ToInt(address) {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const number = Number(part);
    if (number > 255) return null;
    value = (value * 256) + number;
  }
  return value >>> 0;
}

function expandIpv6(address) {
  let text = String(address).toLowerCase();
  if (text.includes("%")) return null; // zone identifiers are never global
  if (text.includes(".")) {
    const lastColon = text.lastIndexOf(":");
    const embedded = text.slice(lastColon + 1);
    if (!net.isIPv4(embedded)) return null;
    const groups = embedded.split(".").map((part) => Number(part).toString(16).padStart(2, "0"));
    text = `${text.slice(0, lastColon + 1)}${groups[0]}${groups[1]}:${groups[2]}${groups[3]}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 && missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.length !== 8) return null;
  const parsed = groups.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
  return parsed.some((value) => Number.isNaN(value)) ? null : parsed;
}

function isPublicIpv4(address) {
  const value = ipv4ToInt(address);
  if (value === null) return false;
  return !BLOCKED_V4.some(([base, prefix]) => {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (value & mask) === (base & mask);
  });
}

function isPublicIpv6(address) {
  const groups = expandIpv6(address);
  if (!groups) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const mapped = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff;
  if (mapped) {
    const embedded = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
    return isPublicIpv4(embedded);
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0) return false; // ::
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return false; // ::1
  // NAT64 and well-known translation prefixes can map private IPv4 space.
  if (g0 === 0x64 && g1 === 0xff9b) return false;
  if ((g0 & 0xfe00) === 0xfe80) return false; // link-local
  if ((g0 & 0xfe00) === 0xfc00) return false; // unique local
  if ((g0 & 0xff00) === 0xff00) return false; // multicast
  if ((g0 & 0xe000) !== 0x2000) return false; // only global unicast 2000::/3
  if (g0 === 0x2001 && (g1 === 0x0db8 || g1 === 0x0000 || (g1 & 0xfff0) === 0x0020)) return false; // doc, Teredo, ORCHID
  if (g0 === 0x2002) return false; // 6to4 embeds an IPv4 address
  return true;
}

function isPublicAddress(address) {
  const value = String(address || "").trim();
  const family = net.isIP(value.replace(/^\[|\]$/g, ""));
  if (family === 4) return isPublicIpv4(value);
  if (family === 6) return isPublicIpv6(value);
  return false;
}

const BLOCKED_HOST_SUFFIXES = Object.freeze([
  "localhost",
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".test",
  ".invalid",
  ".example",
]);

function hostAllowed(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!host || host.length > 253) return false;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) return false;
  return PROVIDER_HOSTS.some((provider) => host === provider || host.endsWith(`.${provider}`));
}

function hostBlockedReason(hostname) {
  const host = String(hostname || "").toLowerCase();
  return BLOCKED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(suffix.startsWith(".") ? suffix : `.${suffix}`));
}

// Synchronous structural validation. It is safe to call on every delivery
// because it performs no I/O.
function inspectPushEndpoint(endpoint) {
  if (typeof endpoint !== "string") throw endpointError("PUSH_ENDPOINT_INVALID", "The push endpoint is invalid");
  const value = endpoint.trim();
  if (value.length < MIN_ENDPOINT_LENGTH || value.length > MAX_ENDPOINT_LENGTH) {
    throw endpointError("PUSH_ENDPOINT_INVALID", "The push endpoint is invalid");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw endpointError("PUSH_ENDPOINT_INVALID", "The push endpoint is invalid");
  }
  if (url.protocol !== "https:") throw endpointError("PUSH_ENDPOINT_INSECURE", "The push endpoint must use HTTPS");
  if (url.username || url.password) throw endpointError("PUSH_ENDPOINT_CREDENTIALS", "The push endpoint must not contain credentials");
  if (url.hash) throw endpointError("PUSH_ENDPOINT_FRAGMENT", "The push endpoint must not contain a fragment");
  // The URL parser already removed `:443`, so any port left here is non-default.
  if (url.port) throw endpointError("PUSH_ENDPOINT_PORT", "The push endpoint must not use a non-default port");
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname) throw endpointError("PUSH_ENDPOINT_INVALID", "The push endpoint is invalid");
  if (net.isIP(hostname)) throw endpointError("PUSH_ENDPOINT_IP_LITERAL", "An IP address is not a supported push endpoint");
  if (hostBlockedReason(hostname)) throw endpointError("PUSH_ENDPOINT_LOCAL", "A local address is not a supported push endpoint");
  if (!hostAllowed(hostname)) throw endpointError("PUSH_ENDPOINT_HOST_NOT_ALLOWED", "The push endpoint is not a supported push service");
  if (url.pathname.length < 2 || url.pathname.length > MAX_PATH_LENGTH) {
    throw endpointError("PUSH_ENDPOINT_INVALID", "The push endpoint is invalid");
  }
  if (/[\s\u0000-\u001f\u007f]/.test(`${url.pathname}${url.search}`)) {
    throw endpointError("PUSH_ENDPOINT_INVALID", "The push endpoint is invalid");
  }
  // The string form is what is stored and hashed, so it must round-trip.
  return { endpoint: url.href, hostname, pathname: url.pathname };
}

function assertAllowedHostname(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (!host || net.isIP(host)) throw endpointError("PUSH_ENDPOINT_IP_LITERAL", "An IP address is not a supported push endpoint");
  if (hostBlockedReason(host)) throw endpointError("PUSH_ENDPOINT_LOCAL", "A local address is not a supported push endpoint");
  if (!hostAllowed(host)) throw endpointError("PUSH_ENDPOINT_HOST_NOT_ALLOWED", "The push endpoint is not a supported push service");
  return host;
}

function defaultResolver(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

let activeResolver = defaultResolver;

// Test seam. It only replaces how addresses are looked up; every rule above and
// below still applies. Tests never perform real network requests.
function setPushEndpointResolver(resolver) {
  activeResolver = typeof resolver === "function" ? resolver : defaultResolver;
}

function resetPushEndpointResolver() {
  activeResolver = defaultResolver;
}

function normalizeAnswers(raw) {
  const list = Array.isArray(raw) ? raw : [raw];
  const answers = [];
  for (const entry of list) {
    const address = typeof entry === "string" ? entry : entry?.address;
    const family = typeof entry === "string" ? net.isIP(entry) : Number(entry?.family) || net.isIP(String(address));
    if (!address || !family) continue;
    answers.push({ address: String(address), family });
  }
  return answers;
}

async function resolvePublicAddresses(hostname, { resolve = activeResolver, all = true } = {}) {
  let raw;
  try {
    raw = await resolve(hostname, { all: true, verbatim: true });
  } catch {
    throw endpointError("PUSH_ENDPOINT_DNS", "The push endpoint hostname could not be resolved");
  }
  const answers = normalizeAnswers(raw);
  if (!answers.length) throw endpointError("PUSH_ENDPOINT_DNS_EMPTY", "The push endpoint hostname has no address");
  // Mixed public/private answers are rejected as a whole. Keeping only the
  // public answer would let an attacker race the private one.
  for (const answer of answers) {
    if (!isPublicAddress(answer.address)) {
      throw endpointError("PUSH_ENDPOINT_PRIVATE_ADDRESS", "The push endpoint resolves to a non-public address");
    }
  }
  return all ? answers : [answers[0]];
}

async function validatePushEndpoint(endpoint, options = {}) {
  const inspected = inspectPushEndpoint(endpoint);
  const addresses = await resolvePublicAddresses(inspected.hostname, options);
  return { ...inspected, addresses };
}

// The lookup used by the outbound socket. Node connects to the address this
// function returns, so validation and connection use the same DNS answer.
function createGuardedLookup({ resolve = activeResolver } = {}) {
  return (hostname, lookupOptions, done) => {
    resolvePublicAddresses(hostname, { resolve, all: Boolean(lookupOptions?.all) })
      .then((answers) => {
        if (lookupOptions?.all) done(null, answers);
        else done(null, answers[0].address, answers[0].family);
      })
      .catch((error) => done(error));
  };
}

// An HTTPS agent whose socket creation validates the hostname and repeats the
// DNS check. A second DNS answer cannot be substituted after validation.
function createGuardedPushAgent({ resolve = activeResolver } = {}) {
  const agent = new https.Agent({ keepAlive: false, maxSockets: 8 });
  const lookup = createGuardedLookup({ resolve });
  agent.createConnection = function createConnection(options, callback) {
    let hostname;
    try {
      hostname = assertAllowedHostname(options.host || options.hostname);
    } catch (error) {
      process.nextTick(() => callback(error));
      return undefined;
    }
    options.lookup = lookup;
    options.servername = options.servername || hostname;
    return https.Agent.prototype.createConnection.call(this, options, callback);
  };
  return agent;
}

module.exports = {
  MAX_ENDPOINT_LENGTH,
  MIN_ENDPOINT_LENGTH,
  PROVIDER_HOSTS,
  assertAllowedHostname,
  createGuardedLookup,
  createGuardedPushAgent,
  hostAllowed,
  inspectPushEndpoint,
  isPublicAddress,
  isPublicIpv4,
  isPublicIpv6,
  resetPushEndpointResolver,
  resolvePublicAddresses,
  setPushEndpointResolver,
  validatePushEndpoint,
};
