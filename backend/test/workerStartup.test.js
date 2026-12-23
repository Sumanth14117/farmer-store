"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const backendRoot = path.join(__dirname, "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "worker-startup-"));
const uploadDir = path.join(root, "uploads");
fs.mkdirSync(uploadDir);

const children = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function freePort() {
  const net = require("node:net");
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function baseEnv(port, dbFile, workerEnabled) {
  return {
    ...process.env,
    NODE_ENV: "test",
    DEPLOYMENT_ENV: "test",
    M3_TEST_SECURITY_BYPASS: "true",
    JWT_SECRET: "worker-startup-test-secret-never-use-in-production",
    MFA_ENCRYPTION_KEY: "56".repeat(32),
    OAUTH_FLOW_ENCRYPTION_KEY: "78".repeat(32),
    AUTH_RATE_LIMIT_HMAC_SECRET: "12".repeat(32),
    EMAIL_OUTBOX_ENCRYPTION_KEY: "34".repeat(32),
    EMAIL_PROVIDER: "none",
    DB_FILE: dbFile,
    ENV_FILE: path.join(root, "absent.env"),
    UPLOAD_DIR: uploadDir,
    PORT: String(port),
    PUSH_NOTIFICATION_WORKER_ENABLED: workerEnabled ? "true" : "false",
    SHUTDOWN_TIMEOUT_MS: "5000",
  };
}

async function startChild(workerEnabled) {
  const port = await freePort();
  const dbFile = path.join(root, `worker-${workerEnabled ? "enabled" : "disabled"}.sqlite`);
  const child = spawn(process.execPath, [path.join(backendRoot, "index.js")], {
    cwd: backendRoot,
    env: baseEnv(port, dbFile, workerEnabled),
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  let logs = "";
  child.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  child.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  child.logs = () => logs;
  child.exitPromise = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  child.exitPromise.then(() => children.delete(child));

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited before health: ${child.logs()}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.status === 200 && (await response.json()).ok === true) {
        await sleep(300);
        return { child, port, dbFile };
      }
    } catch {}
    await sleep(100);
  }
  throw new Error(`server did not become healthy: ${child.logs()}`);
}

async function stopChild(child) {
  child.kill("SIGTERM");
  const result = await Promise.race([
    child.exitPromise,
    sleep(6000).then(() => ({ timedOut: true })),
  ]);
  if (result.timedOut) {
    child.kill("SIGKILL");
    throw new Error(`server did not exit within 6000 ms: ${child.logs()}`);
  }
  return result;
}

test.after(async () => {
  for (const child of children) {
    try { child.kill("SIGKILL"); } catch {}
  }
  await sleep(300);
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
});

test("worker disabled: no processing loop starts", async () => {
  const started = await startChild(false);
  assert.ok(started.child.logs().includes("Singleton workers started"));
  assert.ok(!started.child.logs().includes("Push delivery is unavailable"));
  await stopChild(started.child);
});

test("worker enabled without VAPID: starts safely and reports unconfigured delivery", async () => {
  const started = await startChild(true);
  assert.ok(started.child.logs().includes("Singleton workers started"));
  assert.ok(started.child.logs().includes("Push delivery is unavailable (not_configured)"));
  assert.ok(started.child.logs().includes("the queue will expire old jobs truthfully"));
  await stopChild(started.child);
});

test("worker shutdown stops the server cleanly", async () => {
  const started = await startChild(true);
  const result = await stopChild(started.child);
  if (process.platform !== "win32") assert.equal(result.code, 0);
});