#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { all } = require("../sqlite");
const { createDatabaseHandle } = require("../databaseHandle");
const { createStorageProvider } = require("../storageAdapter");

const MANAGED_IMAGE_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/i;
const DEFAULT_MANIFEST_PATH = path.join(__dirname, "..", "catalogue", "m13-image-manifest.json");

function protectedManifestKeys(manifestPath = DEFAULT_MANIFEST_PATH) {
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const keys = new Set();
    for (const item of [...(manifest.items || []), ...(manifest.rejectedItems || [])]) {
      for (const field of ["localFileName", "storageKey", "localStorageKey"]) {
        if (item && typeof item[field] === "string" && item[field].trim()) keys.add(item[field].trim());
      }
    }
    return keys;
  } catch (error) {
    if (error && error.code === "ENOENT") return new Set();
    throw error;
  }
}

function readJournal(journalPath) {
  if (!journalPath) return [];
  let text;
  try { text = fs.readFileSync(journalPath, "utf8"); }
  catch (error) {
    if (error && error.code === "ENOENT") return [];
    throw error;
  }
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && typeof parsed.storageKey === "string" && parsed.storageKey) {
        entries.push({
          timestamp: parsed.timestamp || null,
          storageKey: parsed.storageKey,
          action: parsed.action || "cleanup",
          reason: parsed.reason || "cleanup_failed",
        });
      }
    } catch {
      entries.push({ timestamp: null, storageKey: "", action: "invalid_journal_entry", reason: "malformed_json" });
    }
  }
  return entries;
}

async function reconcileStorage(options = {}) {
  const env = options.env || process.env;
  const apply = options.apply === true;
  const provider = options.provider || createStorageProvider(env);
  const ownedDb = !options.db;
  const db = options.db || createDatabaseHandle(env);
  const protectedKeys = protectedManifestKeys(options.manifestPath || DEFAULT_MANIFEST_PATH);
  const journalPath = options.journalPath !== undefined ? options.journalPath : (env.STORAGE_RECONCILE_JOURNAL || "");
  const report = {
    mode: apply ? "apply" : "dry-run",
    provider: provider.kind || "unknown",
    listingSupported: false,
    referenced: 0,
    scanned: 0,
    missing: [],
    orphans: [],
    unmanaged: [],
    protectedKeys: [],
    interruptedOperations: [],
    deleted: [],
    errors: [],
    ok: true,
  };

  try {
    const rows = await all(db, "SELECT storage_key, product_id FROM product_images WHERE storage_key IS NOT NULL AND storage_key <> ''", []);
    const referencedRows = rows.map((row) => ({ storageKey: String(row.storage_key), productId: row.product_id }));
    const referenced = new Set(referencedRows.map((row) => row.storageKey));
    report.referenced = referenced.size;

    let objectKeys = null;
    if (typeof provider.listKeys === "function") {
      try {
        objectKeys = await provider.listKeys();
        report.listingSupported = true;
      } catch (error) {
        if (error && error.code === "STORAGE_LIST_UNSUPPORTED") {
          report.listingSupported = false;
        } else {
          throw error;
        }
      }
    }

    const objectSet = new Set(objectKeys || []);
    report.scanned = objectKeys ? objectKeys.length : 0;

    if (report.listingSupported) {
      report.missing = [...referenced].filter((key) => !objectSet.has(key)).sort();
      const candidateOrphans = (objectKeys || []).filter((key) => !referenced.has(key)).sort();
      report.orphans = candidateOrphans.filter((key) => MANAGED_IMAGE_KEY_PATTERN.test(key) && !protectedKeys.has(key));
      report.unmanaged = candidateOrphans.filter((key) => !MANAGED_IMAGE_KEY_PATTERN.test(key) || protectedKeys.has(key));
    } else {
      for (const key of referenced) {
        try {
          const exists = await provider.exists(key);
          if (exists && exists.exists === false) report.missing.push(key);
        } catch (error) {
          report.missing.push(key);
        }
      }
      report.missing.sort();
      report.unmanaged = ["object listing unsupported; orphan detection skipped"];
    }

    const orphanSet = new Set(report.orphans);
    const missingSet = new Set(report.missing);
    const journal = readJournal(journalPath);
    const seenJournal = new Set();
    for (const entry of journal) {
      const dedupe = `${entry.timestamp}|${entry.storageKey}|${entry.action}|${entry.reason}`;
      if (seenJournal.has(dedupe)) continue;
      seenJournal.add(dedupe);
      report.interruptedOperations.push({
        ...entry,
        resolvedByOrphanReport: Boolean(entry.storageKey && orphanSet.has(entry.storageKey)),
        databaseObjectMissing: Boolean(entry.storageKey && missingSet.has(entry.storageKey) && !referenced.has(entry.storageKey)),
      });
    }
    report.protectedKeys = [...protectedKeys].filter((key) => objectSet.has(key) || orphanSet.has(key)).sort();

    if (apply) {
      for (const key of report.orphans) {
        if (!MANAGED_IMAGE_KEY_PATTERN.test(key)) continue;
        if (protectedKeys.has(key)) continue;
        if (referenced.has(key)) continue;
        try {
          const result = await provider.delete(key);
          if (result && result.deleted === false) {
            report.deleted.push({ key, deleted: false });
          } else {
            report.deleted.push({ key, deleted: true });
          }
        } catch (error) {
          report.errors.push({ key, code: error?.code || "STORAGE_DELETE_FAILED" });
        }
      }
    }
    report.ok = report.errors.length === 0;
    return report;
  } finally {
    if (ownedDb && db && typeof db.close === "function") {
      try { await db.close(); } catch (_) {}
    }
  }
}

function formatReport(report) {
  return [
    `Storage reconciliation (${report.mode}) provider=${report.provider}`,
    `Referenced database objects: ${report.referenced}`,
    `Scanned provider objects: ${report.scanned}`,
    `Orphans (managed, unreferenced): ${report.orphans.length}`,
    `Missing referenced objects: ${report.missing.length}`,
    `Unmanaged/protected objects left untouched: ${report.unmanaged.length}`,
    `Interrupted operations from journal: ${report.interruptedOperations.length}`,
    `Deleted this run: ${report.deleted.filter((entry) => entry.deleted).length}`,
    `Errors: ${report.errors.length}`,
  ].join("\n");
}

async function main(argv = process.argv.slice(2)) {
  const apply = argv.includes("--apply");
  const report = await reconcileStorage({ env: process.env, apply });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.stderr.write(`${formatReport(report)}\n`);
  if (!report.ok) process.exitCode = 1;
  return report;
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error && error.code ? `${error.code}: ` : ""}${error?.message || "Storage reconciliation failed"}\n`);
    process.exitCode = 1;
  });
}

module.exports = { reconcileStorage, formatReport, readJournal, main, MANAGED_IMAGE_KEY_PATTERN };
