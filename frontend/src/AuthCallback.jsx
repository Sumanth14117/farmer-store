import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { clearAccessToken, initializeSession } from "./api";
import { useAuth } from "./useAuth";
import { authCallbackErrorMessage, safeCallbackReturnTo } from "./oauthCallbackModel";
import { forgetReturnTo, readRememberedReturnTo, resolvePostLoginDestination } from "./returnTo";

export default function AuthCallback() {
  const [params] = useSearchParams();
  const error = params.get("error");
  const linked = params.get("linked");
  const rawReturnTo = params.get("returnTo");
  const storedReturnTo = readRememberedReturnTo();
  const returnTo = safeCallbackReturnTo(rawReturnTo || storedReturnTo, "");
  const initial = error ? authCallbackErrorMessage(error) : linked ? "Google account linked. Sign in again to continue." : "Completing your Google sign-in...";
  const [message, setMessage] = useState(initial);
  const [failed, setFailed] = useState(Boolean(error));
  const navigate = useNavigate();
  const auth = useAuth();
  const login = auth?.login;
  const setUser = auth?.setUser;
  const setUnverified = auth?.setUnverified;
  const clearAuthState = useCallback(() => {
    if (typeof setUser === "function") setUser(null);
    if (typeof setUnverified === "function") setUnverified(false);
  }, [setUser, setUnverified]);

  useEffect(() => {
    let active = true;
    // An error callback shows its message immediately and never restores a session.
    // Clear any stale post-login destination so it cannot affect a later sign-in.
    if (error) { forgetReturnTo(); clearAuthState(); return; }
    if (linked) {
      forgetReturnTo();
      clearAccessToken();
      clearAuthState();
      const timer = setTimeout(() => navigate("/login", { replace: true }), 1000);
      return () => clearTimeout(timer);
    }
    // The google=success query parameter is never proof of sign-in. Only a
    // backend-confirmed session from the refresh endpoint can set the user.
    initializeSession().then((data) => {
      if (!active) return;
      if (data && !data.unavailable && data.accessToken && data.user) {
        forgetReturnTo();
        login(data.accessToken, data.user);
        navigate(resolvePostLoginDestination(data.user, returnTo), { replace: true });
      } else {
        forgetReturnTo();
        clearAuthState();
        setFailed(true);
        setMessage(data?.unavailable
          ? "The sign-in service could not be reached. Please try again."
          : "No valid sign-in session was returned. Please try again.");
      }
    }).catch(() => {
      if (!active) return;
      forgetReturnTo();
      clearAuthState();
      setFailed(true);
      setMessage("Google sign-in could not be completed. Please try again.");
    });
    return () => { active = false; };
  }, [error, linked, navigate, login, returnTo, clearAuthState]);

  const shownMessage = error ? authCallbackErrorMessage(error) : message;
  const shownFailed = Boolean(error) || failed;

  return (
    <main className="page-state" role={shownFailed ? "alert" : "status"} data-oauth-callback={shownFailed ? "error" : "loading"}>
      <p>{shownMessage}</p>
      {shownFailed && <p><Link to="/login">Return to sign in</Link></p>}
    </main>
  );
}
