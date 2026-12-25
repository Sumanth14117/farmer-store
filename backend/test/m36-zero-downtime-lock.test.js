const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const backendRoot = path.join(__dirname, "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "m36-zero-downtime-"));
const uploadDir = path.join(root, "uploads");
fs.mkdirSync(uploadDir);
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.DB_FILE = path.join(root, "inspector.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
const database = require("../db");
const { get, run } = require("../sqlite");

const children = new Set();
const inspectors = new Set();
const windowsSignalsAreAbrupt = process.platform === "win32";

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitForLog(child, predicate, description, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate(child.logs())) return;
    if (child.exitCode !== null) throw new Error(`server exited before ${description}: ${child.logs()}`);
    await sleep(25);
  }
  throw new Error(`server did not reach ${description} within ${timeoutMs} ms: ${child.logs()}`);
}

async function freePort() {
  const net = require("node:net");
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function serverEnv(port, dbFile) {
  return {
    ...process.env,
    NODE_ENV: "test",
    DEPLOYMENT_ENV: "test",
    M3_TEST_SECURITY_BYPASS: "true",
    JWT_SECRET: "m36-zero-downtime-test-secret-never-use-in-production",
    MFA_ENCRYPTION_KEY: "56".repeat(32),
    OAUTH_FLOW_ENCRYPTION_KEY: "78".repeat(32),
    AUTH_RATE_LIMIT_HMAC_SECRET: "12".repeat(32),
    EMAIL_OUTBOX_ENCRYPTION_KEY: "34".repeat(32),
    EMAIL_PROVIDER: "none",
    DB_FILE: dbFile,
    ENV_FILE: path.join(root, "absent.env"),
    UPLOAD_DIR: uploadDir,
    PORT: String(port),
    INSTANCE_LOCK_TTL_MS: "1500",
    INSTANCE_LOCK_HEARTBEAT_MS: "200",
    INSTANCE_LOCK_RETRY_MS: "300",
    INSTANCE_LOCK_RETRY_JITTER_MS: "50",
    SHUTDOWN_TIMEOUT_MS: "5000",
  };
}

async function startChild(dbFile) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(backendRoot, "index.js")], {
    cwd: backendRoot,
    env: serverEnv(port, dbFile),
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  let logs = "";
  child.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  child.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  child.logs = () => logs;
  child.exitPromise = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  child.exitPromise.then(() => children.delete(child));
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited before health: ${child.logs()}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.status === 200 && (await response.json()).ok === true) return { child, port };
    } catch {}
    await sleep(100);
  }
  throw new Error(`server did not become healthy: ${child.logs()}`);
}

async function waitForExit(child, timeoutMs = 6000) {
  const result = await Promise.race([
    child.exitPromise,
    sleep(timeoutMs).then(() => ({ timedOut: true })),
  ]);
  if (result.timedOut) {
    child.kill("SIGKILL");
    throw new Error(`server did not exit within ${timeoutMs} ms: ${child.logs()}`);
  }
  return result;
}

test.after(async () => {
  for (const child of children) child.kill("SIGKILL");
  await sleep(300);
  for (const inspector of inspectors) await inspector.closeAsync().catch(() => {});
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("a second instance starts HTTP while another owns the lease", async () => {
  const dbFile = path.join(root, "two-instances.sqlite");
  const first = await startChild(dbFile);
  const second = await startChild(dbFile);
  const inspector = database.createDatabase(dbFile);
  inspectors.add(inspector);
  await inspector.ready;
  await sleep(300);
  const lease = await get(inspector, "SELECT pid FROM application_instance_leases WHERE lease_key='application_instance'");
  assert.equal(lease.pid, first.child.pid, "the first instance must keep owning the lease");
  assert.equal(second.child.exitCode, null, "the second instance must stay alive");
  const response = await fetch(`http://127.0.0.1:${second.port}/health`);
  assert.equal(response.status, 200, "the second instance must serve health while locked out");
  assert.equal((await response.json()).ok, true);
  assert.equal(second.child.logs().split("Singleton workers started").length - 1, 0, "no singleton workers may start while locked out");

  first.child.kill("SIGTERM");
  await waitForExit(first.child, 6000);

  const deadline = Date.now() + 15000;
  let acquired = false;
  while (Date.now() < deadline) {
    const row = await get(inspector, "SELECT pid FROM application_instance_leases WHERE lease_key='application_instance'");
    if (row && row.pid === second.child.pid) { acquired = true; break; }
    await sleep(100);
  }
  assert.equal(acquired, true, "the second instance must acquire the lease after the first releases it");
  await waitForLog(
    second.child,
    (logs) => logs.includes("Singleton workers started"),
    "singleton worker startup after acquisition"
  );
  assert.ok(second.child.logs().includes("Singleton workers started"), "singleton workers must start after acquisition");
  assert.equal(second.child.logs().split("Singleton workers started").length - 1, 1, "singleton workers must start exactly once");

  second.child.kill("SIGTERM");
  const exit = await waitForExit(second.child, 6000);
  if (!windowsSignalsAreAbrupt) assert.equal(exit.code, 0);
  await inspector.closeAsync().catch(() => {});
  inspectors.delete(inspector);
});

test("lock renewal loss stops workers without a duplicate worker process", async () => {
  const dbFile = path.join(root, "renewal-loss.sqlite");
  const { child, port } = await startChild(dbFile);
  const inspector = database.createDatabase(dbFile);
  inspectors.add(inspector);
  await inspector.ready;
  const foreignExpiry = new Date(Date.now() + 60_000).toISOString();
  await run(inspector, "UPDATE application_instance_leases SET owner_id='foreign-owner',pid=999999,expires_at=? WHERE lease_key='application_instance'", [foreignExpiry]);
  await sleep(750);
  assert.equal(child.exitCode, null, "renewal loss must not terminate the HTTP API");
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(response.status, 200, "health must stay available after renewal loss");
  assert.ok(child.logs().includes("Instance lock lost"), "renewal loss must be logged");
  assert.equal(child.logs().split("Singleton workers started").length - 1, 1, "workers must not start a second time");

  child.kill("SIGTERM");
  const exit = await waitForExit(child, 6000);
  if (!windowsSignalsAreAbrupt) assert.equal(exit.code, 0);
  await inspector.closeAsync().catch(() => {});
  inspectors.delete(inspector);
});

test("shutdown during pending acquisition exits cleanly", async () => {
  const dbFile = path.join(root, "pending-shutdown.sqlite");
  const first = await startChild(dbFile);
  const secondPort = await freePort();
  const second = spawn(process.execPath, [path.join(backendRoot, "index.js")], {
    cwd: backendRoot,
    env: serverEnv(secondPort, dbFile),
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(second);
  let logs = "";
  second.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  second.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  second.logs = () => logs;
  second.exitPromise = new Promise((resolve) => second.once("exit", (code, signal) => resolve({ code, signal })));
  second.exitPromise.then(() => children.delete(second));
  await waitForLog(
    second,
    (logs) => logs.includes("API listening on port") && logs.includes("Instance lock is held by another process; keeping API online and retrying."),
    "pending lock acquisition"
  );
  second.kill("SIGTERM");
  const exit = await waitForExit(second, 6000);
  if (!windowsSignalsAreAbrupt) assert.equal(exit.code, 0, `pending acquisition shutdown must exit cleanly (code=${exit.code}, signal=${exit.signal}): ${second.logs()}`);
  first.child.kill("SIGTERM");
  await waitForExit(first.child, 6000);
});

test("repeated lock loss does not start a second worker generation", async () => {
  const dbFile = path.join(root, "repeated-loss.sqlite");
  const { child, port } = await startChild(dbFile);
  const inspector = database.createDatabase(dbFile);
  inspectors.add(inspector);
  await inspector.ready;
  const foreignExpiry = new Date(Date.now() + 60_000).toISOString();
  await run(inspector, "UPDATE application_instance_leases SET owner_id='foreign-owner',pid=999999,expires_at=? WHERE lease_key='application_instance'", [foreignExpiry]);
  await sleep(150);
  await run(inspector, "UPDATE application_instance_leases SET owner_id='foreign-owner-2',pid=999998,expires_at=? WHERE lease_key='application_instance'", [foreignExpiry]);
  await sleep(750);
  assert.equal(child.exitCode, null, "repeated loss must keep HTTP online");
  assert.equal(child.logs().split("Singleton workers started").length - 1, 1, "repeated loss must not start a second worker generation");

  child.kill("SIGTERM");
  const exit = await waitForExit(child, 6000);
  if (!windowsSignalsAreAbrupt) assert.equal(exit.code, 0);
  await inspector.closeAsync().catch(() => {});
  inspectors.delete(inspector);
});

test("SIGTERM releases only this process lock", async () => {
  const dbFile = path.join(root, "sigterm-lock.sqlite");
  const { child, port } = await startChild(dbFile);
  const inspector = database.createDatabase(dbFile);
  inspectors.add(inspector);
  await inspector.ready;
  const lease = await get(inspector, "SELECT pid FROM application_instance_leases WHERE lease_key='application_instance'");
  assert.equal(lease.pid, child.pid);
  child.kill("SIGTERM");
  const exit = await waitForExit(child, 6000);
  if (!windowsSignalsAreAbrupt) {
    assert.equal(exit.code, 0);
    const remaining = await get(inspector, "SELECT pid FROM application_instance_leases WHERE lease_key='application_instance'");
    assert.equal(remaining, undefined, "SIGTERM must release this process lock");
  }
  await inspector.closeAsync().catch(() => {});
  inspectors.delete(inspector);
});