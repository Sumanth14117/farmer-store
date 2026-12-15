import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { getGoogleStatus, signupUser, startGoogleLogin } from "./api";
import { useAuth } from "./useAuth";
import { googleStatusFromError, googleStatusFromResult, googleStatusHelp, googleStatusLabel, isBrowserOnline } from "./googleStatusModel.js";
import ThemeSelector from "./ThemeSelector";
import OtpForm from "./components/OtpForm";
import AuthExperience, { GoogleMark } from "./AuthExperience";
import AuthPasswordField from "./AuthPasswordField";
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
    let active = true;
    const checkGoogle = () => {
      getGoogleStatus()
        .then((result) => active && setGoogleStatus(googleStatusFromResult(result)))
        .catch((error) => active && setGoogleStatus(googleStatusFromError(error, { online: isBrowserOnline() })));
    };
    checkGoogle();
    window.addEventListener("online", checkGoogle);
    return () => {
      active = false;
      window.removeEventListener("online", checkGoogle);
    };
  }, []);

  async function submit(event) {
    event.preventDefault();
    setMessage("");
    if (password !== confirm) {
      setMessage("Passwords do not match");
      return;
    }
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
    setMessage("");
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
    <AuthExperience variant="signup">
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
          <p className="auth-kicker">A seat at the table</p>
          <h1>Create your account</h1>
          <p className="subtitle">A better connection to the farms and growers around you.</p>
          <div className="auth-form-fields">
            <label htmlFor="signup-name">Full name
              <input id="signup-name" value={name} autoComplete="name" onChange={(event) => setName(event.target.value)} required minLength={2} maxLength={100} />
            </label>
            <label htmlFor="signup-email">Email address
              <input id="signup-email" type="email" value={email} autoComplete="email" onChange={(event) => setEmail(event.target.value)} required maxLength={254} />
            </label>
            <AuthPasswordField id="signup-password" label="Password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} minLength={15} hint="Use at least 15 characters. Common passwords are blocked." />
            <AuthPasswordField id="signup-confirm" label="Confirm password" autoComplete="new-password" value={confirm} onChange={(event) => setConfirm(event.target.value)} minLength={15} />
          </div>
          <button className="auth-primary" type="submit" disabled={busy} aria-busy={busy}>
            {busy && <span className="auth-spinner" aria-hidden="true" />}{busy ? "Creating account…" : "Create account"}
          </button>
          {message && <p className="form-error" role="alert">{message}</p>}
          <div className="auth-divider" aria-hidden="true">OR</div>
          <button className="auth-google-button" type="button" disabled={busy || googleStatus !== "enabled"} onClick={googleSignup}>
            <GoogleMark />{googleStatusLabel(googleStatus)}
          </button>
          {googleStatusHelp(googleStatus) && <p className="auth-google-help" role="status">{googleStatusHelp(googleStatus)}</p>}
          <p className="switch">Already registered? <Link to="/login">Sign in</Link></p>
        </form>
      )}
    </AuthExperience>
  );
}
