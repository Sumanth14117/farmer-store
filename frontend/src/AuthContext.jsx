import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getSessionGeneration, getSessionTrust, setAccessToken } from "./api";
import { isLogoutSignalEvent } from "./authSignal";
import { createAuthGuard } from "./authSequence";
import { writeAuthSummary } from "./authSummary";
import { safeLocalStorage } from "./offlineModel";
import { allowSessionRecovery, resetTabSession } from "./sessionReset";
import { endSession, revalidateSession, restoreSession } from "./sessionRestore";
import { AuthContext } from "./authContext";

// OAuth completion pages establish their own session. AuthProvider must not
// restore or refresh an older session while that flow is in progress.
function isOAuthCompletionRoute() {
  try {
    const path = typeof window !== "undefined" ? window.location?.pathname : "";
    return path === "/auth/google-relay" || path === "/auth/callback";
  } catch {
    return false;
  }
}

function safelyRemoveStoredItem(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // Authentication and logout must continue when browser storage is unavailable.
  }
}

export function AuthProvider({
  children
}) {
  const [user, setUser] = useState(null),
    [unverified, setUnverified] = useState(false),
    [loading, setLoading] = useState(() => !isOAuthCompletionRoute());
  const guardRef = useRef(null);
  if (!guardRef.current) guardRef.current = createAuthGuard();
  // Number of restores in flight. Focus revalidation waits while a restore runs.
  const restoring = useRef(0);
  useEffect(() => {
    let active = true;
    safelyRemoveStoredItem("token");
    const sequence = guardRef.current;

    // A network failure is not a sign-out. "unreachable" keeps the current
    // identity; only "anonymous" (a server rejection) clears it.
    const apply = result => {
      if (!active) return;
      if (result.status === "unreachable" || result.status === "unchanged") {
        setLoading(false);
        return;
      }
      setUnverified(result.status === "unverified");
      setUser(result.user || null);
      setLoading(false);
    };
    const restore = () => {
      if (isOAuthCompletionRoute()) return Promise.resolve();
      const ticket = sequence.begin();
      restoring.current += 1;
      return restoreSession().then(result => {
        // A newer restore, sign-in, sign-out or expiry makes this result stale.
        if (sequence.isCurrent(ticket)) apply(result);
      }).catch(() => {
        if (sequence.isCurrent(ticket) && active) setLoading(false);
      }).finally(() => {
        restoring.current = Math.max(0, restoring.current - 1);
      });
    };
    // Re-check the session without racing the initial restore.
    const revalidate = () => {
      if (isOAuthCompletionRoute() || restoring.current > 0) return;
      const ticket = sequence.begin();
      revalidateSession().then(result => {
        if (sequence.isCurrent(ticket)) apply(result);
      }).catch(() => {});
    };
    restore();
    const expire = () => {
      if (!active) return;
      sequence.invalidate();
      // Drop the module token too. A later focus must not send it and restore
      // the session that another tab just ended.
      resetTabSession();
      setUnverified(false);
      setUser(null);
      setLoading(false);
    };
    // Storage fallback: a sign-out or expiry in another tab clears this tab.
    const onStorage = event => {
      if (isLogoutSignalEvent(event)) expire();
    };
    const renewed = () => revalidate();
    // Connectivity returned: revalidate the session and restore the identity.
    const online = () => restore();
    // A refresh can be rejected for a non-expiry reason such as CSRF. The token
    // is already cleared by the API layer; keep React state in sync without
    // treating it as a confirmed cross-tab expiry.
    const refreshRejected = () => {
      if (!active) return;
      sequence.invalidate();
      setUnverified(false);
      setUser(null);
      setLoading(false);
    };
    window.addEventListener("auth:expired", expire);
    window.addEventListener("auth:refresh-rejected", refreshRejected);
    window.addEventListener("auth:renewed", renewed);
    window.addEventListener("focus", renewed);
    window.addEventListener("online", online);
    window.addEventListener("storage", onStorage);
    return () => {
      active = false;
      window.removeEventListener("auth:expired", expire);
      window.removeEventListener("auth:refresh-rejected", refreshRejected);
      window.removeEventListener("auth:renewed", renewed);
      window.removeEventListener("focus", renewed);
      window.removeEventListener("online", online);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  const login = useCallback((token, nextUser) => {
    // Invalidate a pending restore/revalidation so it cannot overwrite this login.
    guardRef.current.invalidate();
    // A real sign-in ends any blocked recovery from an earlier sign-out.
    allowSessionRecovery();
    setAccessToken(token);
    writeAuthSummary(safeLocalStorage(), nextUser);
    setUnverified(false);
    setUser(nextUser);
    setLoading(false);
  }, []);
  const logout = useCallback(async () => {
    // A pending /auth/me must not restore the user after an explicit sign-out.
    const generation = getSessionGeneration();
    guardRef.current.invalidate();
    try {
      await endSession();
    } finally {
      // A sign-in that completed while this logout was in flight owns the UI
      // now. Its state must not be overwritten or blocked by the old logout.
      const newerSignIn = generation !== getSessionGeneration() && getSessionTrust() === "verified";
      if (newerSignIn) allowSessionRecovery();
      else {
        // Per-account cart keys keep this user's cart for a later sign-in and
        // switch the UI to the guest cart now.
        setUnverified(false);
        setUser(null);
      }
    }
  }, []);
  const value = useMemo(() => ({
    user,
    loading,
    unverified,
    login,
    logout,
    setUser,
    setUnverified
  }), [user, loading, unverified, login, logout]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
