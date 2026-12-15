import fs from "node:fs";

const TRANSIENT_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);

export async function removeDirectoryWithRetry(dir, options = {}) {
  const {
    attempts = 8,
    initialDelayMs = 100,
    maxDelayMs = 1000,
    fsApi = fs,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      fsApi.rmSync(dir, { recursive: true, force: true });
      return { ok: true, attempts: attempt };
    } catch (error) {
      lastError = error;
      if (!TRANSIENT_CODES.has(error?.code) || attempt === attempts) break;
      const delay = Math.min(maxDelayMs, initialDelayMs * (2 ** (attempt - 1)));
      await sleep(delay);
    }
  }
  return { ok: false, attempts: attempts, error: lastError };
}

// Prints the original failure first and any cleanup failure separately, then
// returns the process exit code. Cleanup failure never hides the test failure.
export function finalizeRun({ mainError = null, cleanupResult = { ok: true, attempts: 1 }, errorLog = (...args) => console.error(...args) } = {}) {
  if (mainError) errorLog(mainError);
  if (!cleanupResult.ok) {
    const message = cleanupResult.error?.message || String(cleanupResult.error);
    errorLog(`[e2e] cleanup failed after ${cleanupResult.attempts} attempt(s): ${message}`);
  }
  return mainError || !cleanupResult.ok ? 1 : 0;
}

export function waitForProcessExit(child, timeoutMs = 5000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited) => {
      if (settled) return;
      settled = true;
      resolve(exited);
    };
    child.once?.("exit", () => finish(true));
    const poll = async () => {
      while (!settled && Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null) {
          finish(true);
          return;
        }
        await sleep(50);
      }
      finish(child.exitCode !== null || child.signalCode !== null);
    };
    poll();
  });
}
