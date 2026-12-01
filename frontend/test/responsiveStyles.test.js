import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import postcss from "postcss";

test("farmer summary cards switch to two columns on mobile", () => {
  const root = postcss.parse(readFileSync(fileURLToPath(new URL("../src/index.css", import.meta.url)), "utf8"));
  function columnsAt(width) {
    let columns;
    root.walkRules(".stats-grid.farmer-summary", rule => {
      let active = true;
      for (let parent = rule.parent; parent && parent.type !== "root"; parent = parent.parent) {
        if (parent.type !== "atrule" || parent.name !== "media") continue;
        const maxWidth = /max-width:\s*(\d+(?:\.\d+)?)px/.exec(parent.params);
        if (maxWidth && width > Number(maxWidth[1])) active = false;
      }
      if (active) rule.walkDecls("grid-template-columns", declaration => { columns = declaration.value; });
    });
    return columns;
  }
  assert.match(columnsAt(390), /repeat\(2,/);
  assert.match(columnsAt(768), /repeat\(4,/);
});


test("navigation stacks and wraps at tablet widths", () => {
  const root = postcss.parse(readFileSync(fileURLToPath(new URL("../src/index.css", import.meta.url)), "utf8"));
  const tablet = new Map();
  root.walkAtRules("media", rule => {
    if (!/max-width:\s*820px/.test(rule.params)) return;
    rule.walkRules(nested => nested.walkDecls(declaration => tablet.set(`${nested.selector}:${declaration.prop}`, declaration.value)));
  });
  assert.equal(tablet.get(".navbar:flex-direction"), "column");
  assert.equal(tablet.get(".nav-links:flex-wrap"), "wrap");
});
