import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { getGoogleStatus, signupUser, startGoogleLogin } from "./api";
import { useAuth } from "./useAuth";
import { googleStatusFromError, googleStatusFromResult, googleStatusHelp, googleStatusLabel } from "./googleStatusModel.js";
import ThemeSelector from "./ThemeSelector";
import OtpForm from "./components/OtpForm";
import "./Signup.css";

export default function Signup() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [googleStatus, setGoogleStatus] = useState("checking");
  const [otp, setOtp] = useState(null);
  const navigate = useNavigate();
  const { login } = useAuth();

  useEffect(() => {
    getGoogleStatus().then((result) => setGoogleStatus(googleStatusFromResult(result)))
      .catch((error) => setGoogleStatus(googleStatusFromError(error)));
  }, []);

  async function submit(event) {
    event.preventDefault();
    setMessage("");
    if (password !== confirm) return setMessage("Passwords do not match");
    setBusy(true);
    try {
      const result = await signupUser({ name, email, password });
      if (result?.accessToken && result?.user) {
        login(result.accessToken, result.user);
        navigate("/store", { replace: true });
      } else if (result?.otpRequired) {
        setOtp({
          email: result.email || email,
          expiresAt: result.expiresAt || new Date(Date.now() + (Number(result.expiresInSeconds) || 600) * 1000).toISOString(),
          resendAfterSeconds: result.resendAfterSeconds,
        });
      } else {
        setMessage(result?.message || "Check your email to continue creating your account.");
      }
    } catch (error) {
      setMessage(error.message || "Unable to create account");
    } finally {
      setBusy(false);
    }
  }

  async function googleSignup() {
    setBusy(true);
    try {
      await startGoogleLogin();
    } catch (error) {
      setMessage(error.message || "Google sign-in is unavailable");
      setBusy(false);
    }
  }

  function verified(result) {
    if (result?.accessToken && result?.user) {
      login(result.accessToken, result.user);
      navigate("/store", { replace: true });
      return;
    }
    navigate("/login", { replace: true, state: { message: "Email verified. Sign in to continue." } });
  }

  return (
    <div className="auth-page">
      <ThemeSelector className="theme-control--auth" />
      {otp ? (
        <OtpForm
          email={otp.email}
          expiresAt={otp.expiresAt}
          resendAfterSeconds={otp.resendAfterSeconds}
          onVerified={verified}
          onBack={() => { setOtp(null); setMessage(""); }}
        />
      ) : (
        <form className="auth-card" onSubmit={submit}>
          <h1>🌾 Farmer Store</h1>
          <p className="subtitle">Create your customer account</p>
          <button type="button" disabled={busy || googleStatus !== "enabled"} onClick={googleSignup}>
            {googleStatusLabel(googleStatus)}
          </button>
          {googleStatusHelp(googleStatus) && <p className="muted" role="status">{googleStatusHelp(googleStatus)}</p>}
          <label>Full name<input value={name} autoComplete="name" onChange={(event) => setName(event.target.value)} required minLength={2} maxLength={100} /></label>
          <label>Email<input type="email" value={email} autoComplete="email" onChange={(event) => setEmail(event.target.value)} required maxLength={254} /></label>
          <label>Password<input type="password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} required minLength={8} maxLength={128} /></label>
          <label>Confirm password<input type="password" autoComplete="new-password" value={confirm} onChange={(event) => setConfirm(event.target.value)} required minLength={8} maxLength={128} /></label>
          <button type="submit" disabled={busy}>{busy ? "Creating account…" : "Create account"}</button>
          {message && <p className="form-error" role="alert">{message}</p>}
          <p className="switch">Already registered? <Link to="/login">Sign in</Link></p>
        </form>
      )}
    </div>
  );
}
