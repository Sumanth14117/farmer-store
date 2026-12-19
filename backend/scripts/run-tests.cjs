#!/usr/bin/env node
"use strict";

// Process-scoped backend test launcher.
//
// The suite needs test deployment mode and the explicit test security bypass;
// several tests also assert the default Google callback port. Setting these in
// this child process only keeps the developer shell and production startup
// untouched. securityMode.js still refuses the bypass outside NODE_ENV=test and
// rejects it outright in production.

const { spawn } = require("node:child_process");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const env = {
  ...process.env,
  NODE_ENV: "test",
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "true",
};
// Ambient PORT must not change tests that assert the default callback origin.
delete env.PORT;

const args = ["--test", ...process.argv.slice(2)];
const child = spawn(process.execPath, args, { cwd: root, env, stdio: "inherit" });

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}

child.on("error", (error) => {
  console.error(`[backend-tests] unable to start the test runner: ${error.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
