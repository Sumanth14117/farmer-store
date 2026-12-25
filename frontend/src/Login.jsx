import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { getGoogleStatus, loginUser, startGoogleLogin, verifyMfaLogin } from "./api";
import { useAuth } from "./useAuth";
import { googleStatusFromError, googleStatusFromResult, googleStatusHelp, googleStatusLabel, isBrowserOnline } from "./googleStatusModel.js";
import ThemeSelector from "./ThemeSelector";
import OtpForm from "./components/OtpForm";
import MfaCodeInput from "./components/MfaCodeInput";
import AuthExperience, { GoogleMark } from "./AuthExperience";
import AuthPasswordField from "./AuthPasswordField";
import { explicitReturnTo, forgetReturnTo, readRememberedReturnTo, rememberReturnTo, resolvePostLoginDestination } from "./returnTo";
import "./Login.css";

export default function Login() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [googleStatus, setGoogleStatus] = useState("checking");
  const [mfaChallenge, setMfaChallenge] = useState(null);
  const [mfaCode, setMfaCode] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [unverified, setUnverified] = useState(null);
  const [mfaReturnTo, setMfaReturnTo] = useState("");
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const { login } = useAuth();
  const [notice, setNotice] = useState(() => (typeof location.state?.message === "string" ? location.state.message : ""));
  const returnTo = explicitReturnTo(searchParams.get("returnTo"));

  useEffect(() => {
    let active = true;
    const checkGoogle = () => {
      getGoogleStatus()
        .then((result) => active && setGoogleStatus(googleStatusFromResult(result)))
        .catch((error) => active && setGoogleStatus(googleStatusFromError(error, { online: isBrowserOnline() })));
    };
    checkGoogle();
    // A connection that comes back must re-check the server, not leave the
    // button showing a stale offline message.
    window.addEventListener("online", checkGoogle);
    return () => {
      active = false;
      window.removeEventListener("online", checkGoogle);
    };
  }, []);

  useEffect(() => {
    const match = window.location.hash.match(/(?:^#|&)mfa_challenge=([^&]+)/);
    if (!match) return;
    setMfaReturnTo(readRememberedReturnTo());
    setMfaChallenge(decodeURIComponent(match[1]));
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }, []);

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    setMessage("");
    setNotice("");
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) { setMessage("Enter a valid email address."); return; }
    if (!password) { setMessage("Enter your password."); return; }
    setBusy(true);
    try {
      const result = await loginUser({ email: trimmedEmail, password });
      if (result.mfaRequired) {
        setMfaChallenge(result.challengeToken);
        return;
      }
      forgetReturnTo();
      login(result.accessToken, result.user);
      navigate(resolvePostLoginDestination(result.user, returnTo), { replace: true });
    } catch (error) {
      if (error.status === 403 && error.data?.otpRequired) {
        setUnverified({ email: error.data.email || email, expiresAt: error.data.expiresAt, resendAfterSeconds: error.data.resendAfterSeconds });
        return;
      }
      setMessage(error.message || "Unable to sign in");
    } finally {
      setBusy(false);
    }
  }

  async function submitMfa(event) {
    event.preventDefault();
    if (busy) return;
    setMessage("");
    setNotice("");
    setBusy(true);
    try {
      const body = { challengeToken: mfaChallenge };
      if (useRecovery) body.recoveryCode = mfaCode;
      else body.code = mfaCode;
      const result = await verifyMfaLogin(body);
      forgetReturnTo();
      login(result.accessToken, result.user);
      navigate(resolvePostLoginDestination(result.user, returnTo || mfaReturnTo), { replace: true });
    } catch (error) {
      setMessage(error.message || "Invalid code");
    } finally {
      setBusy(false);
    }
  }

  async function googleLogin() {
    if (busy) return;
    setBusy(true);
    setMessage("");
    setNotice("");
    rememberReturnTo(returnTo);
    try {
      await startGoogleLogin();
    } catch (error) {
      forgetReturnTo();
      setMessage(error.message || "Google sign-in is unavailable");
      setBusy(false);
    }
  }

  if (mfaChallenge) {
    return (
      <AuthExperience variant="login">
        <ThemeSelector className="theme-control--auth" />
        <form className="auth-card auth-flow-card" onSubmit={submitMfa}>
          <p className="auth-kicker">Account protection</p>
          <h1>Verify it’s you</h1>
          <p className="subtitle">Enter a code from your authenticator app to finish signing in.</p>
          {useRecovery ? (
            <label htmlFor="mfa-code">Recovery code
              <input id="mfa-code" value={mfaCode} onChange={(event) => setMfaCode(event.target.value)} autoComplete="one-time-code" required />
            </label>
          ) : (
            <div className="mfa-code-field">
              <span className="mfa-code-label" id="mfa-code-label">Authenticator code</span>
              <MfaCodeInput onChange={setMfaCode} disabled={busy} invalid={!!message} />
              <p id="mfa-code-help" className="otp-help">Enter the six-digit code from your authenticator app.</p>
            </div>
          )}
          <button className="auth-primary" type="submit" disabled={busy || (!useRecovery && mfaCode.replace(/\D/g, "").length !== 6) || (useRecovery && !mfaCode.trim())} aria-busy={busy}>
            {busy && <span className="auth-spinner" aria-hidden="true" />}{busy ? "Verifying…" : "Verify and continue"}
          </button>
          <button className="otp-secondary" type="button" onClick={() => { setUseRecovery((current) => !current); setMfaCode(""); setMessage(""); }}>
            {useRecovery ? "Use authenticator code" : "Use a recovery code"}
          </button>
          {message && <p className="form-error" role="alert">{message}</p>}
        </form>
      </AuthExperience>
    );
  }

  if (unverified) {
    return (
      <AuthExperience variant="login">
        <ThemeSelector className="theme-control--auth" />
        <OtpForm
          email={unverified.email}
          expiresAt={unverified.expiresAt}
          resendAfterSeconds={unverified.resendAfterSeconds}
          onVerified={(result) => {
            if (result?.accessToken && result?.user) {
              forgetReturnTo();
              login(result.accessToken, result.user);
              navigate(resolvePostLoginDestination(result.user, returnTo), { replace: true });
            } else {
              setUnverified(null);
              setMessage("");
              setNotice("Email verified. Sign in to continue.");
            }
          }}
          onBack={() => { setUnverified(null); setMessage(""); }}
        />
      </AuthExperience>
    );
  }

  return (
    <AuthExperience variant="login">
      <ThemeSelector className="theme-control--auth" />
      <form className="auth-card" onSubmit={submit} noValidate>
        <p className="auth-kicker">Welcome back</p>
        <h1>Sign in</h1>
        <p className="subtitle">Your favorite local harvest is just around the corner.</p>
        {notice && <p className="auth-status" role="status">{notice}</p>}
        {returnTo && <p className="auth-google-help" role="status">Sign in to continue to {returnTo}.</p>}
        <div className="auth-form-fields">
          <label htmlFor="login-email">Email address
            <input id="login-email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} required maxLength={254} />
          </label>
          <AuthPasswordField id="login-password" label="Password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
        </div>
        <div className="auth-forgot-row"><Link to="/forgot-password">Forgot password?</Link></div>
        <button className="auth-primary" type="submit" disabled={busy} aria-busy={busy}>
          {busy && <span className="auth-spinner" aria-hidden="true" />}{busy ? "Signing in…" : "Sign in"}
        </button>
        {message && <p className="form-error" role="alert">{message}</p>}
        <div className="auth-divider" aria-hidden="true">OR</div>
        <button className="auth-google-button" type="button" disabled={busy || googleStatus !== "enabled"} onClick={googleLogin}>
          <GoogleMark />{googleStatusLabel(googleStatus)}
        </button>
        {googleStatusHelp(googleStatus) && <p className="auth-google-help" role="status">{googleStatusHelp(googleStatus)}</p>}
        <p className="switch">New to Farmer Store? <Link to={returnTo ? `/signup?returnTo=${encodeURIComponent(returnTo)}` : "/signup"}>Create an account</Link></p>
      </form>
    </AuthExperience>
  );
}
