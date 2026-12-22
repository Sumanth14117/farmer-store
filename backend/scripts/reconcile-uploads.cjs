#!/usr/bin/env node
"use strict";

// Legacy entry point retained for runbooks/scripts. It no longer walks the
// upload directory directly: reconciliation now goes through the configured
// storage provider and selected database handle, protects manifest keys and
// requires the same explicit --apply confirmation as reconcile-storage.cjs.
const { main, reconcileStorage, formatReport } = require("./reconcile-storage.cjs");

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error && error.code ? `${error.code}: ` : ""}${error?.message || "Upload reconciliation failed"}\n`);
    process.exitCode = 1;
  });
}

module.exports = { main, reconcileStorage, formatReport };
