// Google sign-in status for the login and sign-up pages.
//
// "disabled" means the server answered that Google OAuth is not configured.
// "offline" means the browser itself has no network connection.
// "unreachable" means the browser is online but the Farmer Store server did not
// answer, so the page must not claim that Google sign-in is unavailable and must
// not claim that the internet is down.
import { isUnavailableError } from "./api.js";

export const GOOGLE_CHECKING = "checking";
export const GOOGLE_ENABLED = "enabled";
export const GOOGLE_DISABLED = "disabled";
export const GOOGLE_OFFLINE = "offline";
export const GOOGLE_UNREACHABLE = "unreachable";

export function googleStatusFromResult(result) {
  return result?.enabled === true ? GOOGLE_ENABLED : GOOGLE_DISABLED;
}

// The browser online flag is the only reliable sign that the internet is down.
// Any other failure is a server problem: a stopped backend, a refused origin
// (CORS) or a server error. The old code called all of these "needs a
// connection", which was misleading.
export function googleStatusFromError(error, { online = true } = {}) {
  if (!isUnavailableError(error)) return GOOGLE_DISABLED;
  return online ? GOOGLE_UNREACHABLE : GOOGLE_OFFLINE;
}

export function isBrowserOnline() {
  return typeof navigator === "undefined" ? true : navigator.onLine !== false;
}

export function googleStatusLabel(status) {
  if (status === GOOGLE_ENABLED) return "Continue with Google";
  if (status === GOOGLE_CHECKING) return "Checking Google sign-in…";
  if (status === GOOGLE_OFFLINE) return "Google sign-in needs a connection";
  if (status === GOOGLE_UNREACHABLE) return "Google sign-in is not reachable";
  return "Google sign-in unavailable";
}

export function googleStatusHelp(status) {
  if (status === GOOGLE_OFFLINE) return "You are offline. Connect to the internet to use Google sign-in.";
  if (status === GOOGLE_UNREACHABLE) return "The Farmer Store server did not answer. Make sure the backend is running and allows this page's address, then reload.";
  return "";
}
