import { useEffect, useRef, useState } from "react";
import { resendRegistrationOtp, verifyRegistrationOtp } from "../api";

function secondsUntil(value) {
  if (!value) return 0;
  const remaining = Math.ceil((new Date(value).getTime() - Date.now()) / 1000);
  return Number.isFinite(remaining) ? Math.max(0, remaining) : 0;
}

function formatCountdown(seconds) {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

export default function OtpForm({ email, expiresAt, resendAfterSeconds = 60, onVerified, onBack }) {
  const [code, setCode] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [resending, setResending] = useState(false);
  const [resendIn, setResendIn] = useState(Math.max(0, Number(resendAfterSeconds) || 0));
  const [expiresIn, setExpiresIn] = useState(secondsUntil(expiresAt));
  const [currentExpiry, setCurrentExpiry] = useState(expiresAt);
  const inputRef = useRef(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const tick = () => {
      setResendIn((value) => Math.max(0, value - 1));
      setExpiresIn(secondsUntil(currentExpiry));
    };
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [currentExpiry]);

  async function submit(event) {
    event.preventDefault();
    if (!/^\d{6}$/.test(code)) return setMessage("Enter the six-digit code from your email.");
    setMessage("");
    setBusy(true);
    try {
      const result = await verifyRegistrationOtp({ email, code });
      onVerified(result);
    } catch (error) {
      const attempts = error?.data?.attemptsRemaining;
      setMessage(`${error.message || "Unable to verify this code"}${Number.isInteger(attempts) ? ` ${attempts} attempt${attempts === 1 ? "" : "s"} remaining.` : ""}`);
    } finally {
      setBusy(false);
    }
  }

  async function resend() {
    setMessage("");
    setResending(true);
    try {
      const result = await resendRegistrationOtp({ email });
      setCurrentExpiry(new Date(Date.now() + (Number(result.expiresInSeconds) || 600) * 1000).toISOString());
      setExpiresIn(Number(result.expiresInSeconds) || 600);
      setResendIn(Number(result.resendAfterSeconds) || 60);
      setCode("");
      setMessage("If an unverified account exists for this address, a new code has been sent.");
      inputRef.current?.focus();
    } catch (error) {
      setMessage(error.message || "Unable to resend the code.");
    } finally {
      setResending(false);
    }
  }

  return (
    <form className="auth-card otp-card" onSubmit={submit}>
      <h1>🌾 Farmer Store</h1>
      <p className="subtitle">Verify your email address</p>
      <p className="otp-intro">
        Enter the six-digit code we sent to <strong>{email}</strong>.
      </p>
      <label>
        Verification code
        <input
          ref={inputRef}
          value={code}
          onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="\d{6}"
          maxLength={6}
          aria-describedby="otp-help"
          required
        />
      </label>
      <p id="otp-help" className="otp-help">
        {expiresIn > 0 ? `Code expires in ${formatCountdown(expiresIn)}.` : "This code may have expired. Request a new code."}
      </p>
      <button type="submit" disabled={busy || code.length !== 6}>{busy ? "Verifying…" : "Verify email"}</button>
      <button type="button" className="otp-secondary" onClick={resend} disabled={resending || resendIn > 0}>
        {resending ? "Sending…" : resendIn > 0 ? `Resend code in ${formatCountdown(resendIn)}` : "Resend code"}
      </button>
      {message && <p className="form-error" role="alert" aria-live="polite">{message}</p>}
      <p className="switch">
        Wrong address? <button type="button" className="link-button" onClick={onBack}>Use a different email</button>
      </p>
    </form>
  );
}
