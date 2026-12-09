// Clears every trace of a session in this tab after a sign-out or an expiry.
//
// The API token is dropped with broadcast disabled, so this tab does not write
// another cross-tab signal. Silent recovery is blocked too: without this, a
// later focus could use the shared refresh cookie to sign the tab back in after
// the user ended the session.
import { clearAccessToken } from "./api.js";
import { clearAuthSummary } from "./authSummary.js";
import { safeLocalStorage } from "./offlineModel.js";

let recoveryBlocked = false;

export function blockSessionRecovery() {
  recoveryBlocked = true;
}

export function allowSessionRecovery() {
  recoveryBlocked = false;
}

export function isSessionRecoveryBlocked() {
  return recoveryBlocked;
}

export function resetTabSession({ storage = safeLocalStorage(), session = { clearAccessToken } } = {}) {
  session.clearAccessToken({ broadcast: false });
  clearAuthSummary(storage);
  blockSessionRecovery();
}
