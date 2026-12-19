import { useEffect, useRef, useState } from "react";
import { resendRegistrationOtp, verifyRegistrationOtp } from "../api";
import { maskEmail } from "../accountModel";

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

function retryAfterFromError(error) {
  const value = Number(error?.data?.retryAfterSeconds ?? error?.data?.resendAfterSeconds);
  return Number.isFinite(value) && value > 0 ? Math.ceil(value) : 0;
}

export default function OtpForm({ email, expiresAt, resendAfterSeconds = 60, onVerified, onBack }) {
  const initialResend = Math.max(0, Number(resendAfterSeconds) || 0);
  const [digits, setDigits] = useState(emptyDigits);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resending, setResending] = useState(false);
  const [resendUntil, setResendUntil] = useState(() => Date.now() + initialResend * 1000);
  const [resendIn, setResendIn] = useState(initialResend);
  const [currentExpiry, setCurrentExpiry] = useState(expiresAt);
  const [expiresIn, setExpiresIn] = useState(() => secondsUntil(expiresAt));
  const [announcement, setAnnouncement] = useState(() => secondsUntil(expiresAt) <= 0 ? "This code has expired. Request a new code." : "");
  const inputRefs = useRef([]);
  const previousResendIn = useRef(initialResend);
  const wasExpired = useRef(secondsUntil(expiresAt) <= 0);
  const busyRef = useRef(false);
  const resendingRef = useRef(false);

  const code = digits.join("");
  const expired = expiresIn <= 0;
  const destination = maskEmail(email);

  function focusDigit(index) {
    const target = inputRefs.current[Math.max(0, Math.min(OTP_LENGTH - 1, index))];
    if (!target) return;
    if (target.disabled) {
      // The input is disabled while a request is busy or the code is expired;
      // focus once React has applied the enabling update.
      window.setTimeout(() => { if (!target.disabled) { target.focus(); target.select?.(); } }, 0);
      return;
    }
    target.focus();
    target.select?.();
  }

  function clearDigits({ focus = false, clearError = true } = {}) {
    setDigits(emptyDigits());
    if (clearError) setError(false);
    if (focus) focusDigit(0);
  }

  useEffect(() => {
    focusDigit(0);
    // Focus only on first mount.
  }, []);

  // Both timers are computed from absolute deadlines. A background tab or a
  // slow tick can never shorten or extend the server's real cooldown.
  useEffect(() => {
    const tick = () => {
      setResendIn(Math.max(0, Math.ceil((resendUntil - Date.now()) / 1000)));
      setExpiresIn(secondsUntil(currentExpiry));
    };
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [resendUntil, currentExpiry]);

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
      setDigits(emptyDigits());
      setError(false);
      setMessage("");
    }
    wasExpired.current = expired;
  }, [expired]);

  function replaceDigits(startIndex, clean) {
    setDigits((current) => {
      const next = [...current];
      clean.slice(0, OTP_LENGTH - startIndex).split("").forEach((digit, offset) => {
        next[startIndex + offset] = digit;
      });
      return next;
    });
  }

  function updateDigits(startIndex, raw) {
    const clean = String(raw ?? "").replace(/\D/g, "");
    if (!clean) return;
    // A multi-character change is a pasted or autofilled full code; it always
    // fills the boxes from the beginning.
    const start = clean.length > 1 ? 0 : startIndex;
    replaceDigits(start, clean);
    setError(false);
    setMessage("");
    const lastFilled = Math.min(OTP_LENGTH - 1, start + clean.length - 1);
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
      setError(false);
      setMessage("");
      return;
    }
    updateDigits(index, raw);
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
    if (event.key === "Delete") {
      event.preventDefault();
      setDigits((current) => {
        const next = [...current];
        next[index] = "";
        return next;
      });
      setError(false);
      setMessage("");
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      focusDigit(index - 1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      focusDigit(index + 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusDigit(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusDigit(OTP_LENGTH - 1);
    }
  }

  function handlePaste(event) {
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
    if (busyRef.current || resendingRef.current) return;
    if (expired) {
      setDigits(emptyDigits());
      setError(true);
      setMessage("This code has expired. Request a new code.");
      return;
    }
    if (code.length !== OTP_LENGTH) {
      setError(true);
      setMessage("Enter the six-digit code from your email.");
      focusDigit(digits.findIndex((digit) => !digit));
      return;
    }
    busyRef.current = true;
    setMessage("");
    setError(false);
    setBusy(true);
    try {
      const result = await verifyRegistrationOtp({ email, code });
      clearDigits();
      onVerified(result);
    } catch (requestError) {
      const attempts = requestError?.data?.attemptsRemaining;
      const reason = requestError?.data?.code;
      const attemptsExhausted = attempts === 0 || reason === "attempts";
      const codeExpired = reason === "expired" || /expired/i.test(String(requestError?.message || ""));
      setError(true);
      setMessage(`${requestError?.message || "Unable to verify this code"}${Number.isInteger(attempts) ? ` ${attempts} attempt${attempts === 1 ? "" : "s"} remaining.` : ""}`);
      if (attemptsExhausted || codeExpired) {
        if (codeExpired) {
          // Keep the expired error visible; the expiry transition must not clear it.
          wasExpired.current = true;
          setCurrentExpiry(new Date(Date.now() - 1000).toISOString());
          setExpiresIn(0);
        }
        clearDigits({ focus: true, clearError: false });
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function resend() {
    if (resendingRef.current || resendIn > 0) return;
    resendingRef.current = true;
    setMessage("");
    setError(false);
    setResending(true);
    setAnnouncement("");
    try {
      const result = await resendRegistrationOtp({ email });
      const seconds = Number(result.resendAfterSeconds) || 60;
      const expiresSeconds = Number(result.expiresInSeconds) || 0;
      const nextExpiry = result.expiresAt || (expiresSeconds > 0 ? new Date(Date.now() + expiresSeconds * 1000).toISOString() : null);
      setResendUntil(Date.now() + seconds * 1000);
      setResendIn(seconds);
      if (nextExpiry) {
        setCurrentExpiry(nextExpiry);
        setExpiresIn(secondsUntil(nextExpiry) || expiresSeconds);
        setDigits(emptyDigits());
        focusDigit(0);
      }
      // A cooldown-only response means no new code was issued; keep the
      // entered digits and expiry, and trust the server's remaining wait.
      setMessage(result.message || "If an unverified account exists for this address, a new code has been sent.");
    } catch (requestError) {
      const wait = retryAfterFromError(requestError);
      if (wait > 0) {
        setResendUntil(Date.now() + wait * 1000);
        setResendIn(wait);
      }
      setError(true);
      setMessage(requestError?.message || "Unable to resend the code.");
    } finally {
      resendingRef.current = false;
      setResending(false);
    }
  }

  const verifyDisabled = busy || expired || code.length !== OTP_LENGTH;
  const errorId = message && error ? "otp-error" : undefined;

  return (
    <form className={`auth-card otp-card${expired ? " is-expired" : ""}`} onSubmit={submit} noValidate>
      <p className="auth-kicker">One quick step</p>
      <h1 id="otp-heading">Verify your email</h1>
      <p className="subtitle">Confirm your address to keep your account secure.</p>
      <p className="otp-intro">
        Enter the six-digit code we sent to <strong title={email ? maskEmail(email) : undefined}>{destination}</strong>.
      </p>
      <div
        className={`otp-digits${error ? " has-error" : ""}`}
        role="group"
        aria-labelledby="otp-heading"
        aria-label="Six-digit verification code"
        aria-describedby={errorId ? `otp-help ${errorId}` : "otp-help"}>
        {digits.map((digit, index) => (
          <input
            key={index}
            ref={(element) => { inputRefs.current[index] = element; }}
            className={`otp-digit${digit ? " is-filled" : ""}`}
            value={digit}
            onChange={(event) => handleChange(index, event)}
            onKeyDown={(event) => handleKeyDown(index, event)}
            onPaste={handlePaste}
            onFocus={(event) => event.target.select?.()}
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete={index === 0 ? "one-time-code" : "off"}
            enterKeyHint={index === OTP_LENGTH - 1 ? "done" : "next"}
            maxLength={1}
            aria-label={`Verification code digit ${index + 1} of ${OTP_LENGTH}`}
            aria-invalid={error || undefined}
            disabled={busy || expired}
            required
          />
        ))}
      </div>
      <p id="otp-help" className={`otp-help${expired ? " is-expired" : ""}`}>
        {expired ? "This code may have expired. Request a new code." : `Code expires in ${formatCountdown(expiresIn)}.`}
      </p>
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-otp-announcement>{announcement}</p>
      <button className="auth-primary" type="submit" disabled={verifyDisabled} aria-busy={busy}>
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
      {message && (
        <p id={error ? "otp-error" : "otp-status"} className={error ? "form-error" : "otp-status"} role={error ? "alert" : "status"} aria-live="polite">{message}</p>
      )}
      <p className="switch">
        Wrong address? <button type="button" className="link-button" onClick={onBack}>Use a different email</button>
      </p>
    </form>
  );
}
