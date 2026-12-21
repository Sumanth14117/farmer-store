"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const manifest = require("../postgres/trigger-parity-manifest.json");
const triggerSql = fs.readFileSync(path.join(__dirname, "..", "postgres", "migrations", "0004_triggers.sql"), "utf8");
const functionSql = fs.readFileSync(path.join(__dirname, "..", "postgres", "migrations", "0003_trigger_functions.sql"), "utf8");

test("trigger parity manifest declares 90 source and 90 postgres triggers", () => {
  assert.equal(manifest.sourceTriggerCount, 90);
  assert.equal(manifest.postgresTriggerCount, 90);
  assert.equal(manifest.postgresFunctionCount, 90);
  assert.equal(manifest.triggers.length, 90);
});

test("0004_triggers.sql contains 90 CREATE TRIGGER statements", () => {
  const matches = triggerSql.match(/CREATE TRIGGER/gi) || [];
  assert.equal(matches.length, 90);
});

test("0003_trigger_functions.sql contains 90 function definitions", () => {
  const matches = functionSql.match(/CREATE (OR REPLACE )?FUNCTION/gi) || [];
  assert.equal(matches.length, 90);
});

test("every manifest trigger name appears in the SQL file", () => {
  for (const t of manifest.triggers) {
    assert.ok(
      triggerSql.includes(t.postgresTrigger),
      `Missing trigger: ${t.postgresTrigger}`
    );
    assert.ok(
      functionSql.includes(t.postgresFunction),
      `Missing function: ${t.postgresFunction}`
    );
  }
});

test("every manifest entry has required fields", () => {
  for (const t of manifest.triggers) {
    assert.ok(t.sourceTrigger, "sourceTrigger required");
    assert.ok(t.table, "table required");
    assert.ok(t.timing, "timing required");
    assert.ok(t.event, "event required");
    assert.ok(t.postgresTrigger, "postgresTrigger required");
    assert.ok(t.postgresFunction, "postgresFunction required");
  }
});

test("manifest trigger names are unique", () => {
  const names = manifest.triggers.map((t) => t.postgresTrigger);
  const unique = new Set(names);
  assert.equal(unique.size, names.length);
});

test("trigger timing values are valid", () => {
  const valid = new Set(["BEFORE", "AFTER", "INSTEAD OF"]);
  for (const t of manifest.triggers) {
    assert.ok(valid.has(t.timing), `Invalid timing: ${t.timing}`);
  }
});
