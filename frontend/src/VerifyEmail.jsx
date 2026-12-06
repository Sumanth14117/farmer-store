import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { apiRequest } from "./api";

// Credentials arrive in the URL fragment, which browsers never send to a server or
// include in a Referer. Read it once, then immediately remove it from history.
function fragmentParams() {
  if (typeof window === "undefined") return new URLSearchParams();
  return new URLSearchParams((window.location.hash || "").replace(/^#/, ""));
}

function stripFragment() {
  if (typeof window === "undefined" || !window.location.hash) return;
  window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`);
}

export default function VerifyEmail() {
  const [{ token, purpose }] = useState(() => {
    const params = fragmentParams();
    return { token: params.get("token"), purpose: params.get("purpose") || "signup" };
  });
  const [status, setStatus] = useState(token ? "loading" : "error");
  const [message, setMessage] = useState(token ? "" : "Missing token.");

  useEffect(() => {
    stripFragment();
    if (!token) return;
    let cancelled = false;
    apiRequest("/auth/verify-email", { method: "POST", body: JSON.stringify({ token, purpose }) })
      .then(() => { if (!cancelled) { setStatus("success"); setMessage("Email verified successfully."); } })
      .catch((e) => { if (!cancelled) { setStatus("error"); setMessage(e.message || "Verification failed."); } });
    return () => { cancelled = true; };
  }, [token, purpose]);

  return (
    <div className="auth-page">
      <h1>Email verification</h1>
      <p role="status">{status === "loading" ? "Verifying…" : message}</p>
      {status === "success" && <Link to="/login">Continue to sign in</Link>}
      {status === "error" && <Link to="/login">Back to sign in</Link>}
    </div>
  );
}
