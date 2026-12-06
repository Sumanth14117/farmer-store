import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { apiRequest } from "./api";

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
    setLoading(true); setError("");
    try {
      await apiRequest("/auth/reset-password", { method: "POST", body: JSON.stringify({ token, newPassword: password }) });
      setDone(true);
    } catch (err) { setError(err.message || "Reset failed."); }
    finally { setLoading(false); }
  }

  if (!token) return <div className="auth-page"><p>Invalid or missing token.</p><Link to="/login">Back to sign in</Link></div>;

  return (
    <div className="auth-page">
      <h1>Reset password</h1>
      {done ? <p>Password reset successfully. <Link to="/login">Sign in</Link></p> : (
        <form onSubmit={submit}>
          <label>New password <input type="password" value={password} onChange={(e)=>setPassword(e.target.value)} required minLength={15} /></label>
          {error && <p role="alert">{error}</p>}
          <button type="submit" disabled={loading}>{loading ? "Resetting…" : "Reset password"}</button>
        </form>
      )}
    </div>
  );
}
