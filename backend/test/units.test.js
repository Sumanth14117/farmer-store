const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseUnit,
  comparisonUnitKey,
  comparisonUnitLabel,
  pricePerBaseUnit,
  unitsAreComparable,
} = require("../units");

test("parseUnit recognises unambiguous mass, volume and count units", () => {
  assert.deepEqual(parseUnit("kg"), { unit: "kg", dimension: "mass", base_unit: "kg", amount_in_base: 1 });
  assert.deepEqual(parseUnit("250 g"), { unit: "250 g", dimension: "mass", base_unit: "kg", amount_in_base: 0.25 });
  assert.equal(parseUnit("500g").amount_in_base, 0.5);
  assert.equal(parseUnit("1.5 kg").amount_in_base, 1.5);
  assert.equal(parseUnit(" 250   G ").amount_in_base, 0.25);
  assert.equal(parseUnit("250 ml").amount_in_base, 0.25);
  assert.equal(parseUnit("250 ml").base_unit, "litre");
  assert.equal(parseUnit("litre").amount_in_base, 1);
  assert.equal(parseUnit("1 L").dimension, "volume");
  assert.equal(parseUnit("dozen").amount_in_base, 12);
  assert.equal(parseUnit("dozen").base_unit, "each");
  assert.equal(parseUnit("each").amount_in_base, 1);
});

test("parseUnit refuses anything whose relationship to a base unit would be a guess", () => {
  for (const unit of [
    "", "   ", null, undefined, "bunch", "packet", "crate", "500 g box", "1/2 kg", "1e3 kg",
    "0 kg", "0 g", "kg kg", "250", "-1 kg", "250 g.", "kg; DROP TABLE products",
    `${"9".repeat(20)} kg`, "x".repeat(41),
  ]) {
    assert.equal(parseUnit(unit), null, `${String(unit)} must not be normalised`);
  }
});

test("comparisonUnitKey groups by dimension and never mixes dimensions", () => {
  assert.equal(comparisonUnitKey("kg"), comparisonUnitKey("250 g"));
  assert.equal(comparisonUnitKey("500 g"), comparisonUnitKey("kg"));
  assert.equal(comparisonUnitKey("ml"), comparisonUnitKey("250 ml"));
  assert.equal(comparisonUnitKey("each"), comparisonUnitKey("dozen"));
  assert.notEqual(comparisonUnitKey("kg"), comparisonUnitKey("each"));
  assert.notEqual(comparisonUnitKey("kg"), comparisonUnitKey("litre"));
  assert.notEqual(comparisonUnitKey("bunch"), comparisonUnitKey("kg"));
  assert.equal(comparisonUnitKey("bunch"), comparisonUnitKey("Bunch"));
  assert.notEqual(comparisonUnitKey("bunch"), comparisonUnitKey("packet"));
});

test("comparisonUnitLabel reports the base unit, or the stated unit when not convertible", () => {
  assert.equal(comparisonUnitLabel("250 g"), "kg");
  assert.equal(comparisonUnitLabel("250 ml"), "litre");
  assert.equal(comparisonUnitLabel("dozen"), "each");
  assert.equal(comparisonUnitLabel("bunch"), "bunch");
});

test("pricePerBaseUnit converts stated prices without touching the stated price", () => {
  // ₹40.00 for 250 g == ₹160.00 per kg
  const small = pricePerBaseUnit(4000, "250 g");
  assert.equal(small.base_unit, "kg");
  assert.equal(small.amount_in_base, 0.25);
  assert.equal(small.price_per_base_unit, 160);
  // ₹65.00 for 500 g == ₹130.00 per kg
  assert.equal(pricePerBaseUnit(6500, "500 g").price_per_base_unit, 130);
  // ₹120.00 per kg stays ₹120.00 per kg
  assert.equal(pricePerBaseUnit(12000, "kg").price_per_base_unit, 120);
  // ₹60.00 per dozen == ₹5.00 each
  assert.equal(pricePerBaseUnit(6000, "dozen").price_per_base_unit, 5);
  // ₹45.00 for 250 ml == ₹180.00 per litre
  assert.equal(pricePerBaseUnit(4500, "250 ml").price_per_base_unit, 180);
  // Unconvertible or invalid input is never converted.
  assert.equal(pricePerBaseUnit(10000, "bunch"), null);
  assert.equal(pricePerBaseUnit(10000, "packet"), null);
  assert.equal(pricePerBaseUnit(-1, "kg"), null);
  assert.equal(pricePerBaseUnit(Number.NaN, "kg"), null);
  assert.equal(pricePerBaseUnit(Number.POSITIVE_INFINITY, "kg"), null);
});

test("unitsAreComparable only matches units in the same physical dimension", () => {
  assert.equal(unitsAreComparable("kg", "250 g"), true);
  assert.equal(unitsAreComparable("dozen", "each"), true);
  assert.equal(unitsAreComparable("kg", "each"), false);
  assert.equal(unitsAreComparable("bunch", "bunch"), false);
  assert.equal(unitsAreComparable("bunch", "kg"), false);
  assert.equal(unitsAreComparable("", "kg"), false);
});
