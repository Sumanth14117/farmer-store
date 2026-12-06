"use strict";

// Reset password hashing is intentionally limited globally within this process.
// Requests are rejected immediately when all permits are in use; there is no
// unbounded waiting queue. The SQLite deployment is single-process, so this is a
// process-wide bound rather than a cross-process semaphore.
const DEFAULT_MAX_CONCURRENT = 2;
const MAX_CONCURRENT_LIMIT = 64;

function configuredMaxConcurrent() {
  const raw = process.env.PASSWORD_RESET_HASH_MAX_CONCURRENCY;
  if (raw === undefined || raw === "") return DEFAULT_MAX_CONCURRENT;
  if (!/^\d+$/.test(raw)) throw new Error("PASSWORD_RESET_HASH_MAX_CONCURRENCY must be a decimal integer between 1 and 64");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CONCURRENT_LIMIT) {
    throw new Error("PASSWORD_RESET_HASH_MAX_CONCURRENCY must be an integer between 1 and 64");
  }
  return value;
}

const maxConcurrent = configuredMaxConcurrent();
let active = 0;

function validateConfig() {
  const configured = configuredMaxConcurrent();
  if (configured !== maxConcurrent) throw new Error("PASSWORD_RESET_HASH_MAX_CONCURRENCY changed after startup; restart the process");
}

function tryAcquire() {
  if (active >= maxConcurrent) return null;
  active += 1;
  let released = false;
  return function release() {
    if (released) return;
    released = true;
    active = Math.max(0, active - 1);
  };
}

function stats() {
  return { active, maxConcurrent };
}

module.exports = { tryAcquire, validateConfig, stats, configuredMaxConcurrent };
