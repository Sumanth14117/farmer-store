// Google sign-in status for the login and sign-up pages.
//
// "disabled" means the server answered that Google OAuth is not configured.
// "unreachable" means the status endpoint could not be reached at all, so the
// page must not claim that Google sign-in is unavailable.
import { isUnavailableError } from "./api.js";

export const GOOGLE_CHECKING = "checking";
export const GOOGLE_ENABLED = "enabled";
export const GOOGLE_DISABLED = "disabled";
export const GOOGLE_UNREACHABLE = "unreachable";

export function googleStatusFromResult(result) {
  return result?.enabled === true ? GOOGLE_ENABLED : GOOGLE_DISABLED;
}

export function googleStatusFromError(error) {
  return isUnavailableError(error) ? GOOGLE_UNREACHABLE : GOOGLE_DISABLED;
}

export function googleStatusLabel(status) {
  if (status === GOOGLE_ENABLED) return "Continue with Google";
  if (status === GOOGLE_CHECKING) return "Checking Google sign-in…";
  if (status === GOOGLE_UNREACHABLE) return "Google sign-in needs a connection";
  return "Google sign-in unavailable";
}

export function googleStatusHelp(status) {
  if (status !== GOOGLE_UNREACHABLE) return "";
  return "Connect to the internet to use Google sign-in.";
}
