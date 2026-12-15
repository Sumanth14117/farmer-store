import { useEffect, useRef, useState } from "react";
import { resendRegistrationOtp, verifyRegistrationOtp } from "../api";

const OTP_LENGTH = 6;

function secondsUntil(value) {
  if (!value) return 0;
  const remaining = Math.ceil((new Date(value).getTime() - Date.now()) / 1000);
  return Number.isFinite(remaining) ? Math.max(0, remaining) : 0;
}

function formatCountdown(seconds) {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
}

function emptyDigits() {
  return Array.from({ length: OTP_LENGTH }, () => "");
}

export default function OtpForm({ email, expiresAt, resendAfterSeconds = 60, onVerified, onBack }) {
  const [digits, setDigits] = useState(emptyDigits);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resending, setResending] = useState(false);
  const [resendIn, setResendIn] = useState(() => Math.max(0, Number(resendAfterSeconds) || 0));
  const [expiresIn, setExpiresIn] = useState(() => secondsUntil(expiresAt));
  const [currentExpiry, setCurrentExpiry] = useState(expiresAt);
  const [announcement, setAnnouncement] = useState(() => secondsUntil(expiresAt) <= 0 ? "This code has expired. Request a new code." : "");
  const inputRefs = useRef([]);
  const previousResendIn = useRef(resendIn);
  const wasExpired = useRef(expiresIn <= 0);

  const code = digits.join("");
  const expired = expiresIn <= 0;

  function focusDigit(index) {
    const target = inputRefs.current[Math.max(0, Math.min(OTP_LENGTH - 1, index))];
    target?.focus();
    target?.select?.();
  }

  useEffect(() => {
    focusDigit(0);
    // Focus only on first mount.
  }, []);

  useEffect(() => {
    const tick = () => {
      setResendIn((value) => Math.max(0, value - 1));
      setExpiresIn(secondsUntil(currentExpiry));
    };
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [currentExpiry]);

  useEffect(() => {
    const previous = previousResendIn.current;
    previousResendIn.current = resendIn;
    if (previous > 0 && resendIn === 0) {
      setAnnouncement("The resend wait has ended. You can request a new code.");
    }
  }, [resendIn]);

  useEffect(() => {
    if (expired && !wasExpired.current) {
      setAnnouncement("This code has expired. Request a new code.");
    }
    wasExpired.current = expired;
  }, [expired]);

  function updateDigits(startIndex, raw) {
    const clean = String(raw ?? "").replace(/\D/g, "");
    if (!clean) return;
    setDigits((current) => {
      const next = [...current];
      const chars = clean.slice(0, OTP_LENGTH - startIndex).split("");
      chars.forEach((digit, offset) => { next[startIndex + offset] = digit; });
      return next;
    });
    setError(false);
    setMessage("");
    const lastFilled = Math.min(OTP_LENGTH - 1, startIndex + clean.length - 1);
    focusDigit(clean.length > 1 || lastFilled === OTP_LENGTH - 1 ? lastFilled : lastFilled + 1);
  }

  function handleChange(index, event) {
    const raw = event.target.value.replace(/\D/g, "");
    if (!raw) {
      setDigits((current) => {
        const next = [...current];
        next[index] = "";
        return next;
      });
      return;
    }
    updateDigits(raw.length > 1 ? Math.max(0, index === 0 ? 0 : index) : index, raw);
  }

  function handleKeyDown(index, event) {
    if (event.key === "Backspace") {
      event.preventDefault();
      if (digits[index]) {
        setDigits((current) => {
          const next = [...current];
          next[index] = "";
          return next;
        });
        setError(false);
        setMessage("");
        return;
      }
      if (index > 0) {
        setDigits((current) => {
          const next = [...current];
          next[index - 1] = "";
          return next;
        });
        setError(false);
        setMessage("");
        focusDigit(index - 1);
      }
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      focusDigit(index - 1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      focusDigit(index + 1);
    }
  }

  function handlePaste(index, event) {
    event.preventDefault();
    const pasted = event.clipboardData?.getData("text") || "";
    const clean = pasted.replace(/\D/g, "").slice(0, OTP_LENGTH);
    if (!clean) return;
    setDigits(() => {
      const next = emptyDigits();
      clean.split("").forEach((digit, offset) => { next[offset] = digit; });
      return next;
    });
    setError(false);
    setMessage("");
    focusDigit(Math.min(OTP_LENGTH - 1, clean.length - 1));
  }

  async function submit(event) {
    event.preventDefault();
    if (code.length !== OTP_LENGTH) {
      setError(true);
      setMessage("Enter the six-digit code from your email.");
      focusDigit(digits.findIndex((digit) => !digit));
      return;
    }
    setMessage("");
    setError(false);
    setBusy(true);
    try {
      const result = await verifyRegistrationOtp({ email, code });
      onVerified(result);
    } catch (requestError) {
      const attempts = requestError?.data?.attemptsRemaining;
      setError(true);
      setMessage(`${requestError.message || "Unable to verify this code"}${Number.isInteger(attempts) ? ` ${attempts} attempt${attempts === 1 ? "" : "s"} remaining.` : ""}`);
    } finally {
      setBusy(false);
    }
  }

  async function resend() {
    if (resending || resendIn > 0) return;
    setMessage("");
    setError(false);
    setResending(true);
    setAnnouncement("");
    try {
      const result = await resendRegistrationOtp({ email });
      const nextExpiry = new Date(Date.now() + (Number(result.expiresInSeconds) || 600) * 1000).toISOString();
      setCurrentExpiry(nextExpiry);
      setExpiresIn(Number(result.expiresInSeconds) || 600);
      setResendIn(Number(result.resendAfterSeconds) || 60);
      setDigits(emptyDigits());
      setMessage("If an unverified account exists for this address, a new code has been sent.");
      focusDigit(0);
    } catch (requestError) {
      setError(true);
      setMessage(requestError.message || "Unable to resend the code.");
    } finally {
      setResending(false);
    }
  }

  return (
    <form className={`auth-card otp-card${expired ? " is-expired" : ""}`} onSubmit={submit} noValidate>
      <p className="auth-kicker">One quick step</p>
      <h1>Verify your email</h1>
      <p className="subtitle">Confirm your address to keep your account secure.</p>
      <p className="otp-intro">
        Enter the six-digit code we sent to <strong>{email}</strong>.
      </p>
      <div
        className={`otp-digits${error ? " has-error" : ""}`}
        role="group"
        aria-label="Six-digit verification code"
        aria-describedby="otp-help">
        {digits.map((digit, index) => (
          <input
            key={index}
            ref={(element) => { inputRefs.current[index] = element; }}
            className={`otp-digit${digit ? " is-filled" : ""}`}
            value={digit}
            onChange={(event) => handleChange(index, event)}
            onKeyDown={(event) => handleKeyDown(index, event)}
            onPaste={(event) => handlePaste(index, event)}
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete={index === 0 ? "one-time-code" : "off"}
            maxLength={1}
            aria-label={`Verification code digit ${index + 1} of ${OTP_LENGTH}`}
            aria-invalid={error || undefined}
            disabled={busy}
            required
          />
        ))}
      </div>
      <p id="otp-help" className={`otp-help${expired ? " is-expired" : ""}`}>
        {expired ? "This code may have expired. Request a new code." : `Code expires in ${formatCountdown(expiresIn)}.`}
      </p>
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-otp-announcement>{announcement}</p>
      <button className="auth-primary" type="submit" disabled={busy || code.length !== OTP_LENGTH} aria-busy={busy}>
        {busy && <span className="auth-spinner" aria-hidden="true" />}{busy ? "Verifying…" : "Verify email"}
      </button>
      <div className="otp-resend-row">
        <button
          type="button"
          className="otp-secondary"
          onClick={resend}
          disabled={resending || resendIn > 0}
          aria-busy={resending}>
          {resending && <span className="auth-spinner" aria-hidden="true" />}
          {resending ? "Sending…" : resendIn > 0 ? `Resend code in ${formatCountdown(resendIn)}` : "Resend code"}
        </button>
        {resendIn > 0 && !resending && <span className="otp-resend-hint">Check your inbox, then try again when the timer ends.</span>}
      </div>
      {message && <p className={error ? "form-error" : "otp-status"} role={error ? "alert" : "status"} aria-live="polite">{message}</p>}
      <p className="switch">
        Wrong address? <button type="button" className="link-button" onClick={onBack}>Use a different email</button>
      </p>
    </form>
  );
}
