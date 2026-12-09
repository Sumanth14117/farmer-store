// Session restoration rules shared by the app shell.
//
// A network failure is not an authentication decision. Only a 401/403 from the
// authentication API clears the session. When the backend cannot be reached,
// the last confirmed user summary is restored for a read-only offline view and
// marked "unverified".
import {
  getCurrentUser,
  getSessionGeneration,
  initializeSession,
  isAuthRejection,
  isForbiddenError,
  logoutUser,
  setAccessToken,
  setSessionTrust,
} from "./api.js";
import { clearAuthSummary, readAuthSummary, writeAuthSummary } from "./authSummary.js";
import { readAuthSignal } from "./authSignal.js";
import { safeLocalStorage } from "./offlineModel.js";
import { blockSessionRecovery, isSessionRecoveryBlocked } from "./sessionReset.js";

const defaultSession = { getCurrentUser, initializeSession, setAccessToken, setSessionTrust };

// Restore the session for a page load. Returns:
//   { status: "verified", user }      server confirmed the session
//   { status: "unverified", user }    backend unreachable, cached summary used
//   { status: "anonymous" }           no session, or the server rejected it
export async function restoreSession({ storage = safeLocalStorage(), session = defaultSession } = {}) {
  // A session that ended in this tab must not come back through the refresh cookie.
  if (isSessionRecoveryBlocked()) return { status: "anonymous" };
  // A sign-out marker survives a reload. Until an explicit new sign-in removes
  // it, this browser stays signed out: no /auth/refresh and no /auth/me.
  if (readAuthSignal(storage)) {
    clearAuthSummary(storage);
    session.setSessionTrust("anonymous");
    blockSessionRecovery();
    return { status: "anonymous" };
  }
  const generation = getSessionGeneration();
  const data = await session.initializeSession();
  // A sign-out or a newer sign-in happened while the server was busy. Drop
  // this result: it belongs to a session that no longer exists.
  if (generation !== getSessionGeneration()) return { status: "unchanged" };

  if (data?.unavailable) {
    const cached = readAuthSummary(storage);
    if (cached) {
      session.setSessionTrust("unverified");
      return { status: "unverified", user: cached };
    }
    session.setSessionTrust("anonymous");
    return { status: "anonymous" };
  }

  if (!data) {
    // The authentication API answered and the session is gone.
    clearAuthSummary(storage);
    session.setSessionTrust("anonymous");
    return { status: "anonymous" };
  }

  session.setAccessToken(data.accessToken, { broadcast: false });
  session.setSessionTrust("verified");
  if (data.user) writeAuthSummary(storage, data.user);

  try {
    const me = await session.getCurrentUser();
    if (generation !== getSessionGeneration()) return { status: "unchanged" };
    writeAuthSummary(storage, me.user);
    return { status: "verified", user: me.user };
  } catch (error) {
    if (generation !== getSessionGeneration()) return { status: "unchanged" };
    if (isAuthRejection(error)) {
      clearAuthSummary(storage);
      session.setSessionTrust("anonymous");
      return { status: "anonymous" };
    }
    // The token was just issued, so keep the user and the verified token even
    // when the profile request cannot be completed.
    return { status: "verified", user: data.user || null };
  }
}

// Re-check the session without rotating tokens (window focus, another tab).
//   { status: "verified", user }
//   { status: "unverified", user }    backend unreachable, cached summary used
//   { status: "anonymous" }           the server rejected the session
//   { status: "unreachable" }         backend unreachable and no summary exists
export async function revalidateSession({ storage = safeLocalStorage(), session = defaultSession } = {}) {
  if (isSessionRecoveryBlocked()) return { status: "anonymous" };
  const generation = getSessionGeneration();
  try {
    const me = await session.getCurrentUser();
    if (generation !== getSessionGeneration()) return { status: "unchanged" };
    writeAuthSummary(storage, me.user);
    session.setSessionTrust("verified");
    return { status: "verified", user: me.user };
  } catch (error) {
    if (generation !== getSessionGeneration()) return { status: "unchanged" };
    if (isAuthRejection(error)) {
      clearAuthSummary(storage);
      session.setSessionTrust("anonymous");
      return { status: "anonymous" };
    }
    // The server accepted the session and refused one request. Do not downgrade
    // a verified session to the read-only offline identity.
    if (isForbiddenError(error)) {
      const cached = readAuthSummary(storage);
      if (!cached) return { status: "unchanged" };
      session.setSessionTrust("verified");
      return { status: "verified", user: cached };
    }
    const cached = readAuthSummary(storage);
    if (cached) {
      session.setSessionTrust("unverified");
      return { status: "unverified", user: cached };
    }
    return { status: "unreachable" };
  }
}

// Explicit sign-out. The local identity is always removed, even offline.
export async function endSession({ storage = safeLocalStorage(), session = defaultSession, signOut = logoutUser } = {}) {
  try {
    await signOut();
  } catch {
    // Local sign-out must work when the server cannot be reached.
  } finally {
    clearAuthSummary(storage);
    session.setSessionTrust("anonymous");
    blockSessionRecovery();
  }
}
