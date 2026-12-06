import { useState } from "react";
import { Link } from "react-router-dom";
import { apiRequest } from "./api";

export default function ForgotPassword() {
  const [email, setEmail] = useState("");
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setLoading(true); setError("");
    try {
      await apiRequest("/auth/forgot-password", { method: "POST", body: JSON.stringify({ email }) });
      setDone(true);
    } catch (err) { setError(err.message || "Request failed."); }
    finally { setLoading(false); }
  }

  return (
    <div className="auth-page">
      <h1>Forgot password</h1>
      {done ? <p>If an account exists, a reset link has been sent.</p> : (
        <form onSubmit={submit}>
          <label>Email <input type="email" value={email} onChange={(e)=>setEmail(e.target.value)} required /></label>
          {error && <p role="alert">{error}</p>}
          <button type="submit" disabled={loading}>{loading ? "Sending…" : "Send reset link"}</button>
        </form>
      )}
      <Link to="/login">Back to sign in</Link>
    </div>
  );
}
