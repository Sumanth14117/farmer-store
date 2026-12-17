const ERROR_MESSAGES = {
  invalid_state: "Google sign-in could not be completed because the sign-in request was not valid. Please try again.",
  expired_flow: "Google sign-in took too long or was already used. Please try again.",
  access_denied: "Google sign-in was cancelled. You can try again whenever you are ready.",
  google_authorization_failed: "Google did not complete the sign-in request. Please try again.",
  identity_verification_failed: "Google could not verify that email address. Please try again.",
  link_from_account_settings: "An account already uses that email. Sign in and link Google from your profile.",
  account_suspended: "This account is suspended and cannot sign in. Contact support for help.",
  session_expired: "Your session expired before Google account linking finished. Sign in and try again.",
  account_already_linked: "That Google account is already linked to another account.",
  google_signin_failed: "Google sign-in could not be completed. Please try again.",
};

export function authCallbackErrorMessage(error) {
  return ERROR_MESSAGES[error] || "Google sign-in could not be completed. Please try again.";
}

// Only internal destinations are allowed, and never the callback route itself,
// so a failed or repeated callback cannot start a redirect loop.
export function safeCallbackReturnTo(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/store";
  if (value === "/auth/callback" || value.startsWith("/auth/callback?") || value.startsWith("/auth/callback/") || value.startsWith("/auth/callback#")) return "/store";
  return value;
}
