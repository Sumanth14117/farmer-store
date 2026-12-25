import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";

import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BACKEND = path.join(ROOT, "backend");
const FRONTEND = path.join(ROOT, "frontend");
const backendRequire = (id) => {
  const { createRequire } = require("node:module");
  return createRequire(path.join(BACKEND, "package.json"))(id);
};

import { createRequire } from "node:module";
const requireFromBackend = createRequire(path.join(BACKEND, "package.json"));
const MFA = requireFromBackend("./mfaService");
const sqlite3 = requireFromBackend("sqlite3");
const { decryptPayload: decryptOutboxPayload } = requireFromBackend("./emailOutbox");
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "ef".repeat(32);
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-mfa-browser-"));
const distDir = path.join(tempRoot, "frontend-dist");
const dbPath = path.join(tempRoot, "mfa-browser.sqlite");
const apiPort = 4397;
const webPort = 4398;
const API = `http://127.0.0.1:${apiPort}`;
const WEB = `http://127.0.0.1:${webPort}`;
const PASSWORD = "mfa-browser-password-123456";
const EMAIL = `mfa-browser-${Date.now()}@example.test`;

const children = [];
function spawnService(name, command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (chunk) => process.stdout.write(`[${name}] ${chunk}`));
  child.stderr.on("data", (chunk) => process.stderr.write(`[${name}] ${chunk}`));
  children.push(child);
  return child;
}
function waitFor(url, timeout = 45000) {
  const deadline = Date.now() + timeout;
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
        if (res.ok) return resolve();
      } catch {}
      if (Date.now() > deadline) return reject(new Error(`Timed out waiting for ${url}`));
      setTimeout(tick, 500);
    };
    tick();
  });
}
function cleanup() {
  for (const child of children) {
    try { child.kill("SIGTERM"); } catch {}
  }
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
}
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(130); });
process.on("SIGTERM", () => { cleanup(); process.exit(143); });

async function main() {
  const build = spawnSync(process.execPath, [
    path.join(FRONTEND, "node_modules", "vite", "bin", "vite.js"),
    "build", "--outDir", distDir, "--emptyOutDir"
  ], {
    cwd: FRONTEND,
    env: { ...process.env, VITE_API_BASE_URL: `${API}/api`, VITE_E2E_ALLOW_ABSOLUTE_API_BASE: "true" },
    encoding: "utf8"
  });
  if (build.status !== 0) throw new Error(`Frontend build failed:\n${build.stdout}\n${build.stderr}`);

  spawnService("mfa-backend", process.execPath, ["index.js"], {
    cwd: BACKEND,
    env: {
      ...process.env,
      NODE_ENV: "development",
      DEPLOYMENT_ENV: "development",
      M3_TEST_SECURITY_BYPASS: "false",
      PORT: String(apiPort),
      DB_FILE: dbPath,
      UPLOAD_DIR: path.join(tempRoot, "uploads"),
      ENV_FILE: path.join(tempRoot, "absent.env"),
      JWT_SECRET: "mfa-browser-e2e-secret-never-use-in-production-123456",
      MFA_ENCRYPTION_KEY: "56".repeat(32),
      OAUTH_FLOW_ENCRYPTION_KEY: "78".repeat(32),
      CORS_ALLOWED_ORIGINS: WEB,
      FRONTEND_BASE_URL: WEB,
      COOKIE_SECURE: "false",
      SESSION_COOKIE_SAME_SITE: "lax",
      EMAIL_PROVIDER: "none",
      EMAIL_OUTBOX_ENCRYPTION_KEY: "ef".repeat(32),
      AUTH_RATE_LIMIT_MAX: "100",
      UPLOAD_MIN_FREE_BYTES: "0"
    }
  });
  await waitFor(`${API}/health`);

  spawnService("mfa-frontend", process.execPath, ["server.js"], {
    cwd: FRONTEND,
    env: {
      ...process.env,
      PORT: String(webPort),
      FRONTEND_DIST_DIR: distDir,
      CSP_CONNECT_SRC: API,
      CSP_IMG_SRC: API
    }
  });
  await waitFor(`${WEB}/healthz`);

  const signup = await fetch(`${API}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "MFA Browser User", email: EMAIL, password: PASSWORD })
  });
  if (!signup.ok) throw new Error(`Signup failed: ${signup.status} ${await signup.text()}`);

  const readDb = new sqlite3.Database(dbPath);
  readDb.configure("busyTimeout", 5000);
  const sqlGet = (statement, params = []) => new Promise((resolve, reject) => {
    readDb.get(statement, params, (error, row) => error ? reject(error) : resolve(row));
  });
  let outboxRow = null;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    outboxRow = await sqlGet(
      "SELECT id, payload_ciphertext FROM email_outbox WHERE category='verification' AND payload_ciphertext IS NOT NULL ORDER BY id DESC LIMIT 1"
    );
    if (outboxRow?.payload_ciphertext) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!outboxRow?.payload_ciphertext) throw new Error("Timed out waiting for verification email");
  const otp = String(decryptOutboxPayload(outboxRow.payload_ciphertext)).match(/[0-9]{6}/)[0];
  if (!otp) throw new Error("Verification OTP was not found");
  const verify = await fetch(`${API}/api/auth/register/otp/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: EMAIL, otp })
  });
  if (!verify.ok) throw new Error(`Email verification failed: ${verify.status} ${await verify.text()}`);
  readDb.close();

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);

  async function login(passwordValue, codeValue, recovery = false) {
    await page.goto(`${WEB}/login`);
    await page.locator("#login-email").fill(EMAIL);
    await page.locator("#login-password").fill(passwordValue);
    await page.getByRole("button", { name: "Sign in" }).click();
    if (codeValue !== undefined) {
      await page.locator("#mfa-code").waitFor();
      if (recovery) {
        await page.getByRole("button", { name: "Use a recovery code" }).click();
        await page.locator("#mfa-code").fill(codeValue);
      } else {
        await page.locator("#mfa-code").pressSequentially(codeValue, { delay: 10 });
      }
      await page.waitForTimeout(100);
      await page.getByRole("button", { name: "Verify and continue" }).click();
    }
  }

  await login(PASSWORD);
  await page.waitForTimeout(1000);
  await page.goto(`${WEB}/account-security`);
  await page.waitForTimeout(1000);
  await page.getByText("Email verified:").waitFor();

  await page.locator("#security-mfa-setup-password").fill(PASSWORD);
  await page.getByRole("button", { name: "Setup MFA" }).click();
  const secretText = await page.getByText(/^Secret:/).textContent();
  const secret = secretText.replace(/^Secret:\s*/, "").trim();
  assert.ok(secret.length >= 16, "MFA secret was not displayed");

  await page.getByRole("textbox", { name: "Code", exact: true }).fill(MFA.totpCode(secret));
  await page.getByRole("button", { name: "Confirm enable" }).click();
  await page.getByText("MFA enabled.").waitFor();
  const recoveryCodeElements = page.getByText("MFA enabled.").locator("xpath=following-sibling::ul[1]/li");
  await recoveryCodeElements.first().waitFor();
  const recoveryCode = (await recoveryCodeElements.first().textContent()).trim();
  assert.ok(recoveryCode.length > 0, "Recovery code was not displayed");

  await page.getByRole("button", { name: "Continue to sign in" }).click();
  const enableStep = Math.floor(Date.now() / 1000 / 30);
  while (Math.floor(Date.now() / 1000 / 30) <= enableStep) await new Promise((resolve) => setTimeout(resolve, 250));
  await page.waitForURL(`${WEB}/login`);

  await login(PASSWORD, MFA.totpCode(secret));
  await page.waitForURL((url) => !url.pathname.endsWith('/login'), { timeout: 10000 }).catch(() => {});
  await page.goto(`${WEB}/account-security`);
  await page.waitForTimeout(1000);
  await page.waitForTimeout(2000);
  await page.getByText("Regenerate recovery codes").waitFor();

  await page.locator('.nav-account-toggle').click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL(`${WEB}/login`);

  await login(PASSWORD, recoveryCode, true);
  await page.waitForURL((url) => !url.pathname.endsWith('/login'), { timeout: 10000 }).catch(() => {});
  await page.goto(`${WEB}/account-security`);
  await page.getByText("Regenerate recovery codes").waitFor();

  await page.locator('.nav-account-toggle').click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL(`${WEB}/login`);
  await login(PASSWORD, recoveryCode, true);
  await page.waitForURL((url) => !url.pathname.endsWith('/login'), { timeout: 10000 }).catch(() => {});
  const invalidRecoveryVisible = await page.getByText(/Invalid or previously used code|Invalid code/).isVisible().catch(() => false);
  assert.equal(invalidRecoveryVisible, true, "Consumed recovery code was accepted");

  await page.goto(`${WEB}/login`);
  await login(PASSWORD, MFA.totpCode(secret));
  await page.goto(`${WEB}/account-security`);

  const disableStep = Math.floor(Date.now() / 1000 / 30);
  while (Math.floor(Date.now() / 1000 / 30) <= disableStep) await new Promise((resolve) => setTimeout(resolve, 250));
  await page.locator("#security-disable-password").fill(PASSWORD);
  await page.locator('form', { has: page.getByRole('button', { name: 'Disable MFA' }) }).getByLabel('Authenticator code').fill(MFA.totpCode(secret));
  await page.getByRole("button", { name: "Disable MFA" }).click();
  await page.getByText("MFA disabled.").waitFor();
  await page.getByRole("button", { name: "Setup MFA" }).waitFor();

  await context.close();
  await browser.close();
  console.log("MFA browser E2E passed");
}

main().then(() => {
  cleanup();
  process.exit(0);
}).catch((error) => {
  console.error(error);
  cleanup();
  process.exit(1);
});
