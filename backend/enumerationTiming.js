"use strict";

const DEFAULT_ENUMERATION_DELAY_MS = 50;
const MAX_ENUMERATION_DELAY_MS = 250;

function boundedEnumerationDelayMs(value = DEFAULT_ENUMERATION_DELAY_MS) {
  if (!Number.isSafeInteger(value) || value < 0) return DEFAULT_ENUMERATION_DELAY_MS;
  return Math.min(value, MAX_ENUMERATION_DELAY_MS);
}

function waitForEnumerationMitigation(value = DEFAULT_ENUMERATION_DELAY_MS, schedule = setTimeout) {
  const delayMs = boundedEnumerationDelayMs(value);
  return new Promise((resolve) => schedule(resolve, delayMs));
}

module.exports = {
  DEFAULT_ENUMERATION_DELAY_MS,
  MAX_ENUMERATION_DELAY_MS,
  boundedEnumerationDelayMs,
  waitForEnumerationMitigation,
};
