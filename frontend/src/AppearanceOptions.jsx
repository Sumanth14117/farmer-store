import { useTheme } from "./themeContext";

const OPTIONS = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

// Secondary appearance control for the account popover. The compact navbar
// control stays a two-icon pill; this is the only place System can be selected
// again after an explicit Light or Dark choice.
export default function AppearanceOptions() {
  const { preference, setPreference } = useTheme();
  return (
    <div className="nav-appearance" role="group" aria-label="Appearance">
      <span className="nav-appearance-label" id="nav-appearance-label">Appearance</span>
      <div className="nav-appearance-options" role="group" aria-labelledby="nav-appearance-label">
        {OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            className="nav-appearance-option"
            aria-pressed={preference === option.value}
            onClick={() => setPreference(option.value)}>
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}
