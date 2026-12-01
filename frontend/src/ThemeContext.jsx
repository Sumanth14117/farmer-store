import { useCallback, useEffect, useMemo, useState } from "react";
import { ThemeContext } from "./themeContext";
import {
  normalizeThemePreference,
  persistThemePreference,
  readThemePreference,
  resolveTheme
} from "./themeModel";

function getLocalStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function getSystemPreference() {
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}

export function ThemeProvider({ children }) {
  const [preference, setPreference] = useState(() => readThemePreference(getLocalStorage()));
  const [systemPrefersDark, setSystemPrefersDark] = useState(getSystemPreference);
  const theme = resolveTheme(preference, systemPrefersDark);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.dataset.themePreference = preference;
    root.style.colorScheme = theme;
  }, [preference, theme]);

  useEffect(() => {
    let media;
    try {
      media = window.matchMedia("(prefers-color-scheme: dark)");
    } catch {
      return undefined;
    }

    const updateSystemPreference = (event) => setSystemPrefersDark(event.matches);
    if (media.addEventListener) {
      media.addEventListener("change", updateSystemPreference);
      return () => media.removeEventListener("change", updateSystemPreference);
    }
    media.addListener(updateSystemPreference);
    return () => media.removeListener(updateSystemPreference);
  }, []);

  const selectPreference = useCallback((nextPreference) => {
    const normalized = normalizeThemePreference(nextPreference);
    persistThemePreference(getLocalStorage(), normalized);
    setPreference(normalized);
  }, []);

  const value = useMemo(() => ({ preference, theme, setPreference: selectPreference }), [preference, theme, selectPreference]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
