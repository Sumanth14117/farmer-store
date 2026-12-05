// Phase 3 price comparison needs to answer "which farmer is cheaper" without pretending that
// a price stated for 250 g is comparable to a price stated for one kilogram. This module is a
// pure, database-free description of the sale units the marketplace accepts. It never rewrites
// a stored product: the stated price and unit stay exactly as the farmer entered them, and a
// normalised per-base-unit figure is derived for comparison only.
//
// Only units whose physical relationship is unambiguous are converted:
//   mass    -> grams / kilograms / milligrams, reported per kilogram
//   volume  -> millilitres / litres, reported per litre
//   count   -> each / piece / dozen, reported per single item
// Anything else (bunch, packet, crate, an unrecognised spelling) is deliberately left alone.
// Two offers in different dimensions (₹/kg against ₹/each) are never placed in one group, and
// an unrecognised unit is only ever compared with the identical unit.

const DIMENSIONS = Object.freeze({ MASS: "mass", VOLUME: "volume", COUNT: "count" });

const BASE_UNITS = Object.freeze({
  [DIMENSIONS.MASS]: "kg",
  [DIMENSIONS.VOLUME]: "litre",
  [DIMENSIONS.COUNT]: "each",
});

// Factor is "how much of the base unit one of this unit contains".
const UNIT_TABLE = new Map([
  ["mg", [DIMENSIONS.MASS, 0.000001]],
  ["milligram", [DIMENSIONS.MASS, 0.000001]],
  ["milligrams", [DIMENSIONS.MASS, 0.000001]],
  ["g", [DIMENSIONS.MASS, 0.001]],
  ["gm", [DIMENSIONS.MASS, 0.001]],
  ["gram", [DIMENSIONS.MASS, 0.001]],
  ["grams", [DIMENSIONS.MASS, 0.001]],
  ["kg", [DIMENSIONS.MASS, 1]],
  ["kgs", [DIMENSIONS.MASS, 1]],
  ["kilo", [DIMENSIONS.MASS, 1]],
  ["kilogram", [DIMENSIONS.MASS, 1]],
  ["kilograms", [DIMENSIONS.MASS, 1]],
  ["ml", [DIMENSIONS.VOLUME, 0.001]],
  ["millilitre", [DIMENSIONS.VOLUME, 0.001]],
  ["millilitres", [DIMENSIONS.VOLUME, 0.001]],
  ["milliliter", [DIMENSIONS.VOLUME, 0.001]],
  ["milliliters", [DIMENSIONS.VOLUME, 0.001]],
  ["l", [DIMENSIONS.VOLUME, 1]],
  ["lt", [DIMENSIONS.VOLUME, 1]],
  ["litre", [DIMENSIONS.VOLUME, 1]],
  ["litres", [DIMENSIONS.VOLUME, 1]],
  ["liter", [DIMENSIONS.VOLUME, 1]],
  ["liters", [DIMENSIONS.VOLUME, 1]],
  ["each", [DIMENSIONS.COUNT, 1]],
  ["ea", [DIMENSIONS.COUNT, 1]],
  ["pc", [DIMENSIONS.COUNT, 1]],
  ["pcs", [DIMENSIONS.COUNT, 1]],
  ["piece", [DIMENSIONS.COUNT, 1]],
  ["pieces", [DIMENSIONS.COUNT, 1]],
  ["dozen", [DIMENSIONS.COUNT, 12]],
  ["dozens", [DIMENSIONS.COUNT, 12]],
]);

const MAX_STATED_AMOUNT = 1_000_000;

function cleanUnit(value) {
  return String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Parses a stated sale unit such as "kg", "250 g", "1.5 litre" or "dozen".
 * Returns null when the unit is absent, malformed, or not in a known dimension.
 */
function parseUnit(unit) {
  const cleaned = cleanUnit(unit);
  if (!cleaned || cleaned.length > 40) return null;
  // One optional numeric amount followed by one alphabetic unit token. "250g" and "250 g"
  // are both accepted; fractions, ranges and composite descriptions ("500 g box") are not,
  // because their relationship to a base unit would be a guess.
  const match = /^(\d+(?:\.\d{1,6})?)?\s*([a-z]+)$/.exec(cleaned);
  if (!match) return null;
  const definition = UNIT_TABLE.get(match[2]);
  if (!definition) return null;
  const amount = match[1] === undefined ? 1 : Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_STATED_AMOUNT) return null;
  const [dimension, factor] = definition;
  const amountInBase = amount * factor;
  if (!Number.isFinite(amountInBase) || amountInBase <= 0) return null;
  return {
    unit: cleaned,
    dimension,
    base_unit: BASE_UNITS[dimension],
    amount_in_base: Number(amountInBase.toFixed(9)),
  };
}

/**
 * Grouping key for comparable offers. Products with the same normalised name and category are
 * grouped by physical dimension (mass, volume, count) so "kg" and "250 g" meet; anything else
 * keeps its exact stated spelling, so "bunch" never meets "kg" or another unrecognised unit.
 */
function comparisonUnitKey(unit) {
  const parsed = parseUnit(unit);
  return parsed ? `dimension:${parsed.dimension}` : `unit:${cleanUnit(unit) || "kg"}`;
}

/**
 * Price per base unit in major currency units (₹ per kg / litre / each).
 * `priceMinor` is the stored integer minor-unit price. Returns null when the unit cannot be
 * normalised, so the caller compares the stated price only.
 */
function pricePerBaseUnit(priceMinor, unit) {
  const parsed = parseUnit(unit);
  if (!parsed) return null;
  const minor = Number(priceMinor);
  if (!Number.isFinite(minor) || minor < 0) return null;
  const perBaseMinor = minor / parsed.amount_in_base;
  if (!Number.isFinite(perBaseMinor)) return null;
  return {
    base_unit: parsed.base_unit,
    amount_in_base: parsed.amount_in_base,
    // Two decimal places is the marketplace's price precision; the unrounded value is used
    // for ordering so offers that display the same amount are still ranked deterministically.
    price_per_base_unit: Math.round(perBaseMinor) / 100,
    unrounded: perBaseMinor / 100,
  };
}

/** The unit shown as the group's comparison unit: base unit when convertible, else stated. */
function comparisonUnitLabel(unit) {
  const parsed = parseUnit(unit);
  return parsed ? parsed.base_unit : (cleanUnit(unit) || "kg");
}

/** True when the two stated units share a physical dimension and can be normalised together. */
function unitsAreComparable(left, right) {
  const a = parseUnit(left);
  const b = parseUnit(right);
  return Boolean(a && b && a.dimension === b.dimension);
}

module.exports = {
  DIMENSIONS,
  BASE_UNITS,
  parseUnit,
  comparisonUnitKey,
  comparisonUnitLabel,
  pricePerBaseUnit,
  unitsAreComparable,
  cleanUnit,
};
