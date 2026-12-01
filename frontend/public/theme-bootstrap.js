(() => {
  let preference = "system";
  try {
    const stored = window.localStorage.getItem("farmer-store-theme");
    if (stored === "light" || stored === "dark" || stored === "system") preference = stored;
  } catch {
    // System preference is used if saved preference storage is unavailable.
  }

  let systemPrefersDark = false;
  try {
    systemPrefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    // Light is the safe fallback if system preference detection is unavailable.
  }

  const theme = preference === "system" ? (systemPrefersDark ? "dark" : "light") : preference;
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.themePreference = preference;
  document.documentElement.style.colorScheme = theme;
})();
