const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const backendRoot = path.join(__dirname, "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "m35-instance-lock-"));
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

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function freePort() {
  const net = require("node:net");
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function serverEnv(port, dbFile) {
  return {
    ...process.env,
    NODE_ENV: "test",
    DEPLOYMENT_ENV: "test",
    M3_TEST_SECURITY_BYPASS: "true",
    JWT_SECRET: "m35-instance-lock-test-secret-never-use-in-production",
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
  child.stdout.on("data", chunk => { logs += chunk.toString(); });
  child.stderr.on("data", chunk => { logs += chunk.toString(); });
  child.logs = () => logs;
  child.exitPromise = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
  child.exitPromise.then(() => children.delete(child));
  await waitForHealth(port, child);
  return { child, port };
}

async function waitForHealth(port, child) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited before health: ${child.logs()}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.status === 200 && (await response.json()).ok === true) return;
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

async function healthRejected(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    return response.status !== 200;
  } catch {
    return true;
  }
}

async function waitForLease(inspector, dbFile) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const row = await get(inspector, "SELECT owner_id,pid,expires_at FROM application_instance_leases WHERE lease_key='application_instance'");
    if (row) return row;
    await sleep(100);
  }
  throw new Error(`lease was not recorded in ${dbFile}`);
}

test.after(async () => {
  for (const child of children) child.kill("SIGKILL");
  await sleep(300);
  for (const inspector of inspectors) await inspector.closeAsync().catch(() => {});
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("lease loss keeps HTTP online, does not release a foreign lease, and SIGTERM then shuts down", async () => {
  const dbFile = path.join(root, "lock-loss.sqlite");
  const { child, port } = await startChild(dbFile);
  const inspector = database.createDatabase(dbFile);
  inspectors.add(inspector);
  await inspector.ready;
  const lease = await waitForLease(inspector, dbFile);
  assert.equal(lease.pid, child.pid);
  const foreignExpiry = new Date(Date.now() + 60_000).toISOString();
  await run(inspector, "UPDATE application_instance_leases SET owner_id='foreign-owner',pid=999999,expires_at=? WHERE lease_key='application_instance'", [foreignExpiry]);
  await sleep(750);
  assert.equal(child.exitCode, null, `lock loss must not terminate the HTTP API: ${child.logs()}`);
  assert.equal(await healthRejected(port), false, "the listener must stay healthy after lock loss");
  const remaining = await get(inspector, "SELECT owner_id FROM application_instance_leases WHERE lease_key='application_instance'");
  assert.equal(remaining.owner_id, "foreign-owner", "the old process must not delete another owner's lease");
  child.kill("SIGTERM");
  const exit = await waitForExit(child, 6000);
  if (!windowsSignalsAreAbrupt) assert.equal(exit.code, 0, `SIGTERM should exit cleanly: ${child.logs()}`);
  await run(inspector, "UPDATE application_instance_leases SET expires_at=? WHERE lease_key='application_instance'", [new Date(Date.now() - 1000).toISOString()]);
  const next = await startChild(dbFile);
  assert.equal(await healthRejected(next.port), false);
  next.child.kill("SIGTERM");
  const nextExit = await waitForExit(next.child, 6000);
  if (!windowsSignalsAreAbrupt) assert.equal(nextExit.code, 0);
  await inspector.closeAsync().catch(() => {});
  inspectors.delete(inspector);
});

test("normal SIGTERM and SIGINT shutdown remain idempotent and release the owned lease", async () => {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    const dbFile = path.join(root, `signal-${signal}.sqlite`);
    const { child, port } = await startChild(dbFile);
    const inspector = database.createDatabase(dbFile);
    inspectors.add(inspector);
    await inspector.ready;
    const lease = await waitForLease(inspector, dbFile);
    assert.equal(lease.pid, child.pid);
    child.kill(signal);
    const exit = await waitForExit(child, 6000);
    assert.equal(await healthRejected(port), true);
    if (windowsSignalsAreAbrupt) {
      // Windows terminates the child without dispatching Node's SIGTERM/SIGINT handler,
      // so this host cannot assert the graceful path for OS signals. The lock-loss test
      // exercises the same shutdown path with a real spawned process; Docker/Linux
      // verification covers the signal path.
      assert.ok(exit.signal === signal || exit.code === 0);
    } else {
      assert.equal(exit.code, 0, `${signal} should exit cleanly: ${child.logs()}`);
      const remaining = await get(inspector, "SELECT owner_id FROM application_instance_leases WHERE lease_key='application_instance'");
      assert.equal(remaining, undefined, `${signal} should release its own lease`);
    }
    await inspector.closeAsync().catch(() => {});
    inspectors.delete(inspector);
  }
});

test("concurrent SIGTERM and lease loss complete one shutdown without hanging", async () => {
  const dbFile = path.join(root, "concurrent-shutdown.sqlite");
  const { child, port } = await startChild(dbFile);
  const inspector = database.createDatabase(dbFile);
  inspectors.add(inspector);
  await inspector.ready;
  await waitForLease(inspector, dbFile);
  child.kill("SIGTERM");
  await run(inspector, "UPDATE application_instance_leases SET owner_id='concurrent-foreign-owner' WHERE lease_key='application_instance'").catch(() => {});
  const exit = await waitForExit(child, 6000);
  if (windowsSignalsAreAbrupt) assert.ok(exit.signal === "SIGTERM" || exit.code !== null);
  else assert.ok([0, 1].includes(exit.code), `concurrent shutdown should terminate: ${child.logs()}`);
  assert.equal(await healthRejected(port), true);
  await inspector.closeAsync().catch(() => {});
  inspectors.delete(inspector);
});
