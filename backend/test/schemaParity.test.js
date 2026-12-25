"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  compareSchema,
  compareTriggers,
  compareFunctions,
  runSchemaParity,
  normalizeCheckExpression,
  normalizeKeyExpression,
  normalizeIndexDefinition,
  normalizeDefaultExpression,
  decodeTriggerType,
  hasPinnedSearchPath,
  hasPublicExecute,
  COMPATIBILITY_FUNCTIONS,
  REQUIRED_HELPER_FUNCTIONS,
  UNSUPPORTED_PARITY_DIMENSIONS,
} = require("../postgres/schemaParity");

function matchingManifest() {
  return {
    tables: [
      {
        name: "widgets",
        primaryKey: { name: "pk_widgets", columns: ["id"] },
        columns: [
          { name: "id", pgType: "INTEGER", identity: true, defaultPg: null, nullableSource: true },
          { name: "name", pgType: "VARCHAR(80)", identity: false, defaultPg: "'unnamed'", nullableSource: false },
          { name: "price", pgType: "NUMERIC(10,2)", identity: false, defaultPg: "0", nullableSource: false },
          { name: "created_at", pgType: "TIMESTAMPTZ", identity: false, defaultPg: "CURRENT_TIMESTAMP", nullableSource: true },
          { name: "owner_id", pgType: "INTEGER", identity: false, defaultPg: null, nullableSource: true },
          { name: "deleted_at", pgType: "TIMESTAMPTZ", identity: false, defaultPg: null, nullableSource: true },
        ],
        uniqueConstraints: [{ name: "uq_widgets_name", columns: ["name"] }],
        foreignKeys: [
          {
            name: "fk_widgets_owner",
            columns: ["owner_id"],
            references: { table: "public.owners", columns: ["id"] },
            onUpdate: "NO ACTION",
            onDelete: "CASCADE",
          },
        ],
        checks: [{ name: "ck_widgets_price", pgExpression: "(price >= (0)::numeric)" }],
      },
    ],
    indexes: [
      {
        name: "idx_widgets_name",
        table: "widgets",
        unique: false,
        keysPg: ["name", "created_at DESC"],
        predicatePg: "(deleted_at IS NULL)",
        sql: 'CREATE INDEX "idx_widgets_name" ON "public"."widgets" USING btree (name, created_at DESC) WHERE (deleted_at IS NULL);',
      },
    ],
  };
}

function matchingActual() {
  return {
    tables: ["widgets"],
    tableDetails: {
      widgets: {
        columns: [
          { name: "id", dataType: "integer", udtName: "int4", nullable: false, defaultValue: null, isIdentity: true, isGenerated: false },
          { name: "name", dataType: "character varying", udtName: "varchar", nullable: false, defaultValue: "'unnamed'::character varying", isIdentity: false, isGenerated: false },
          { name: "price", dataType: "numeric", udtName: "numeric", nullable: false, defaultValue: "0.00::numeric", isIdentity: false, isGenerated: false },
          { name: "created_at", dataType: "timestamp with time zone", udtName: "timestamptz", nullable: true, defaultValue: "now()", isIdentity: false, isGenerated: false },
          { name: "owner_id", dataType: "integer", udtName: "int4", nullable: true, defaultValue: null, isIdentity: false, isGenerated: false },
          { name: "deleted_at", dataType: "timestamp with time zone", udtName: "timestamptz", nullable: true, defaultValue: null, isIdentity: false, isGenerated: false },
        ],
        primaryKey: { name: "pk_widgets", columns: ["id"], definition: "PRIMARY KEY (id)" },
        uniqueConstraints: [{ name: "uq_widgets_name", columns: ["name"] }],
        foreignKeys: [
          {
            name: "fk_widgets_owner",
            columns: ["owner_id"],
            references: { table: "public.owners", columns: ["id"] },
            onUpdate: "NO ACTION",
            onDelete: "CASCADE",
          },
        ],
        checkConstraints: [
          { name: "ck_widgets_price", definition: "CHECK (((price >= (0)::numeric)))", columns: ["price"] },
        ],
        indexes: [
          {
            name: "idx_widgets_name",
            table: "widgets",
            accessMethod: "btree",
            unique: false,
            keys: ["name", "created_at DESC"],
            predicate: "(deleted_at IS NULL)",
          },
        ],
      },
    },
  };
}

test("schema parity compareSchema accepts normalized matching schema without claiming unsupported dimensions", () => {
  const manifest = matchingManifest();
  const actual = matchingActual();
  const result = compareSchema(manifest, actual);
  assert.equal(result.ok, true, JSON.stringify(result, null, 2));
  assert.ok(UNSUPPORTED_PARITY_DIMENSIONS.length > 0);
});

test("schema parity compareSchema reports table, column, type, nullability, constraint and index mismatches", () => {
  const manifest = matchingManifest();
  const actual = matchingActual();

  actual.tables.push("rogue_table");
  actual.tableDetails.widgets.columns.find((column) => column.name === "name").dataType = "integer";
  actual.tableDetails.widgets.columns.find((column) => column.name === "deleted_at").nullable = false;
  actual.tableDetails.widgets.primaryKey = { name: "pk_other", columns: ["id"] };
  actual.tableDetails.widgets.uniqueConstraints = [];
  actual.tableDetails.widgets.foreignKeys[0].references = { table: "owners", columns: ["other_id"] };
  actual.tableDetails.widgets.checkConstraints[0].definition = "CHECK ((price > 0))";
  actual.tableDetails.widgets.indexes[0].predicate = "(active = true)";

  const result = compareSchema(manifest, actual);
  assert.equal(result.ok, false);
  assert.deepEqual(result.unexpectedTables, ["rogue_table"]);
  assert.equal(result.typeMismatches.length, 1);
  assert.equal(result.typeMismatches[0].column, "name");
  assert.equal(result.nullabilityMismatches.some((item) => item.column === "deleted_at"), true);
  assert.equal(result.missingPrimaryKeys.length, 1);
  assert.equal(result.missingUniqueConstraints.length, 1);
  assert.equal(result.foreignKeyMismatches.length, 1);
  assert.equal(result.checkConstraintMismatches.length, 1);
  assert.equal(result.indexDefinitionMismatches.length, 1);
});

test("schema parity normalization handles PostgreSQL casts, checks, defaults, index keys and definitions", () => {
  assert.equal(
    normalizeCheckExpression("price >= 0 AND price <= 100"),
    normalizeCheckExpression("(price >= (0)::numeric) AND (price <= (100)::numeric)")
  );
  assert.equal(normalizeCheckExpression("x BETWEEN 1 AND 5").includes(">="), true);
  assert.equal(normalizeCheckExpression("provider IN ('a','b')").includes("any array["), true);
  assert.equal(normalizeCheckExpression('("status")::text = \'active\'::text'), normalizeCheckExpression("status = 'active'"));
  assert.equal(normalizeKeyExpression('"products"."created_at" DESC'), "products.created_at desc");
  assert.equal(
    normalizeIndexDefinition('CREATE INDEX "idx" ON "public"."t" USING btree ("a" DESC) WHERE (x > 0)'),
    normalizeIndexDefinition('CREATE INDEX idx ON public.t USING btree (a DESC) WHERE ((x > 0))')
  );
  assert.equal(normalizeDefaultExpression("'INR'::text"), normalizeDefaultExpression("'INR'"));
  assert.equal(normalizeDefaultExpression("now()"), normalizeDefaultExpression("CURRENT_TIMESTAMP"));
  assert.equal(normalizeDefaultExpression("false"), normalizeDefaultExpression("FALSE"));
  assert.equal(normalizeDefaultExpression("('[]'::jsonb)"), "'[]'::jsonb");
  assert.equal(normalizeDefaultExpression("0.00::numeric"), "0");
  assert.deepEqual(decodeTriggerType(7), { timing: "BEFORE", level: "ROW", events: ["INSERT"] });
  assert.deepEqual(decodeTriggerType(17), { timing: "AFTER", level: "ROW", events: ["UPDATE"] });
  assert.deepEqual(decodeTriggerType(11), { timing: "BEFORE", level: "ROW", events: ["DELETE"] });
  assert.equal(hasPinnedSearchPath(["search_path=pg_catalog, pg_temp"]), true);
  assert.equal(hasPinnedSearchPath(["search_path=public"]), false);
  assert.equal(hasPublicExecute("{=X/postgres,farmer_store_runtime=X/postgres}"), true);
  assert.equal(hasPublicExecute("farmer_store_migrator=X/farmer_store_migrator,=X/farmer_store_migrator"), true);
  assert.equal(hasPublicExecute("farmer_store_migrator=X/farmer_store_migrator,farmer_store_runtime=X/farmer_store_migrator"), false);
  assert.equal(hasPublicExecute(null), true);
});

test("schema parity detects default, identity and generated column mismatches", () => {
  const manifest = matchingManifest();
  const actual = matchingActual();
  actual.tableDetails.widgets.columns.find((c) => c.name === "id").isIdentity = false;
  actual.tableDetails.widgets.columns.find((c) => c.name === "name").defaultValue = "'other'::text";
  actual.tableDetails.widgets.columns.find((c) => c.name === "price").isGenerated = true;

  const result = compareSchema(manifest, actual);
  assert.equal(result.ok, false);
  assert.equal(result.identityMismatches.length, 1);
  assert.equal(result.identityMismatches[0].column, "id");
  assert.equal(result.defaultMismatches.length, 1);
  assert.equal(result.defaultMismatches[0].column, "name");
  assert.equal(result.generatedColumnMismatches.length, 1);
  assert.equal(result.generatedColumnMismatches[0].column, "price");
});

test("schema parity compareTriggers and compareFunctions enforce definitions and security properties", () => {
  const triggerManifest = {
    triggers: [
      {
        table: "widgets",
        timing: "BEFORE",
        event: "DELETE",
        postgresTrigger: "widgets_no_delete",
        postgresFunction: "fs_trg_widgets_no_delete",
      },
    ],
  };

  const validTriggers = [
    {
      name: "widgets_no_delete",
      table: "widgets",
      functionSchema: "public",
      functionName: "fs_trg_widgets_no_delete",
      timing: "BEFORE",
      level: "ROW",
      events: ["DELETE"],
      enabled: "O",
    },
  ];
  assert.equal(compareTriggers(triggerManifest, validTriggers, "public").ok, true);

  const badTriggers = [
    {
      name: "widgets_no_delete",
      table: "widgets",
      functionSchema: "public",
      functionName: "fs_trg_wrong",
      timing: "AFTER",
      level: "ROW",
      events: ["DELETE"],
      enabled: "D",
    },
    {
      name: "rogue_trigger",
      table: "widgets",
      functionSchema: "public",
      functionName: "fs_trg_rogue",
      timing: "BEFORE",
      level: "ROW",
      events: ["INSERT"],
      enabled: "O",
    },
  ];
  const trigDiff = compareTriggers(triggerManifest, badTriggers, "public");
  assert.equal(trigDiff.ok, false);
  assert.equal(trigDiff.triggerDefinitionMismatches.length, 1);
  assert.equal(trigDiff.unexpectedTriggers.length, 1);

  const secureFunctions = [
    {
      name: "fs_trg_widgets_no_delete",
      securityDefiner: false,
      config: ["search_path=pg_catalog, pg_temp"],
      acl: "farmer_store_migrator=X/farmer_store_migrator",
    },
    ...REQUIRED_HELPER_FUNCTIONS.map((name) => ({
      name,
      securityDefiner: false,
      config: ["search_path=pg_catalog, pg_temp"],
      acl: "farmer_store_migrator=X/farmer_store_migrator",
    })),
    ...COMPATIBILITY_FUNCTIONS.map((name) => ({
      name,
      securityDefiner: false,
      config: ["search_path=pg_catalog, pg_temp"],
      acl: "farmer_store_migrator=X/farmer_store_migrator",
    })),
  ];
  const validFnResult = compareFunctions(triggerManifest, secureFunctions);
  assert.equal(validFnResult.ok, true);
  assert.equal(validFnResult.compatibilityFunctionsUnpinnedSearchPath.length, 0);

  const unpinnedCompatResult = compareFunctions(
    triggerManifest,
    secureFunctions.map((fn) =>
      fn.name === "json_valid" ? { ...fn, config: null } : fn
    )
  );
  assert.equal(unpinnedCompatResult.ok, false);
  assert.deepEqual(unpinnedCompatResult.compatibilityFunctionsUnpinnedSearchPath, ["json_valid"]);

  const insecureFunctions = secureFunctions.map((fn) =>
    fn.name === "fs_trg_widgets_no_delete"
      ? { ...fn, securityDefiner: true, config: null, acl: "{=X/postgres}" }
      : fn
  );
  const badFnResult = compareFunctions(triggerManifest, insecureFunctions);
  assert.equal(badFnResult.ok, false);
  assert.equal(badFnResult.functionSecurityMismatches.length, 1);
  assert.deepEqual(badFnResult.functionSecurityMismatches[0].issues, [
    "security_definer_must_be_invoker",
    "search_path_not_pinned_to_pg_catalog_pg_temp",
    "public_execute_granted",
  ]);
});

test("schema parity runSchemaParity fails closed on migration checksum, missing migrations, trigger/function counts and lists unsupported dimensions", async () => {
  const queries = [];
  const client = {
    async query(sql, params) {
      const text = String(sql);
      queries.push({ text, params });
      if (text.includes("FROM information_schema.tables")) {
        return { rows: [{ table_name: "widgets" }] };
      }
      if (text.includes("FROM information_schema.columns")) {
        return { rows: [
          { table_name: "widgets", column_name: "id", data_type: "integer", udt_name: "int4", is_nullable: "NO", column_default: null, is_identity: "YES", is_generated: "NEVER" },
          { table_name: "widgets", column_name: "name", data_type: "character varying", udt_name: "varchar", is_nullable: "NO", column_default: "'unnamed'::character varying", is_identity: "NO", is_generated: "NEVER" },
          { table_name: "widgets", column_name: "price", data_type: "numeric", udt_name: "numeric", is_nullable: "NO", column_default: "0.00::numeric", is_identity: "NO", is_generated: "NEVER" },
          { table_name: "widgets", column_name: "created_at", data_type: "timestamp with time zone", udt_name: "timestamptz", is_nullable: "YES", column_default: "now()", is_identity: "NO", is_generated: "NEVER" },
          { table_name: "widgets", column_name: "owner_id", data_type: "integer", udt_name: "int4", is_nullable: "YES", column_default: null, is_identity: "NO", is_generated: "NEVER" },
          { table_name: "widgets", column_name: "deleted_at", data_type: "timestamp with time zone", udt_name: "timestamptz", is_nullable: "YES", column_default: null, is_identity: "NO", is_generated: "NEVER" },
        ] };
      }
      if (text.includes("FROM pg_constraint")) {
        return { rows: [
          { table_name: "widgets", constraint_name: "pk_widgets", constraint_type: "p", definition: "PRIMARY KEY (id)", columns: ["id"], reference_table: null, reference_columns: null, update_action: null, delete_action: null },
          { table_name: "widgets", constraint_name: "uq_widgets_name", constraint_type: "u", definition: "UNIQUE (name)", columns: ["name"], reference_table: null, reference_columns: null, update_action: null, delete_action: null },
          { table_name: "widgets", constraint_name: "fk_widgets_owner", constraint_type: "f", definition: "FOREIGN KEY (owner_id) REFERENCES owners(id) ON DELETE CASCADE", columns: ["owner_id"], reference_table: "owners", reference_columns: ["id"], update_action: "a", delete_action: "c" },
          { table_name: "widgets", constraint_name: "ck_widgets_price", constraint_type: "c", definition: "CHECK ((price >= (0)::numeric))", columns: ["price"], reference_table: null, reference_columns: null, update_action: null, delete_action: null },
        ] };
      }
      if (text.includes("FROM pg_index")) {
        return { rows: [{
          table_name: "widgets",
          indexname: "idx_widgets_name",
          access_method: "btree",
          is_unique: false,
          predicate: "(deleted_at IS NULL)",
          key_expressions: ["name", "created_at DESC"],
          indexdef: "CREATE INDEX idx_widgets_name ON public.widgets USING btree (name, created_at DESC) WHERE (deleted_at IS NULL)",
        }] };
      }
      if (text.includes("FROM pg_trigger")) {
        return {
          rows: Array.from({ length: 12 }, (_, idx) => ({
            trigger_name: `trg_${idx}`,
            table_name: "widgets",
            function_schema: "public",
            function_name: `fs_trg_${idx}`,
            trigger_type: 7,
            enabled: "O",
            definition: `CREATE TRIGGER trg_${idx} BEFORE INSERT ON public.widgets FOR EACH ROW EXECUTE FUNCTION fs_trg_${idx}()`,
          })),
        };
      }
      if (text.includes("FROM pg_proc")) {
        return {
          rows: Array.from({ length: 7 }, (_, idx) => ({
            function_name: `fs_trg_${idx}`,
            security_definer: false,
            config: ["search_path=pg_catalog, pg_temp"],
            acl: "migrator=X/migrator",
            acl_is_null: false,
            language: "plpgsql",
            return_type: "trigger",
          })),
        };
      }
      if (text.includes("FROM postgres_schema_migrations")) {
        return { rows: [{ version: 1, name: "tampered-name", checksum: "tampered-checksum" }] };
      }
      throw new Error(`Unexpected parity query: ${text}`);
    },
  };

  const manifest = matchingManifest();

  const result = await runSchemaParity({
    client,
    manifest,
    triggerManifest: { postgresTriggerCount: 90, postgresFunctionCount: 90 },
    schema: "public",
  });

  assert.equal(result.ok, false);
  assert.equal(result.expectedTriggerCount, 90);
  assert.equal(result.actualTriggerCount, 12);
  assert.equal(result.triggerCountMismatch, true);
  assert.equal(result.expectedFunctionCount, 90);
  assert.equal(result.actualFunctionCount, 7);
  assert.equal(result.functionCountMismatch, true);
  assert.equal(result.migrationOk, false);
  assert.equal(result.migrationChecksumMismatches.length, 1);
  assert.equal(result.missingMigrations.length, 13);
  assert.equal(result.unsupportedDimensions.length, UNSUPPORTED_PARITY_DIMENSIONS.length);
  assert.equal(queries.some((entry) => entry.text.includes("postgres_schema_migrations")), true);
});
