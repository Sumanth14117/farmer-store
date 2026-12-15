import { useEffect, useRef, useState } from "react";

const MFA_LENGTH = 6;

function emptyDigits() {
  return Array.from({ length: MFA_LENGTH }, () => "");
}

export default function MfaCodeInput({
  onChange,
  disabled = false,
  invalid = false,
  id = "mfa-code",
  name = "mfa-code",
  autoFocus = true,
}) {
  const [digits, setDigits] = useState(emptyDigits);
  const inputRefs = useRef([]);

  function focusDigit(index) {
    const target = inputRefs.current[Math.max(0, Math.min(MFA_LENGTH - 1, index))];
    target?.focus();
    target?.select?.();
  }

  useEffect(() => {
    if (autoFocus) focusDigit(0);
    // Focus only on first mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function updateDigits(startIndex, raw) {
    const clean = String(raw ?? "").replace(/\\D/g, "");
    if (!clean) return;
    const next = [...digits];
    const chars = clean.slice(0, MFA_LENGTH - startIndex).split("");
    chars.forEach((digit, offset) => {
      next[startIndex + offset] = digit;
    });
    setDigits(next);
    onChange?.(next.join(""));
    const lastFilled = Math.min(MFA_LENGTH - 1, startIndex + clean.length - 1);
    focusDigit(clean.length > 1 || lastFilled === MFA_LENGTH - 1 ? lastFilled : lastFilled + 1);
  }

  function handleChange(index, event) {
    const value = String(event.target.value || "");
    if (value.length > 1) return;
    const raw = value.replace(/\\D/g, "");
    if (!raw) {
      const next = [...digits];
      next[index] = "";
      setDigits(next);
      onChange?.(next.join(""));
      return;
    }
    const startIndex = raw.length > 1 ? Math.max(0, index === 0 ? 0 : index) : index;
    updateDigits(startIndex, raw);
  }

  function handleKeyDown(index, event) {
    if (event.key === "Backspace") {
      event.preventDefault();
      if (digits[index]) {
        const next = [...digits];
        next[index] = "";
        setDigits(next);
        onChange?.(next.join(""));
        return;
      }
      if (index > 0) {
        const next = [...digits];
        next[index - 1] = "";
        setDigits(next);
        onChange?.(next.join(""));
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
    const clean = pasted.replace(/\\D/g, "").slice(0, MFA_LENGTH);
    if (!clean) return;
    setDigits(() => {
      const next = emptyDigits();
      clean.split("").forEach((digit, offset) => {
        next[offset] = digit;
      });
      return next;
    });
    onChange?.(clean);
    focusDigit(Math.min(MFA_LENGTH - 1, clean.length - 1));
  }

  return (
    <div
      className={`otp-digits mfa-digits${invalid ? " has-error" : ""}`}
      role="group"
      aria-label="Six-digit authenticator code"
      aria-describedby={`${id}-help`}
    >
      {digits.map((digit, index) => (
        <input
          key={index}
          ref={(element) => {
            inputRefs.current[index] = element;
          }}
          id={index === 0 ? id : undefined}
          name={index === 0 ? name : undefined}
          className={`otp-digit mfa-digit${digit ? " is-filled" : ""}`}
          value={digit}
          onChange={(event) => handleChange(index, event)}
          onKeyDown={(event) => handleKeyDown(index, event)}
          onPaste={(event) => handlePaste(index, event)}
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete={index === 0 ? "one-time-code" : "off"}
          maxLength={1}
          aria-label={`Authenticator code digit ${index + 1} of ${MFA_LENGTH}`}
          aria-invalid={invalid || undefined}
          disabled={disabled}
          required
        />
      ))}
    </div>
  );
}
