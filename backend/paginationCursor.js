"use strict";

const MAX_CURSOR_LENGTH = 512;

function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function isSafePositiveInteger(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decodeCursor(raw) {
  if (typeof raw !== "string" || !raw || raw.length > MAX_CURSOR_LENGTH) return null;
  // Reject non-canonical base64url input.
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  if (Buffer.from(raw, "base64url").toString("base64url") !== raw) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!isPlainObject(payload)) return null;
  if (!Object.prototype.hasOwnProperty.call(payload, "v") || payload.v !== 1) return null;
  if (typeof payload.k !== "string") return null;
  if (typeof payload.s !== "string") return null;
  if (!isSafePositiveInteger(payload.i)) return null;
  if (payload.k === "offers") {
    if (!isSafePositiveInteger(payload.p)) return null;
    if (Object.keys(payload).length !== 5) return null;
    return { k: "offers", s: payload.s, p: payload.p, i: payload.i };
  }
  if (payload.k === "unmatched") {
    if (typeof payload.f !== "string") return null;
    if (Object.keys(payload).length !== 5) return null;
    return { k: "unmatched", s: payload.s, f: payload.f, i: payload.i };
  }
  return null;
}

module.exports = { encodeCursor, decodeCursor, MAX_CURSOR_LENGTH };
