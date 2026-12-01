import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import postcss from "postcss";
import {
  THEME_STORAGE_KEY,
  normalizeThemePreference,
  persistThemePreference,
  readThemePreference,
  resolveTheme
} from "../src/themeModel.js";

function createStorage(initialValue = null) {
  let value = initialValue;
  return {
    getItem(key) {
      assert.equal(key, THEME_STORAGE_KEY);
      return value;
    },
    setItem(key, nextValue) {
      assert.equal(key, THEME_STORAGE_KEY);
      value = nextValue;
    }
  };
}

test("theme defaults to system and resolves the current operating-system preference", () => {
  const storage = createStorage();
  assert.equal(readThemePreference(storage), "system");
  assert.equal(resolveTheme("system", false), "light");
  assert.equal(resolveTheme("system", true), "dark");
});

test("explicit light and dark preferences do not follow operating-system changes", () => {
  assert.equal(resolveTheme("light", true), "light");
  assert.equal(resolveTheme("light", false), "light");
  assert.equal(resolveTheme("dark", true), "dark");
  assert.equal(resolveTheme("dark", false), "dark");
});

test("selected preferences persist and are restored on a new application load", () => {
  const storage = createStorage();
  for (const preference of ["light", "dark", "system"]) {
    assert.equal(persistThemePreference(storage, preference), true);
    assert.equal(readThemePreference(storage), preference);
  }
});

test("invalid saved preferences safely fall back to system", () => {
  assert.equal(normalizeThemePreference("sepia"), "system");
  assert.equal(readThemePreference(createStorage("sepia")), "system");
  assert.equal(resolveTheme("sepia", true), "dark");
});

test("unavailable or throwing storage does not prevent theme initialization or selection", () => {
  const unavailableStorage = {
    getItem() {
      throw new Error("storage is unavailable");
    },
    setItem() {
      throw new Error("storage is unavailable");
    }
  };
  assert.equal(readThemePreference(null), "system");
  assert.equal(readThemePreference(unavailableStorage), "system");
  assert.equal(persistThemePreference(null, "dark"), false);
  assert.equal(persistThemePreference(unavailableStorage, "dark"), false);
  assert.equal(resolveTheme("dark", false), "dark");
});

test("light and dark semantic tokens retain accessible text and control contrast", () => {
  const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
  const themes = [...css.matchAll(/(:root|\[data-theme="dark"\])\s*\{([^}]+)\}/g)];
  assert.match(css, /:focus-visible\s*\{\s*outline:\s*3px solid var\(--focus-ring\);\s*outline-offset:\s*2px;\s*\}/);
  assert.match(css, /\.navbar a:focus-visible,\s*\.navbar button:focus-visible\s*\{\s*outline-color:\s*var\(--focus-ring-navigation\);\s*\}/);
  const checks = [
    ["--text-primary", "--background", 4.5],
    ["--text-primary", "--surface", 4.5],
    ["--text-secondary", "--surface", 4.5],
    ["--text-muted", "--surface", 4.5],
    ["--text-link", "--background", 4.5],
    ["--text-inverse", "--action-primary", 4.5],
    ["--navigation-foreground", "--navigation-background", 4.5],
    ["--text-disabled", "--surface", 4.5],
    ["--border-input", "--input-background", 3],
    ["--border-strong", "--surface", 3],
    ["--color-success", "--color-success-soft", 4.5],
    ["--color-warning", "--color-warning-soft", 4.5],
    ["--color-danger", "--color-danger-soft", 4.5],
    ["--color-info", "--color-info-soft", 4.5]
  ];
  const focusSurfaces = [
    "--background",
    "--background-secondary",
    "--surface",
    "--surface-elevated",
    "--surface-muted",
    "--surface-soft",
    "--surface-hover",
    "--surface-selected",
    "--surface-success-subtle",
    "--input-background",
    "--tooltip-background",
    "--action-secondary",
    "--color-success-soft",
    "--color-warning-soft",
    "--color-danger-soft",
    "--color-info-soft"
  ];

  function luminance(hex) {
    const channels = hex.slice(1).match(/../g).map((channel) => parseInt(channel, 16) / 255);
    const linear = channels.map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  }

  function contrastRatio(first, second) {
    const values = [luminance(first), luminance(second)].sort((a, b) => b - a);
    return (values[0] + 0.05) / (values[1] + 0.05);
  }

  for (const [, selector, body] of themes) {
    const palette = Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, token, value]) => [token, value.trim()]));
    for (const [foreground, background, minimum] of checks) {
      const contrast = contrastRatio(palette[foreground], palette[background]);
      assert.ok(contrast >= minimum, `${selector}: ${foreground} on ${background} has contrast ${contrast.toFixed(2)}:1`);
    }

    for (const surface of focusSurfaces) {
      const contrast = contrastRatio(palette["--focus-ring"], palette[surface]);
      assert.ok(contrast >= 3, `${selector}: focus ring on ${surface} has contrast ${contrast.toFixed(2)}:1`);
    }

    const authBackgrounds = palette["--background-auth"].match(/#[\da-fA-F]{6}/g) || [];
    assert.ok(authBackgrounds.length > 0, `${selector}: authentication background colors are available for contrast checks`);
    for (const background of authBackgrounds) {
      const contrast = contrastRatio(palette["--focus-ring"], background);
      assert.ok(contrast >= 3, `${selector}: focus ring on authentication background ${background} has contrast ${contrast.toFixed(2)}:1`);
    }

    const navigationContrast = contrastRatio(palette["--focus-ring-navigation"], palette["--navigation-background"]);
    assert.ok(navigationContrast >= 3, `${selector}: navigation focus ring has contrast ${navigationContrast.toFixed(2)}:1`);
  }
});

test("reduced-motion preference limits theme and component transitions", () => {
  const root = postcss.parse(readFileSync(new URL("../src/index.css", import.meta.url), "utf8"));
  const reducedMotion = root.nodes.find((node) => node.type === "atrule" && node.params.includes("prefers-reduced-motion: reduce"));
  assert.ok(reducedMotion, "reduced-motion media query is present");
  const declarations = new Map();
  reducedMotion.walkDecls((declaration) => declarations.set(declaration.prop, declaration));
  assert.equal(declarations.get("transition-duration").value, ".01ms");
  assert.equal(declarations.get("transition-duration").important, true);
  assert.equal(declarations.get("animation-duration").value, ".01ms");
  assert.equal(declarations.get("animation-duration").important, true);
});
