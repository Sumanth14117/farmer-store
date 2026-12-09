import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { getGoogleStatus, loginUser, startGoogleLogin, verifyMfaLogin } from "./api";
import { useAuth } from "./useAuth";
import { googleStatusFromError, googleStatusFromResult, googleStatusHelp, googleStatusLabel } from "./googleStatusModel.js";
import ThemeSelector from "./ThemeSelector";
import OtpForm from "./components/OtpForm";
import "./Login.css";
export default function Login() {
  const [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false),
    [googleStatus, setGoogleStatus] = useState("checking"),
    [mfaChallenge, setMfaChallenge] = useState(null),
    [mfaCode, setMfaCode] = useState(""),
    [useRecovery, setUseRecovery] = useState(false),
    [unverified, setUnverified] = useState(null),
    navigate = useNavigate(),
    { login } = useAuth();
  useEffect(() => {
    getGoogleStatus().then(result => setGoogleStatus(googleStatusFromResult(result))).catch(error => setGoogleStatus(googleStatusFromError(error)));
  }, []);
  useEffect(() => {
    const match = window.location.hash.match(/(?:^#|&)mfa_challenge=([^&]+)/);
    if (!match) return;
    setMfaChallenge(decodeURIComponent(match[1]));
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }, []);
  async function submit(e) {
    e.preventDefault();
    setMessage("");
    setBusy(true);
    try {
      const d = await loginUser({ email, password });
      if (d.mfaRequired) { setMfaChallenge(d.challengeToken); setBusy(false); return; }
      login(d.accessToken, d.user);
      navigate("/store", { replace: true });
    } catch (x) {
      if (x.status === 403 && x.data?.otpRequired) {
        setUnverified({ email: x.data.email || email, expiresAt: x.data.expiresAt, resendAfterSeconds: x.data.resendAfterSeconds });
        return;
      }
      setMessage(x.message || "Unable to sign in");
    } finally {
      setBusy(false);
    }
  }
  async function submitMfa(e) {
    e.preventDefault();
    setMessage("");
    setBusy(true);
    try {
      const body = { challengeToken: mfaChallenge };
      if (useRecovery) body.recoveryCode = mfaCode; else body.code = mfaCode;
      const d = await verifyMfaLogin(body);
      login(d.accessToken, d.user);
      navigate("/store", { replace: true });
    } catch (x) {
      setMessage(x.message || "Invalid code");
    } finally {
      setBusy(false);
    }
  }
  async function googleLogin() {
    setBusy(true);
    try { await startGoogleLogin(); } catch (e) { setMessage(e.message || "Google sign-in is unavailable"); setBusy(false); }
  }
  if (mfaChallenge) {
    return <div className="auth-page"><ThemeSelector className="theme-control--auth" /><form className="auth-card" onSubmit={submitMfa}><h1>MFA verification</h1><label>{useRecovery ? "Recovery code" : "Authenticator code"}<input value={mfaCode} onChange={e => setMfaCode(e.target.value)} required /></label><button type="submit" disabled={busy}>{busy ? "Verifying…" : "Verify"}</button><button type="button" onClick={() => setUseRecovery(v => !v)}>{useRecovery ? "Use authenticator code" : "Use recovery code"}</button>{message && <p className="form-error" role="alert">{message}</p>}</form></div>;
  }
  if (unverified) {
    return <div className="auth-page"><ThemeSelector className="theme-control--auth" /><OtpForm email={unverified.email} expiresAt={unverified.expiresAt} resendAfterSeconds={unverified.resendAfterSeconds} onVerified={(d) => { if (d?.accessToken && d?.user) { login(d.accessToken, d.user); navigate("/store", { replace: true }); } else { setUnverified(null); setMessage("Email verified. Sign in to continue."); } }} onBack={() => { setUnverified(null); setMessage(""); }} /></div>;
  }
  return <div className="auth-page"><ThemeSelector className="theme-control--auth" /><form className="auth-card" onSubmit={submit}><h1>🌾 Farmer Store</h1><p className="subtitle">Sign in to your account</p><button type="button" disabled={busy || googleStatus !== "enabled"} onClick={googleLogin}>{googleStatusLabel(googleStatus)}</button>{googleStatusHelp(googleStatus) && <p className="muted" role="status">{googleStatusHelp(googleStatus)}</p>}<label>Email<input type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} required maxLength={254} /></label><label>Password<input type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required maxLength={128} /></label><button type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>{message && <p className="form-error" role="alert">{message}</p>}<p className="switch">New to Farmer Store? <Link to="/signup">Create an account</Link></p><p className="switch"><Link to="/forgot-password">Forgot password?</Link></p></form></div>;
}