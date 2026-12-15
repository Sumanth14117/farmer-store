import { useState } from "react";

// The visibility toggle must not sit inside the <label>. Its text would then
// join the input's accessible name ("Password Show password").
export default function AuthPasswordField({ id, label, value, onChange, autoComplete, required = true, minLength, maxLength = 128, hint }) {
  const [visible, setVisible] = useState(false);
  const toggleLabel = `${visible ? "Hide" : "Show"} ${label.toLowerCase()}`;
  const hintId = hint ? `${id}-hint` : undefined;

  return (
    <div className="auth-field">
      <label htmlFor={id}>{label}</label>
      <span className="auth-password-field">
        <input
          id={id}
          type={visible ? "text" : "password"}
          value={value}
          onChange={onChange}
          autoComplete={autoComplete}
          required={required}
          minLength={minLength}
          maxLength={maxLength}
          aria-describedby={hintId}
        />
        <button
          className="auth-password-toggle"
          type="button"
          aria-label={toggleLabel}
          aria-controls={id}
          aria-pressed={visible}
          onClick={() => setVisible((current) => !current)}
        >
          {visible ? "Hide" : "Show"}
        </button>
      </span>
      {hint && <p id={hintId} className="auth-field-hint">{hint}</p>}
    </div>
  );
}
