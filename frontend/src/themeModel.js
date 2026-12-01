export const THEME_STORAGE_KEY = "farmer-store-theme";
export const THEME_PREFERENCES = ["light", "dark", "system"];

export function normalizeThemePreference(value) {
  return THEME_PREFERENCES.includes(value) ? value : "system";
}

export function readThemePreference(storage) {
  try {
    return normalizeThemePreference(storage?.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

export function persistThemePreference(storage, preference) {
  try {
    storage?.setItem(THEME_STORAGE_KEY, normalizeThemePreference(preference));
    return Boolean(storage);
  } catch {
    return false;
  }
}

export function resolveTheme(preference, systemPrefersDark) {
  const normalized = normalizeThemePreference(preference);
  return normalized === "system" ? (systemPrefersDark ? "dark" : "light") : normalized;
}
