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


test("navigation collapses into a compact menu at tablet widths", () => {
  const root = postcss.parse(readFileSync(fileURLToPath(new URL("../src/index.css", import.meta.url)), "utf8"));
  const tablet = new Map();
  const desktop = new Map();
  root.walkAtRules("media", rule => {
    const width = /max-width:\s*(\d+)px/.exec(rule.params)?.[1];
    if (width === "820") rule.walkRules(nested => nested.walkDecls(declaration => tablet.set(`${nested.selector}:${declaration.prop}`, declaration.value)));
  });
  root.walkRules(rule => {
    if (rule.parent?.type === "atrule") return;
    rule.walkDecls(declaration => desktop.set(`${rule.selector}:${declaration.prop}`, declaration.value));
  });
  assert.equal(desktop.get(".nav-toggle:display"), "none", "the menu button is hidden on desktop");
  assert.equal(desktop.get(".nav-collapse:display"), "flex", "desktop navigation stays expanded");
  assert.equal(tablet.get(".nav-toggle:display"), "inline-flex", "a menu button replaces the link row on small screens");
  assert.equal(tablet.get(".nav-collapse:display"), "none", "the link row is collapsed until the menu is opened");
  assert.equal(tablet.get(".nav-collapse.is-open:display"), "block", "opening the menu reveals the navigation");
  assert.equal(tablet.get(".navbar:flex-direction"), "row", "the header keeps brand, menu button and theme on one bar");
});

test("single and multiple filtered results keep the normal card track width", () => {
  const root = postcss.parse(readFileSync(fileURLToPath(new URL("../src/index.css", import.meta.url)), "utf8"));
  let columns;
  root.walkRules(rule => {
    if (rule.selector !== ".product-grid" || rule.parent?.type === "atrule") return;
    rule.walkDecls("grid-template-columns", declaration => { columns = declaration.value; });
  });
  assert.match(columns, /auto-fill/, "auto-fill keeps empty tracks so one result cannot stretch");
  assert.match(columns, /minmax\(min\(100%, 240px\), 1fr\)/);
  assert.doesNotMatch(columns, /auto-fit/, "auto-fit would collapse the grid to a full-width single card");
});

test("long product categories and availability labels stay visually separate", () => {
  const root = postcss.parse(readFileSync(fileURLToPath(new URL("../src/index.css", import.meta.url)), "utf8"));
  const declarations = new Map();
  root.walkRules(rule => rule.walkDecls(declaration => declarations.set(`${rule.selector}:${declaration.prop}`, declaration.value)));
  assert.equal(declarations.get(".product-card .product-meta:flex-wrap"), "wrap");
  assert.equal(declarations.get(".product-card .product-meta > span:first-child:min-width"), "0");
  assert.match(declarations.get(".product-card .product-meta > span:first-child:overflow-wrap"), /anywhere/);
  assert.equal(declarations.get(".product-card .product-meta .status-pill:margin-left"), "auto");
});

test("the navigation toggle exposes its expanded state and target", () => {
  const navbar = readFileSync(fileURLToPath(new URL("../src/Navbar.jsx", import.meta.url)), "utf8");
  assert.match(navbar, /aria-expanded=\{menuState\.open\}/);
  assert.match(navbar, /aria-controls="main-navigation"/);
  assert.match(navbar, /aria-label=\{menuState\.open \? "Close navigation" : "Open navigation"\}/);
  assert.match(navbar, /id="main-navigation"/);
  assert.match(navbar, /className=\{`nav-collapse\$\{menuState\.open \? " is-open" : ""\}`\}/);
});
