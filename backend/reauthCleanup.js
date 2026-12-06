"use strict";
const { run, transaction } = require("./sqlite");

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

async function cleanupReauthTokens(db, { now = new Date(), batchSize = 100, retentionMs = RETENTION_MS } = {}) {
  const instant = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(instant.getTime())) throw new Error("now must be a valid date");
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) throw new Error("batchSize must be between 1 and 1000");
  if (!Number.isSafeInteger(retentionMs) || retentionMs < 0 || retentionMs > RETENTION_MS * 12) throw new Error("retentionMs is invalid");
  const cutoff = new Date(instant.getTime() - retentionMs).toISOString();
  return transaction(db, async () => {
    const flows = await run(db, `DELETE FROM google_reauth_flows WHERE state_hash IN (
      SELECT state_hash FROM google_reauth_flows
      WHERE expires_at<=? ORDER BY created_at,state_hash LIMIT ?
    )`, [instant.toISOString(), batchSize]);
    const proofs = await run(db, `DELETE FROM google_reauth_proofs WHERE id IN (
      SELECT id FROM google_reauth_proofs
      WHERE (consumed_at IS NOT NULL AND consumed_at<=?) OR (consumed_at IS NULL AND expires_at<=?)
      ORDER BY created_at,id LIMIT ?
    )`, [cutoff, cutoff, batchSize]);
    const legacy = await run(db, `DELETE FROM reauth_tokens WHERE id IN (
      SELECT id FROM reauth_tokens
      WHERE (used_at IS NOT NULL AND used_at<=?) OR (used_at IS NULL AND expires_at<=?)
      ORDER BY created_at,id LIMIT ?
    )`, [cutoff, cutoff, batchSize]);
    return flows.changes + proofs.changes + legacy.changes;
  });
}

function startReauthCleanupWorker(db, { intervalMs = 60 * 60 * 1000, batchSize = 100, onError = () => {} } = {}) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 60_000 || intervalMs > 24 * 60 * 60 * 1000) throw new Error("intervalMs must be between one minute and one day");
  let stopped = false, running = false, inFlight = null;
  const tick = async () => {
    if (stopped || running) return 0;
    running = true;
    inFlight = cleanupReauthTokens(db, { batchSize }).catch((error) => { onError(error); return 0; }).finally(() => { running = false; inFlight = null; });
    return inFlight;
  };
  const timer = setInterval(() => { void tick(); }, intervalMs);
  timer.unref?.();
  const ready = tick();
  return {
    ready,
    tick,
    stop: async () => { stopped = true; clearInterval(timer); if (inFlight) await inFlight; },
  };
}

module.exports = { RETENTION_MS, cleanupReauthTokens, startReauthCleanupWorker };
