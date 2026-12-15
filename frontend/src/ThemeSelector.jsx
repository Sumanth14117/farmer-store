import { useTheme } from "./themeContext";

function SunIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="3.6" />
      <path d="M12 2.6v2.1M12 19.3v2.1M4.4 4.4l1.5 1.5M18.1 18.1l1.5 1.5M2.6 12h2.1M19.3 12h2.1M4.4 19.6l1.5-1.5M18.1 5.9l1.5-1.5" />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M20.4 14.7A8.4 8.4 0 0 1 9.3 3.6a8.4 8.4 0 1 0 11.1 11.1Z" />
    </svg>
  );
}

// Compact two-icon theme control. The sliding circular highlight follows the
// resolved theme. Clicking either icon sets an explicit light or dark
// preference; "system" stays available as the stored/default preference.
export default function ThemeSelector({ className = "" }) {
  const { theme, setPreference } = useTheme();
  return (
    <div
      className={`theme-control ${className}`.trim()}
      role="group"
      aria-label="Color theme"
      data-active={theme}>
      <span className="theme-control-thumb" aria-hidden="true" />
      <button
        type="button"
        className="theme-control-option"
        aria-label="Use light theme"
        aria-pressed={theme === "light"}
        title="Light theme"
        onClick={() => setPreference("light")}>
        <SunIcon />
      </button>
      <button
        type="button"
        className="theme-control-option"
        aria-label="Use dark theme"
        aria-pressed={theme === "dark"}
        title="Dark theme"
        onClick={() => setPreference("dark")}>
        <MoonIcon />
      </button>
    </div>
  );
}
