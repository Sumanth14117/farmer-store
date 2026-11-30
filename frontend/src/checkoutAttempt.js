export const CHECKOUT_ATTEMPT_STORAGE_KEY = "farmer-store:pending-checkout-key";

const KEY_PATTERN = /^[A-Za-z0-9_-]{8,100}$/;

export function getOrCreateCheckoutAttempt(storage, createKey = () => globalThis.crypto?.randomUUID?.() || `order-${Date.now()}-${Math.random().toString(36).slice(2)}`) {
  try {
    const target = storage ?? globalThis.localStorage;
    const existing = target.getItem(CHECKOUT_ATTEMPT_STORAGE_KEY);
    if (existing && KEY_PATTERN.test(existing)) return existing;
    const key = createKey();
    if (!KEY_PATTERN.test(key)) throw new Error("Invalid checkout attempt key");
    target.setItem(CHECKOUT_ATTEMPT_STORAGE_KEY, key);
    return key;
  } catch {
    throw new Error("This browser could not save the checkout attempt. Enable browser storage and try again.");
  }
}

export function clearCheckoutAttempt(storage) {
  try {
    (storage ?? globalThis.localStorage).removeItem(CHECKOUT_ATTEMPT_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function isDefinitiveCheckoutFailure(error) {
  return Number.isInteger(error?.status) && error.status >= 400 && error.status < 500;
}
