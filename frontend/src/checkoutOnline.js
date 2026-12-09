export const OFFLINE_CHECKOUT_ERROR = "You are offline. An order cannot be placed until the connection returns.";

// Shared guard for the checkout submit handler. It is independent of the
// disabled button so Enter-key and programmatic submissions are also blocked.
export function offlineCheckoutError(online) {
  return online ? "" : OFFLINE_CHECKOUT_ERROR;
}
