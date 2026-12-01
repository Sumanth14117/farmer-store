import test from "node:test";
import assert from "node:assert/strict";
import {
  attributeControlId,
  attributeFieldLabel,
  attributeValueFromEvent
} from "../src/productAttributeValues.js";

const organic = { key: "organic", label: "Organic", type: "boolean" };
const farmingMethod = {
  key: "farming_method",
  label: "Farming method",
  type: "select",
  options: ["Conventional", "Organic", "Natural"]
};

test("category attributes keep unique control IDs and labels separate from select options", () => {
  assert.notEqual(attributeControlId(organic), attributeControlId(farmingMethod));
  assert.equal(attributeFieldLabel(organic), "Organic");
  assert.equal(attributeFieldLabel(farmingMethod), "Farming method");
});

test("checkbox and select changes preserve their distinct submitted values", () => {
  assert.equal(attributeValueFromEvent(organic, { target: { checked: true } }), true);
  assert.equal(attributeValueFromEvent(farmingMethod, { target: { value: "Organic" } }), "Organic");
});
