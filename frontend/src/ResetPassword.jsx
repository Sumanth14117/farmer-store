import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { apiRequest } from "./api";
import AuthExperience from "./AuthExperience";
import ThemeSelector from "./ThemeSelector";
import AuthPasswordField from "./AuthPasswordField";

// The reset token is carried in the fragment so it is never sent to the frontend
// server, proxy logs, or a third-party Referer. Remove it from history immediately.
function fragmentToken() {
  if (typeof window === "undefined") return "";
  return new URLSearchParams((window.location.hash || "").replace(/^#/, "")).get("token") || "";
}

function stripFragment() {
  if (typeof window === "undefined" || !window.location.hash) return;
  window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`);
}

export default function ResetPassword() {
  const [token] = useState(fragmentToken);
  const [password, setPassword] = useState("");
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => { stripFragment(); }, []);

  async function submit(e) {
    e.preventDefault();
    if (password.length < 15) { setError("Use at least 15 characters for your new password."); return; }
    if (password.length > 128) { setError("Use 128 characters or fewer for your new password."); return; }
    setLoading(true); setError("");
    try {
      await apiRequest("/auth/reset-password", { method: "POST", body: JSON.stringify({ token, newPassword: password }) });
      setDone(true);
    } catch (err) { setError(err.message || "Reset failed."); }
    finally { setLoading(false); }
  }

  if (!token) {
    return (
      <AuthExperience variant="login">
        <ThemeSelector className="theme-control--auth" />
        <div className="auth-card">
          <p className="auth-kicker">Account recovery</p>
          <h1>Reset password</h1>
          <p className="subtitle">This reset link is invalid or has expired.</p>
          <p role="status">Invalid or missing token.</p>
          <p className="switch"><Link to="/login">Back to sign in</Link></p>
        </div>
      </AuthExperience>
    );
  }

  return (
    <AuthExperience variant="login">
      <ThemeSelector className="theme-control--auth" />
      <form className="auth-card" onSubmit={submit} noValidate>
        <p className="auth-kicker">Account recovery</p>
        <h1>Reset password</h1>
        <p className="subtitle">Choose a new password for your account.</p>
        {done ? (
          <p role="status">Password reset successfully. <Link to="/login">Sign in</Link></p>
        ) : (
          <>
            <div className="auth-form-fields">
              <AuthPasswordField id="reset-password" label="New password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} minLength={15} hint="Use at least 15 characters." />
            </div>
            {error && <p className="form-error" role="alert">{error}</p>}
            <button className="auth-primary" type="submit" disabled={loading} aria-busy={loading}>
              {loading && <span className="auth-spinner" aria-hidden="true" />}{loading ? "Resetting…" : "Reset password"}
            </button>
          </>
        )}
      </form>
    </AuthExperience>
  );
}
