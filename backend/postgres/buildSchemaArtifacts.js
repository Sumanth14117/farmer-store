"use strict";

// Builds the checked-in PostgreSQL DDL, machine-readable mapping manifest and
// trigger backlog from the extracted SQLite schema inventory. The generator is
// intentionally offline: callers pass a JSON inventory produced by inspecting a
// disposable SQLite database, never the protected application database.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const IDENTITY_SOURCE_RE = /\bAUTOINCREMENT\b/i;
const BOOLEAN_CHECK_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s+IN\s*\(\s*0\s*,\s*1\s*\)$/i;
const JSON_CHECK_RE = /^json_valid\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)$/i;

function sha256(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function normalizeWhitespace(sql) {
  return String(sql).replace(/\s+/g, " ").trim();
}

function stripTableOuter(sql) {
  const open = sql.indexOf("(");
  const close = sql.lastIndexOf(")");
  if (open < 0 || close <= open) throw new Error("Unable to parse CREATE TABLE statement.");
  return sql.slice(open + 1, close);
}

function splitTopLevel(body) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === quote) {
        if (body[i + 1] === quote) i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(body.slice(start).trim());
  return parts.filter(Boolean);
}

function extractCheckExpressions(sql) {
  const checks = [];
  let quote = null;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (quote) {
      if (ch === quote) {
        if (sql[i + 1] === quote) i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if ((ch === "C" || ch === "c") && /^check\b/i.test(sql.slice(i, i + 5))) {
      let j = i + 5;
      while (/\s/.test(sql[j] || "")) j += 1;
      if (sql[j] !== "(") continue;
      const start = j + 1;
      let depth = 1;
      let innerQuote = null;
      j += 1;
      for (; j < sql.length && depth > 0; j += 1) {
        const c = sql[j];
        if (innerQuote) {
          if (c === innerQuote) {
            if (sql[j + 1] === innerQuote) j += 1;
            else innerQuote = null;
          }
        } else if (c === "'" || c === '"') innerQuote = c;
        else if (c === "(") depth += 1;
        else if (c === ")") depth -= 1;
      }
      if (depth !== 0) throw new Error("Unbalanced CHECK expression.");
      checks.push(normalizeWhitespace(sql.slice(start, j - 1)));
      i = j - 1;
    }
  }
  return checks;
}

function parseColumnAttributes(part) {
  const match = /^"([A-Za-z_][A-Za-z0-9_]*)"|^([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
  if (!match) throw new Error(`Unable to parse column definition: ${part.slice(0, 80)}`);
  const name = match[1] || match[2];
  const afterName = part.slice(match[0].length).trim();
  const typeMatch = /^([A-Za-z]+)/.exec(afterName);
  if (!typeMatch) throw new Error(`Missing column type for ${name}`);
  const sourceType = typeMatch[1].toUpperCase();
  const rest = afterName.slice(typeMatch[0].length);
  const defaultMatch = /\bDEFAULT\s+('(?:''|[^'])*'|CURRENT_TIMESTAMP|-?\d+(?:\.\d+)?|[A-Za-z_][A-Za-z0-9_]*)/i.exec(rest);
  return {
    name,
    sourceType,
    autoincrement: IDENTITY_SOURCE_RE.test(rest),
    defaultSource: defaultMatch ? defaultMatch[1] : null,
  };
}

function isTableConstraint(part) {
  return /^(?:PRIMARY\s+KEY|UNIQUE\s*\(|CHECK\s*\(|CONSTRAINT\b|FOREIGN\s+KEY)/i.test(part);
}

function transformExpression(expression, tableModel) {
  let out = normalizeWhitespace(expression);
  out = out.replace(
    /typeof\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*=\s*'integer'/gi,
    (_, column) => `(${column} IS NOT NULL)`
  );
  out = out.replace(
    /([A-Za-z_][A-Za-z0-9_]*)\s+NOT\s+GLOB\s+'\*\[\^0-9\]\*'/gi,
    (_, column) => `${column} !~ '[^0-9]'`
  );
  out = out.replace(
    /([A-Za-z_][A-Za-z0-9_]*)\s+GLOB\s+'\[A-Z\]\[A-Z\]\[A-Z\]'/gi,
    (_, column) => `${column} ~ '^[A-Z]{3}$'`
  );
  if (/\bGLOB\b/i.test(out)) throw new Error(`Unconverted GLOB expression: ${out}`);
  const boolColumns = tableModel.booleanColumns || [];
  for (const column of boolColumns) {
    const re1 = new RegExp(`\\b${column}\\s*=\\s*1\\b`, "g");
    const re0 = new RegExp(`\\b${column}\\s*=\\s*0\\b`, "g");
    out = out.replace(re1, `${column} = TRUE`).replace(re0, `${column} = FALSE`);
  }
  if (/IS\s+NOT\s+NULL\s*\)\s*\+/i.test(out)) {
    out = out.replace(
      /\(([A-Za-z_][A-Za-z0-9_]*)\s+IS\s+NOT\s+NULL\)/gi,
      "(($1) IS NOT NULL)::integer"
    );
  }
  if (/\btypeof\s*\(/i.test(out)) throw new Error(`Unconverted typeof expression: ${out}`);
  return out;
}

function indexKeyList(keyPart) {
  return splitTopLevel(keyPart).map((key) => {
    const trimmed = normalizeWhitespace(key);
    const nocase = /^([A-Za-z_][A-Za-z0-9_]*)\s+COLLATE\s+NOCASE(\s+DESC)?$/i.exec(trimmed);
    if (nocase) return `lower(${nocase[1]})${nocase[2] ? " DESC" : ""}`;
    if (/COLLATE\s+NOCASE/i.test(trimmed)) throw new Error(`Unhandled NOCASE index key: ${trimmed}`);
    return trimmed;
  });
}

function parseIndexDefinition(index) {
  const sql = normalizeWhitespace(index.sql);
  const prefix = /^CREATE\s+(UNIQUE\s+)?INDEX\s+([^\s]+)\s+ON\s+([^\s]+)\s*\(/i.exec(sql);
  if (!prefix) throw new Error(`Unable to parse index SQL for ${index.name}`);
  const unique = Boolean(prefix[1]);
  const parsedName = prefix[2].replace(/^"|"$/g, "");
  const table = prefix[3].replace(/^"|"$/g, "");
  const keyOpen = prefix.index + prefix[0].length - 1;
  let depth = 0;
  let quote = null;
  let keyClose = -1;
  for (let i = keyOpen; i < sql.length; i += 1) {
    const ch = sql[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        keyClose = i;
        break;
      }
    }
  }
  if (keyClose < 0) throw new Error(`Unbalanced index key list for ${index.name}`);
  const keySource = sql.slice(keyOpen + 1, keyClose).trim();
  const tail = sql.slice(keyClose + 1).trim();
  let predicateSource = null;
  if (tail) {
    const whereMatch = /^WHERE\s+([\s\S]+)$/i.exec(tail);
    if (!whereMatch) throw new Error(`Unexpected index tail for ${index.name}: ${tail}`);
    predicateSource = whereMatch[1].trim();
  }
  return {
    name: index.name,
    parsedName,
    table,
    unique,
    keySource,
    predicateSource,
  };
}

function mapColumnType(tableName, column, tableModel) {
  const name = column.name;
  const isIdentity = Boolean(column.autoincrement);
  const isBoolean = tableModel.booleanNames.has(name);
  const isJsonb = tableModel.jsonbNames.has(name);
  const isTimestamp = column.sourceType === "TEXT" && /_at$/.test(name);
  const isEpochBigint = tableName === "auth_rate_limits"
    && ["window_start", "window_ms", "expires_at"].includes(name);
  const isMoney = (tableName === "products" && name === "price")
    || (tableName === "orders" && name === "total");
  const isReal = column.sourceType === "REAL";
  let pgType;
  let mapping;
  if (isBoolean) {
    pgType = "BOOLEAN";
    mapping = "boolean";
  } else if (isJsonb) {
    pgType = "JSONB";
    mapping = "jsonb";
  } else if (isTimestamp) {
    pgType = "TIMESTAMPTZ";
    mapping = "timestamptz";
  } else if (isMoney) {
    pgType = "NUMERIC(12,2)";
    mapping = "money-numeric";
  } else if (isReal) {
    pgType = "DOUBLE PRECISION";
    mapping = "double-precision";
  } else if (isEpochBigint) {
    pgType = "BIGINT";
    mapping = "epoch-milliseconds-bigint";
  } else if (isIdentity) {
    pgType = "INTEGER";
    mapping = "identity";
  } else if (column.sourceType === "INTEGER") {
    pgType = "INTEGER";
    mapping = "integer";
  } else if (column.sourceType === "TEXT") {
    pgType = "TEXT";
    mapping = "text";
  } else {
    throw new Error(`Unsupported source type ${column.sourceType} for ${tableName}.${name}`);
  }
  return { pgType, mapping, isIdentity, isBoolean, isJsonb, isTimestamp, isEpochBigint };
}

function mapDefault(tableName, columnModel, columnMapping, pgType) {
  const source = columnModel.defaultSource;
  if (source === null) return null;
  if (columnMapping.isBoolean) {
    if (source === "0") return "FALSE";
    if (source === "1") return "TRUE";
    throw new Error(`Unexpected boolean default ${source} on ${tableName}.${columnModel.name}`);
  }
  if (columnMapping.isJsonb) {
    if (source === "'{}'") return "'{}'::jsonb";
    if (source === "'[]'") return "'[]'::jsonb";
    throw new Error(`Unexpected JSONB default ${source} on ${tableName}.${columnModel.name}`);
  }
  if (columnMapping.isTimestamp && source === "''") {
    // PostgreSQL cannot store an empty string in timestamptz; the SQLite
    // startup migration immediately backfills this sentinel to created_at.
    return "CURRENT_TIMESTAMP";
  }
  if (pgType === "INTEGER" || pgType === "BIGINT" || pgType === "NUMERIC(12,2)" || pgType === "DOUBLE PRECISION") {
    if (!/^-?\d+(?:\.\d+)?$/.test(source)) {
      throw new Error(`Unexpected numeric default ${source} on ${tableName}.${columnModel.name}`);
    }
    return source;
  }
  if (source === "CURRENT_TIMESTAMP") return "CURRENT_TIMESTAMP";
  if (/^'(?:''|[^'])*'$/.test(source)) return source;
  throw new Error(`Unrecognized default ${source} on ${tableName}.${columnModel.name}`);
}

function buildTriggerBacklog(inventory) {
  const triggers = inventory.triggers.map((trigger, index) => {
    const sql = normalizeWhitespace(trigger.sql);
    const timingEvent = /(BEFORE|AFTER|INSTEAD OF)\s+(INSERT|UPDATE|DELETE)/i.exec(trigger.sql);
    const timing = timingEvent ? timingEvent[1].toUpperCase() : "UNKNOWN";
    const event = timingEvent ? timingEvent[2].toUpperCase() : "UNKNOWN";
    const name = trigger.name;
    let family;
    let strategy;
    let concurrencyTests;
    let declarativeOpportunity;
    if (name.startsWith("admin_activity_from_")) {
      family = "admin_fanout";
      strategy = "Implement as AFTER INSERT PL/pgSQL writer function (SECURITY INVOKER, pinned search_path) that inserts into admin_activity_events; rewrite SQLite randomblob/hex event IDs with gen_random_uuid() or digest and json_object/json_extract with jsonb_build_object/operators.";
      concurrencyTests = "Insert source rows concurrently; assert exactly one immutable admin activity witness per source row, rollback removes both rows, and admin reader sees only committed rows.";
      declarativeOpportunity = "Keep fan-out in trigger/outbox transaction; admin_activity_events.event_id UNIQUE plus NOT NULL constraints remain the declarative integrity anchor.";
    } else if (name.endsWith("_no_update") || name.endsWith("_read_only")) {
      family = "immutability_update_guard";
      strategy = "Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns.";
      concurrencyTests = "Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row.";
      declarativeOpportunity = "No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone.";
    } else if (name.endsWith("_no_delete")) {
      family = "immutability_delete_guard";
      strategy = "Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable.";
      concurrencyTests = "Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard.";
      declarativeOpportunity = "Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant).";
    } else if (name.endsWith("_no_replace")) {
      family = "no_replace_guard";
      strategy = "Implement BEFORE INSERT/UPDATE/DELETE replacement guard as PL/pgSQL trigger; preserve the source table's identity/immutability policy and map abort to conflict-style SQLSTATE.";
      concurrencyTests = "Race INSERT/UPDATE/DELETE against same identity key across two sessions; assert only the permitted insert survives and duplicate replacement aborts cleanly.";
      declarativeOpportunity = "Add/verify UNIQUE natural-identity constraints and FKs on ledgers; replacement guards remain trigger-enforced unless normalized to append-only tables.";
    } else if (name.includes("identity_guard")) {
      family = "financial_identity_guard";
      strategy = "Implement BEFORE INSERT PL/pgSQL guard with explicit cross-table checks AND a row lock (SELECT ... FOR UPDATE on payment_event_ingestions) or advisory lock keyed by normalized (provider, provider_event_id); preserve canonical lower/btrim normalization and RAISE errors.";
      concurrencyTests = "Concurrent inserts of same (provider, provider_event_id) into payment_events and unmatched_payment_events must yield one accepted identity and deterministic duplicate/conflict outcomes; verify rollback and lock release.";
      declarativeOpportunity = "UNIQUE(provider, provider_event_id) on payment_events and unmatched_payment_events (already modeled) plus UNIQUE(ingestion_id) partial indexes; cross-table exclusivity still needs serialization/FK normalization.";
    } else if (name.includes("evidence_guard")) {
      family = "evidence_guard";
      strategy = "Implement PL/pgSQL evidence writer/guard that inserts the immutable witness row into payment_evidence_guard inside the same transaction; convert SQLite datetime/now expressions to timestamptz and preserve one-of-seven CHECK.";
      concurrencyTests = "Concurrent inserts must create exactly one witness per source event; duplicate witness or invalid one-of-seven attempts abort and roll back both source and witness; verify FK/lock behavior.";
      declarativeOpportunity = "Keep payment_evidence_guard one-of-seven CHECK, unique witness columns, and FKs declarative; witness creation remains trigger logic until normalized into an explicit application outbox.";
    } else if (name.includes("delete_with_")) {
      family = "conditional_delete_protection";
      strategy = "Implement BEFORE DELETE PL/pgSQL guard that evaluates dependent orders/reservations/payment evidence with indexed queries and locks relevant rows; raise mapped conflict SQLSTATE when protected references exist.";
      concurrencyTests = "Race dependent insert/reservation with delete of product/order; verify delete cannot pass while a concurrent transaction commits a blocking reference; test cleanup then successful delete.";
      declarativeOpportunity = "Normalize JSON order-item references to an order_items table with RESTRICT FKs (or add FK/join table) so most protection becomes declarative; JSON predicates remain trigger checks until then.";
    } else if (/^fulfillment_responsibility_default_(insert|update)$/.test(name)) {
      family = "default_assignment";
      strategy = "Implement BEFORE INSERT/UPDATE trigger function that assigns default responsibility fields from NEW; verify NULL/COALESCE semantics under READ COMMITTED.";
      concurrencyTests = "Concurrent inserts/updates without explicit responsibility fields must yield valid defaulted ownership; explicit values are preserved; constraint checks remain satisfiable.";
      declarativeOpportunity = "Consider column DEFAULT or generated columns where values depend only on NEW; cross-row defaulting remains trigger logic.";
    } else if (name === "demo_image_attributions_product_match") {
      family = "attribution_validation";
      strategy = "Implement BEFORE INSERT validation trigger, or replace with composite FK once product_images(product_image_id, product_id) uniqueness is added; map mismatch to validation SQLSTATE.";
      concurrencyTests = "Insert mismatched product_image_id/product_id concurrently; assert rejection and no attribution row; matching insert succeeds.";
      declarativeOpportunity = "Strong candidate for declarative composite FOREIGN KEY (product_image_id, product_id) referencing product_images(id, product_id) after adding the referenced UNIQUE constraint.";
    } else if (name === "payment_event_ingestions_validate_insert" || name.includes("validate_update") || name.includes("snapshot_validate_insert") || name.includes("coupon_snapshot")) {
      family = "transition_validation";
      strategy = "Implement PL/pgSQL BEFORE INSERT/UPDATE state-machine validator preserving allowed transitions and immutable snapshot columns; raise mapped SQLSTATE for illegal transitions.";
      concurrencyTests = "Concurrent updates from same old state to competing new states must allow exactly one terminal transition; stale/duplicate transition aborts and leaves state unchanged.";
      declarativeOpportunity = "CHECK constraints already cover static state shape; transition rules need trigger or conditional UPDATE ... WHERE old_state predicates with rowCount checks.";
    } else if (name === "payment_event_ingestions_no_replace" || name === "payment_event_processing_outcomes_no_delete" || name === "payment_event_processing_outcomes_no_update" || name === "payment_event_processing_outcomes_no_replace" || name === "inventory_reconciliation_no_replace") {
      family = "ledger_immutability_guard";
      strategy = "Implement BEFORE INSERT/UPDATE/DELETE PL/pgSQL guard on append-only ledger/outcome rows; preserve source RAISE messages as stable SQLSTATE/error codes.";
      concurrencyTests = "Concurrent mutation/insert attempts against ledger identities; assert append-only behavior, no partial writes, and consistent snapshots after rollback.";
      declarativeOpportunity = "Use UNIQUE/FK/CHECK constraints for identity and shape; append-only behavior enforced by trigger plus runtime role grant restrictions.";
    } else {
      family = "cross_table_guard";
      strategy = "Implement PL/pgSQL trigger porting the exact source WHEN/SELECT checks, with row/advisory locks for cross-table predicates and explicit custom SQLSTATE mapping; retain source error code semantics.";
      concurrencyTests = "Two-session race exercising the guarded predicate and a rollback/failure path; assert invariant holds and locks are released.";
      declarativeOpportunity = "Prefer CHECK/UNIQUE/FK constraints where the predicate is row-local; add normalization/FK only if independent evidence supports schema change.";
    }
    return {
      sequence: index + 1,
      name,
      table: trigger.table,
      timing,
      event,
      family,
      sourceSql: trigger.sql,
      sourceSqlSha256: sha256(trigger.sql),
      strategy,
      concurrencyTests,
      declarativeOpportunity,
      status: "not_implemented_in_milestone_2",
    };
  });
  return {
    generatedFrom: "SQLite sqlite_master trigger inventory at source migrations 1-46",
    count: triggers.length,
    implementedInMilestone2: 0,
    triggers,
  };
}

function familySummary(triggers) {
  const counts = new Map();
  for (const trigger of triggers) counts.set(trigger.family, (counts.get(trigger.family) || 0) + 1);
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

function renderTriggerBacklog(inventory, triggerBacklog) {
  const lines = [];
  lines.push("# PostgreSQL Trigger Conversion Backlog (Milestone 2)");
  lines.push("");
  lines.push("This backlog preserves the complete source inventory of **90 SQLite triggers** across 33 tables.");
  lines.push("Milestone 2 deliberately creates **zero application triggers** in PostgreSQL; the triggers below are");
  lines.push("milestone 3 implementation work. Machine-readable source details (including full SQL) are in");
  lines.push("`backend/postgres/trigger-inventory.json`.");
  lines.push("");
  lines.push(`Generated from ${triggerBacklog.generatedFrom}.`);
  lines.push("");
  lines.push("## Family summary");
  lines.push("");
  lines.push("| Family | Trigger count |");
  lines.push("|---|---:|");
  for (const [family, count] of familySummary(triggerBacklog.triggers)) {
    lines.push(`| \`${family}\` | ${count} |`);
  }
  lines.push("");
  lines.push("## Cross-cutting conversion strategy");
  lines.push("");
  lines.push("- Write PostgreSQL trigger functions in PL/pgSQL (`SECURITY INVOKER`, fixed `search_path`), one function per family or shared function with `TG_ARGV`; revoke public execute where appropriate.");
  lines.push("- Map `RAISE(ABORT, message)` to explicit SQLSTATEs and stable structured error codes so existing route error handling can be ported deliberately; never silently ignore a guard.");
  lines.push("- Rewrite SQLite-only functions (`json_object`, `json_extract`, `randomblob`, `hex`, `datetime('now', ...)`) to PostgreSQL JSONB/operators, `gen_random_uuid()`, `now()`/`clock_timestamp()` and interval arithmetic.");
  lines.push("- For cross-table guards, add row locks (`SELECT ... FOR UPDATE`) or advisory locks keyed by natural identity; SQLite's single writer no longer serializes check-then-act.");
  lines.push("- Add concurrency tests (two sessions, deterministic barrier, rollback) for every identity/evidence/transition/delete-protection trigger family; add trigger catalog parity tests asserting all 90 exist, are enabled and have fixed function security.");
  lines.push("- Do not approximate trigger invariants with application-only checks or ad hoc CHECK constraints; use declarative constraints only where the backlog identifies an equivalent.");
  lines.push("");
  lines.push("## Complete 90-trigger inventory and backlog");
  lines.push("");
  lines.push("| # | Trigger | Table | Timing / Event | Family | Conversion strategy | Concurrency / parity tests | Declarative-constraint opportunity | SQL SHA-256 (prefix) |");
  lines.push("|---:|---|---|---|---|---|---|---|---|");
  for (const t of triggerBacklog.triggers) {
    lines.push(
      `| ${t.sequence} | \`${t.name}\` | \`${t.table}\` | ${t.timing} ${t.event} | \`${t.family}\` | ${t.strategy} | ${t.concurrencyTests} | ${t.declarativeOpportunity} | \`${t.sourceSqlSha256.slice(0, 12)}\` |`
    );
  }
  lines.push("");
  lines.push("## Complete source SQL appendix (90 triggers)");
  lines.push("");
  for (const t of triggerBacklog.triggers) {
    lines.push(`### ${t.sequence}. \`${t.name}\` on \`${t.table}\` (${t.timing} ${t.event})`);
    lines.push("");
    lines.push("```sql");
    lines.push(t.sourceSql.trim());
    lines.push("```");
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

function buildArtifacts(inventory) {
  if (!inventory || !Array.isArray(inventory.tables) || !Array.isArray(inventory.indexes)) {
    throw new Error("A schema inventory with tables and indexes is required.");
  }
  if (inventory.counts.tables !== 73 || inventory.counts.columns !== 769
      || inventory.counts.indexesExplicit !== 135 || inventory.counts.triggers !== 90) {
    throw new Error(`Unexpected inventory counts: ${JSON.stringify(inventory.counts)}`);
  }
  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    source: {
      engine: "sqlite",
      sqliteVersion: inventory.sqliteVersion,
      sourceMigrations: inventory.schemaMigrations.length,
      counts: {
        tables: inventory.counts.tables,
        columns: inventory.counts.columns,
        explicitIndexes: inventory.counts.indexesExplicit,
        triggers: inventory.counts.triggers,
      },
    },
    target: {
      engine: "postgresql",
      schema: "public",
      domainTables: 73,
      runtimeTrackingTable: "postgres_schema_migrations",
    },
    mappingRules: {
      identityPrimaryKeys: "SQLite INTEGER PRIMARY KEY AUTOINCREMENT -> INTEGER GENERATED BY DEFAULT AS IDENTITY plus explicit pk_<table> PRIMARY KEY constraint",
      integers: "SQLite INTEGER identifiers/counts -> INTEGER; auth_rate_limits window_start/window_ms/expires_at epoch-millisecond values -> BIGINT",
      money: "SQLite REAL money columns (products.price, orders.total) -> NUMERIC(12,2), never floating point",
      otherReal: "Coordinates, farm size, speed and road-factor REAL columns -> DOUBLE PRECISION",
      booleans: "SQLite INTEGER columns constrained by CHECK (col IN (0,1)) -> BOOLEAN; defaults 0/1 -> FALSE/TRUE; redundant IN(0,1) checks replaced by column type",
      json: "JSON payload columns (*_json, orders.items, orders.address) -> JSONB; JSONB enforces validity; redundant json_valid checks replaced by column type",
      timestamps: "SQLite TEXT *_at timestamp columns -> TIMESTAMPTZ; CURRENT_TIMESTAMP defaults preserved; two empty-string sentinel defaults become CURRENT_TIMESTAMP",
      strings: "SQLite TEXT identifiers, hashes, ciphertext and business date strings (harvest_date, viewed_day) remain TEXT",
      caseInsensitiveIndexes: "SQLite COLLATE NOCASE index keys -> PostgreSQL lower(column) functional indexes",
      partialIndexes: "SQLite partial index WHERE predicates preserved natively; boolean comparisons converted to TRUE/FALSE",
      foreignKeys: "All 149 source foreign keys added via ALTER TABLE with named constraints preserving ON UPDATE/ON DELETE actions",
      checks: "All remaining CHECK constraints translated to named PostgreSQL constraints; typeof(integer) -> IS NOT NULL; GLOB -> POSIX regex",
      triggers: "No PostgreSQL triggers are implemented in Milestone 2; complete 90-trigger inventory is in trigger-inventory.json and trigger-conversion-backlog.md",
    },
    tables: [],
    indexes: [],
    triggers: {
      sourceCount: inventory.triggers.length,
      implementedInMilestone2: 0,
      inventoryFile: "trigger-inventory.json",
      backlogFile: "trigger-conversion-backlog.md",
    },
  };

  const createTableStatements = [];
  const addForeignKeyStatements = [];
  const createIndexStatements = [];
  const fkTotals = { total: 0 };
  const checkTotals = { totalSource: 0, explicitTarget: 0, booleanType: 0, jsonbType: 0 };
  const typeCounts = {};

  for (const table of inventory.tables) {
    const parts = splitTopLevel(stripTableOuter(table.sql));
    const parsedColumns = new Map();
    for (const part of parts) {
      if (isTableConstraint(part)) continue;
      const parsed = parseColumnAttributes(part);
      parsedColumns.set(parsed.name, parsed);
    }
    const tableModel = {
      name: table.name,
      booleanNames: new Set(),
      booleanColumns: [],
      jsonbNames: new Set(),
    };
    const rawChecks = extractCheckExpressions(table.sql);
    for (const expr of rawChecks) {
      const boolMatch = BOOLEAN_CHECK_RE.exec(expr);
      if (boolMatch) {
        if (!parsedColumns.has(boolMatch[1])) throw new Error(`Boolean check references missing column ${table.name}.${boolMatch[1]}`);
        tableModel.booleanNames.add(boolMatch[1]);
        tableModel.booleanColumns.push(boolMatch[1]);
      }
    }
    for (const column of table.columns) {
      if (column.name.endsWith("_json") || (table.name === "orders" && ["items", "address"].includes(column.name))) {
        if (column.type !== "TEXT") throw new Error(`JSON column ${table.name}.${column.name} is not TEXT`);
        tableModel.jsonbNames.add(column.name);
      }
    }
    const pkColumns = table.columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    if (pkColumns.length === 0) throw new Error(`Table ${table.name} has no primary key`);

    const columnManifest = [];
    const columnSql = [];
    for (const sourceColumn of table.columns) {
      const parsed = parsedColumns.get(sourceColumn.name);
      if (!parsed) throw new Error(`Unable to locate source column definition for ${table.name}.${sourceColumn.name}`);
      if (parsed.sourceType !== sourceColumn.type) {
        throw new Error(`Type mismatch for ${table.name}.${sourceColumn.name}: ${parsed.sourceType} vs ${sourceColumn.type}`);
      }
      const columnMapping = mapColumnType(table.name, parsed, tableModel);
      const isPk = sourceColumn.pk > 0;
      const nullable = !sourceColumn.notnull && !isPk;
      const defaultPg = columnMapping.isIdentity ? null : mapDefault(table.name, parsed, columnMapping, columnMapping.pgType);
      let sqlType = columnMapping.pgType;
      if (columnMapping.isIdentity) sqlType += " GENERATED BY DEFAULT AS IDENTITY";
      let columnSqlText = `${quoteIdent(sourceColumn.name)} ${sqlType}`;
      if (!nullable) columnSqlText += " NOT NULL";
      if (defaultPg !== null) columnSqlText += ` DEFAULT ${defaultPg}`;
      columnSql.push(columnSqlText);
      typeCounts[columnMapping.pgType] = (typeCounts[columnMapping.pgType] || 0) + 1;
      columnManifest.push({
        name: sourceColumn.name,
        sourceType: sourceColumn.type,
        pgType: columnMapping.pgType,
        mapping: columnMapping.mapping,
        identity: columnMapping.isIdentity,
        nullableSource: !sourceColumn.notnull,
        nullableTarget: !nullable,
        defaultSource: sourceColumn.defaultSource,
        defaultPg,
        boolean: columnMapping.isBoolean,
        jsonb: columnMapping.isJsonb,
        timestamp: columnMapping.isTimestamp,
      });
    }

    const pkName = `pk_${table.name}`;
    const constraintsSql = [`CONSTRAINT ${quoteIdent(pkName)} PRIMARY KEY (${pkColumns.map(quoteIdent).join(", ")})`];
    const uniqueManifest = [];
    const uniqueSourceIndexes = table.indexes.filter((idx) => idx.origin === "u");
    const uniqueDefs = uniqueSourceIndexes.map((idx) => ({
      sourceIndex: idx.name,
      columns: idx.columns.filter((c) => c.key === 1).map((c) => c.name),
    })).sort((a, b) => a.columns.join(",").localeCompare(b.columns.join(",")));
    uniqueDefs.forEach((def, idx) => {
      if (def.columns.some((c) => !c)) throw new Error(`Unexpected expression in unique constraint ${table.name}.${def.sourceIndex}`);
      const name = `uq_${table.name}_${String(idx + 1).padStart(2, "0")}`;
      constraintsSql.push(`CONSTRAINT ${quoteIdent(name)} UNIQUE (${def.columns.map(quoteIdent).join(", ")})`);
      uniqueManifest.push({ name, columns: def.columns, sourceIndex: def.sourceIndex });
    });

    const checkManifest = [];
    let explicitCheckOrdinal = 0;
    for (const sourceExpression of rawChecks) {
      checkTotals.totalSource += 1;
      const booleanMatch = BOOLEAN_CHECK_RE.exec(sourceExpression);
      if (booleanMatch && tableModel.booleanNames.has(booleanMatch[1])) {
        checkTotals.booleanType += 1;
        checkManifest.push({
          name: null,
          column: booleanMatch[1],
          sourceExpression,
          pgExpression: null,
          status: "replaced-by-boolean-type",
        });
        continue;
      }
      const jsonMatch = JSON_CHECK_RE.exec(sourceExpression);
      if (jsonMatch && tableModel.jsonbNames.has(jsonMatch[1])) {
        checkTotals.jsonbType += 1;
        checkManifest.push({
          name: null,
          column: jsonMatch[1],
          sourceExpression,
          pgExpression: null,
          status: "replaced-by-jsonb-type",
        });
        continue;
      }
      const pgExpression = transformExpression(sourceExpression, tableModel);
      explicitCheckOrdinal += 1;
      const name = `chk_${table.name}_${String(explicitCheckOrdinal).padStart(2, "0")}`;
      constraintsSql.push(`CONSTRAINT ${quoteIdent(name)} CHECK (${pgExpression})`);
      checkTotals.explicitTarget += 1;
      checkManifest.push({
        name,
        column: null,
        sourceExpression,
        pgExpression,
        status: "check",
      });
    }

    const fkManifest = [];
    const groupedByFkId = new Map();
    for (const fk of table.fks) {
      if (!groupedByFkId.has(fk.id)) groupedByFkId.set(fk.id, []);
      groupedByFkId.get(fk.id).push(fk);
    }
    const fkGroups = [...groupedByFkId.values()].sort((a, b) => a[0].id - b[0].id);
    fkGroups.forEach((group, idx) => {
      const ordered = [...group].sort((a, b) => a.seq - b.seq);
      const columns = ordered.map((fk) => fk.from);
      const refColumns = ordered.map((fk) => fk.to);
      const refTable = ordered[0].table;
      const onUpdate = ordered[0].on_update.toUpperCase();
      const onDelete = ordered[0].on_delete.toUpperCase();
      if (ordered.some((fk) => fk.table !== refTable || fk.on_update.toUpperCase() !== onUpdate || fk.on_delete.toUpperCase() !== onDelete)) {
        throw new Error(`Inconsistent composite/foreign key group on ${table.name}.${columns.join(",")}`);
      }
      const name = `fk_${table.name}_${String(idx + 1).padStart(2, "0")}`;
      addForeignKeyStatements.push(
        `ALTER TABLE ${quoteIdent(table.name)} ADD CONSTRAINT ${quoteIdent(name)} FOREIGN KEY (${columns.map(quoteIdent).join(", ")}) REFERENCES ${quoteIdent(refTable)} (${refColumns.map(quoteIdent).join(", ")}) ON UPDATE ${onUpdate} ON DELETE ${onDelete};`
      );
      fkManifest.push({
        name,
        columns,
        references: { table: refTable, columns: refColumns },
        onUpdate,
        onDelete,
        source: `pragma:foreign_key_list:${group[0].id}`,
      });
      fkTotals.total += 1;
    });

    manifest.tables.push({
      name: table.name,
      primaryKey: { name: pkName, columns: pkColumns },
      columns: columnManifest,
      uniqueConstraints: uniqueManifest,
      checks: checkManifest,
      foreignKeys: fkManifest,
    });

    createTableStatements.push(
      `CREATE TABLE ${quoteIdent(table.name)} (\n  ${[...columnSql, ...constraintsSql].join(",\n  ")}\n);`
    );
  }

  for (const definition of inventory.tables) {
    const tableEntry = manifest.tables.find((t) => t.name === definition.name);
    const rawIndexes = definition.indexes.filter((idx) => idx.origin === "c");
    tableEntry.explicitIndexes = [];
    for (const idx of rawIndexes) {
      const sourceIndex = inventory.indexes.find((entry) => entry.name === idx.name);
      if (!sourceIndex) throw new Error(`Missing explicit index ${idx.name}`);
      const parsed = parseIndexDefinition(sourceIndex);
      const model = manifest.tables.find((t) => t.name === parsed.table);
      if (!model) throw new Error(`Index ${parsed.name} references unknown table ${parsed.table}`);
      const booleanColumns = model.columns.filter((c) => c.boolean).map((c) => c.name);
      const keysPg = indexKeyList(parsed.keySource);
      const predicatePg = parsed.predicateSource
        ? transformExpression(parsed.predicateSource, { booleanColumns })
        : null;
      const uniqueText = parsed.unique ? "UNIQUE " : "";
      const predicateText = predicatePg ? ` WHERE ${predicatePg}` : "";
      const sql = `CREATE ${uniqueText}INDEX ${quoteIdent(parsed.name)} ON ${quoteIdent(parsed.table)} USING btree (${keysPg.join(", ")})${predicateText};`;
      createIndexStatements.push(sql);
      const indexEntry = {
        name: parsed.name,
        table: parsed.table,
        unique: parsed.unique,
        keysSource: parsed.keySource,
        keysPg,
        predicateSource: parsed.predicateSource,
        predicatePg,
        partial: Boolean(predicatePg),
        functional: keysPg.some((k) => /\(/.test(k)),
        sql,
      };
      manifest.indexes.push(indexEntry);
      tableEntry.explicitIndexes.push(indexEntry.name);
    }
  }

  if (manifest.indexes.length !== inventory.counts.indexesExplicit) {
    throw new Error(`Expected ${inventory.counts.indexesExplicit} explicit indexes, built ${manifest.indexes.length}`);
  }
  manifest.source.counts.uniqueConstraints = manifest.tables.reduce((n, t) => n + t.uniqueConstraints.length, 0);
  manifest.source.counts.foreignKeys = fkTotals.total;
  manifest.source.counts.sourceChecks = checkTotals.totalSource;
  manifest.source.counts.primaryKeys = manifest.tables.length;
  manifest.source.counts.uniqueIndexes = manifest.indexes.filter((i) => i.unique).length;
  manifest.source.counts.partialIndexes = manifest.indexes.filter((i) => i.partial).length;
  manifest.source.counts.functionalIndexes = manifest.indexes.filter((i) => i.functional).length;
  manifest.target.counts = {
    tables: manifest.tables.length,
    columns: manifest.tables.reduce((n, t) => n + t.columns.length, 0),
    primaryKeys: manifest.tables.length,
    uniqueConstraints: manifest.source.counts.uniqueConstraints,
    foreignKeys: manifest.source.counts.foreignKeys,
    explicitChecks: checkTotals.explicitTarget,
    checksReplacedByBooleanType: checkTotals.booleanType,
    checksReplacedByJsonbType: checkTotals.jsonbType,
    explicitIndexes: manifest.indexes.length,
    identityColumns: manifest.tables.reduce((n, t) => n + t.columns.filter((c) => c.identity).length, 0),
    triggersImplemented: 0,
  };
  manifest.target.columnTypeCounts = typeCounts;
  manifest.target.mappingTotals = {
    booleans: manifest.tables.reduce((n, t) => n + t.columns.filter((c) => c.boolean).length, 0),
    jsonb: manifest.tables.reduce((n, t) => n + t.columns.filter((c) => c.jsonb).length, 0),
    timestamptz: manifest.tables.reduce((n, t) => n + t.columns.filter((c) => c.timestamp).length, 0),
    moneyNumeric: manifest.tables.reduce((n, t) => n + t.columns.filter((c) => c.mapping === "money-numeric").length, 0),
    doublePrecision: manifest.tables.reduce((n, t) => n + t.columns.filter((c) => c.mapping === "double-precision").length, 0),
    bigintEpoch: manifest.tables.reduce((n, t) => n + t.columns.filter((c) => c.mapping === "epoch-milliseconds-bigint").length, 0),
  };

  const triggerBacklog = buildTriggerBacklog(inventory);
  manifest.triggers.families = Object.fromEntries(familySummary(triggerBacklog.triggers));

  const schemaHeader = [
    "-- Farmer Store 2.0 PostgreSQL-native schema",
    "-- Generated from source SQLite migrations 1-46 (73 tables, 769 columns).",
    "-- Mapping decisions and source expressions are recorded in schema-manifest.json.",
    "",
  ].join("\n");
  const migration0001 = `${schemaHeader}${createTableStatements.join("\n\n")}\n\n-- Foreign keys are added after all tables so forward/circular references are safe.\n${addForeignKeyStatements.join("\n")}\n`;
  const migration0002 = [
    "-- Farmer Store 2.0 PostgreSQL-native explicit indexes (135 total; 20 unique, 24 partial, 3 functional).",
    "-- Source-to-PostgreSQL mapping is recorded in schema-manifest.json.",
    "",
    createIndexStatements.join("\n"),
    "",
  ].join("\n");

  return {
    migrations: {
      "0001_initial_schema.sql": migration0001,
      "0002_indexes.sql": migration0002,
    },
    manifest,
    triggerInventory: triggerBacklog,
    triggerBacklogMarkdown: renderTriggerBacklog(inventory, triggerBacklog),
  };
}

function writeArtifacts(artifacts, outDir) {
  const migrationsDir = path.join(outDir, "migrations");
  fs.mkdirSync(migrationsDir, { recursive: true });
  for (const [name, content] of Object.entries(artifacts.migrations)) {
    fs.writeFileSync(path.join(migrationsDir, name), content, "utf8");
  }
  fs.writeFileSync(path.join(outDir, "schema-manifest.json"), `${JSON.stringify(artifacts.manifest, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "trigger-inventory.json"), `${JSON.stringify(artifacts.triggerInventory, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "trigger-conversion-backlog.md"), artifacts.triggerBacklogMarkdown, "utf8");
}

if (require.main === module) {
  const inventoryPath = process.argv[2];
  if (!inventoryPath) {
    console.error("Usage: node buildSchemaArtifacts.js <sqlite-schema-inventory.json> [output-directory]");
    process.exit(1);
  }
  const inventory = JSON.parse(fs.readFileSync(inventoryPath, "utf8"));
  const outDir = process.argv[3] ? path.resolve(process.argv[3]) : __dirname;
  const artifacts = buildArtifacts(inventory);
  writeArtifacts(artifacts, outDir);
  console.log(JSON.stringify({
    outDir,
    counts: artifacts.manifest.target.counts,
    mappingTotals: artifacts.manifest.target.mappingTotals,
    triggerCount: artifacts.triggerInventory.count,
  }, null, 2));
}

module.exports = {
  buildArtifacts,
  writeArtifacts,
  normalizeWhitespace,
  transformExpression,
};
