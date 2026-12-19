import { useState } from "react";
import { Link } from "react-router-dom";
import { apiRequest } from "./api";
import AuthExperience from "./AuthExperience";
import ThemeSelector from "./ThemeSelector";

export default function ForgotPassword() {
  const [email, setEmail] = useState("");
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function submit(e) {
    e.preventDefault();
    const trimmedEmail = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) { setError("Enter a valid email address."); return; }
    setLoading(true); setError("");
    try {
      await apiRequest("/auth/forgot-password", { method: "POST", body: JSON.stringify({ email: trimmedEmail }) });
      setDone(true);
    } catch (err) { setError(err.message || "Request failed."); }
    finally { setLoading(false); }
  }

  return (
    <AuthExperience variant="login">
      <ThemeSelector className="theme-control--auth" />
      <form className="auth-card" onSubmit={submit} noValidate>
        <p className="auth-kicker">Account recovery</p>
        <h1>Forgot password</h1>
        <p className="subtitle">Enter your email address and we will send a reset link.</p>
        {done ? (
          <p role="status">If an account exists, a reset link has been sent.</p>
        ) : (
          <>
            <div className="auth-form-fields">
              <label htmlFor="forgot-email">Email address
                <input id="forgot-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required maxLength={254} />
              </label>
            </div>
            {error && <p className="form-error" role="alert">{error}</p>}
            <button className="auth-primary" type="submit" disabled={loading} aria-busy={loading}>
              {loading && <span className="auth-spinner" aria-hidden="true" />}{loading ? "Sending…" : "Send reset link"}
            </button>
          </>
        )}
        <p className="switch"><Link to="/login">Back to sign in</Link></p>
      </form>
    </AuthExperience>
  );
}
