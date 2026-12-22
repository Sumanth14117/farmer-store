"use strict";

const REDACTED = "[redacted]";
const SENSITIVE_KEYS = new Set([
  "password", "secret", "token", "authorization", "cookie", "database_url", "databaseurl",
  "connectionstring", "jwt", "key", "private", "credential",
]);
const SENSITIVE_FRAGMENTS = [
  "password", "secret", "token", "authorization", "cookie", "databaseurl",
  "connectionstring", "jwt", "credential", "apikey", "accesskey", "privatekey",
];

function redactValue(key, value) {
  const normalized = String(key || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (SENSITIVE_KEYS.has(normalized) || normalized.endsWith("key") || SENSITIVE_FRAGMENTS.some((fragment) => normalized.includes(fragment))) {
    return REDACTED;
  }
  if (value && typeof value === "object") return redactObject(value);
  return value;
}

function redactObject(value) {
  if (Array.isArray(value)) return value.map((item) => redactObject(item));
  if (!value || typeof value !== "object") return value;
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    output[key] = redactValue(key, item);
  }
  return output;
}

function write(level, message, fields = {}) {
  const record = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...redactObject(fields),
  };
  const line = JSON.stringify(record);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

module.exports = {
  info: (message, fields) => write("info", message, fields),
  warn: (message, fields) => write("warn", message, fields),
  error: (message, fields) => write("error", message, fields),
  redact: redactObject,
};