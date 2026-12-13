"use strict";

// M23.6 delivery exception queue, detail projection and append-only workflow
// history. Read helpers and the audit insert live here so the HTTP layer stays a
// thin controller and the queue, the detail view and the history share exactly
// one projection. Street-level addresses are never projected: operations get
// the verified destination PIN only.

const { all, get, run } = require("./sqlite");
const { readOrderAddress } = require("./orderAddressCrypto");
const { safeTimestamp } = require("./orderTrackingService");

const EXCEPTION_STATES = Object.freeze(["open", "acknowledged", "resolved", "all"]);
const EXCEPTION_ACTIONS = Object.freeze(["opened", "acknowledged", "note", "resolved", "reopened"]);
const ACTIVE_FULFILLMENT_STATUSES = Object.freeze([
  "confirmed", "processing", "packed", "dispatched", "in_transit", "out_for_delivery",
]);
const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
const MAX_PAGE = 10000;
const MAX_MIN_AGE_HOURS = 24 * 365;
const MAX_HISTORY_ROWS = 200;

function validId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  return typeof value === "string" && /^[1-9]\d{0,14}$/.test(value) ? Number(value) : null;
}

function positiveInteger(value, fallback, max, { allowZero = false } = {}) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value);
  if (!/^\d{1,6}$/.test(text)) return null;
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed > max) return null;
  if (!allowZero && parsed < 1) return null;
  return parsed;
}

function stateOf(row) {
  if (!row) return null;
  if (row.status === "resolved") return "resolved";
  return row.acknowledged_at ? "acknowledged" : "open";
}

// One key format for the whole exception workflow. The lifecycle cycle is part of
// every transition key, so a resolution in cycle 2 can never collide with the
// resolution that ended cycle 1. The format is documented in the M23 plan.
function exceptionEventKey(exceptionId, lifecycleCycle, action, suffix = null) {
  const cycle = Number(lifecycleCycle);
  if (!Number.isSafeInteger(cycle) || cycle < 1) throw new TypeError("A valid lifecycle cycle is required");
  const base = `delivery-exception:${Number(exceptionId)}:cycle:${cycle}:${action}`;
  return suffix === null || suffix === undefined ? base : `${base}:${suffix}`;
}

function ageInHours(createdAt, now) {
  const created = new Date(`${String(createdAt).replace(" ", "T")}Z`);
  if (Number.isNaN(created.getTime())) return null;
  const reference = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  return Math.max(0, Math.floor((reference.getTime() - created.getTime()) / 3600000));
}

// Only the verified six-digit destination PIN is operationally useful for an
// exception. Street, city and coordinates stay out of every exception response.
function destinationPincode(row) {
  try {
    const address = readOrderAddress(row, { expectedOrderId: Number(row.order_id) });
    const pin = typeof address?.pincode === "string" ? address.pincode.trim() : "";
    return /^\d{6}$/.test(pin) ? pin : null;
  } catch {
    return null;
  }
}

function parseExceptionQuery(query = {}) {
  const source = query && typeof query === "object" && !Array.isArray(query) ? query : {};
  const state = source.state ?? source.status ?? "open";
  if (!EXCEPTION_STATES.includes(state)) return { error: "Invalid delivery exception state" };
  const page = positiveInteger(source.page, 1, MAX_PAGE);
  const pageSize = positiveInteger(source.pageSize, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
  const minAgeHours = positiveInteger(source.minAgeHours, 0, MAX_MIN_AGE_HOURS, { allowZero: true });
  if (page === null) return { error: "Invalid page" };
  if (pageSize === null) return { error: "Invalid page size" };
  if (minAgeHours === null) return { error: "Invalid minimum age" };
  const filters = { state, page, pageSize, minAgeHours, farmerUserId: null, orderId: null, fulfillmentId: null };
  for (const [key, queryKey] of [["farmerUserId", "farmerUserId"], ["orderId", "orderId"], ["fulfillmentId", "fulfillmentId"]]) {
    if (source[queryKey] === undefined || source[queryKey] === null || source[queryKey] === "") continue;
    const parsed = validId(source[queryKey]);
    if (parsed === null) return { error: `Invalid ${key}` };
    filters[key] = parsed;
  }
  return filters;
}

const EXCEPTION_SELECT = `x.id,x.order_id,x.fulfillment_id,x.lifecycle_cycle,x.status,x.acknowledged_at,
  x.acknowledged_by_user_id,x.reason,x.resolution,x.opened_by_user_id,x.resolved_by_user_id,
  x.created_at,x.updated_at,x.resolved_at,
  f.responsible_farmer_user_id,f.status AS fulfillment_status,
  COALESCE(NULLIF(fa.farm_name,''),fu.name) AS responsible_farm_name,
  q.selected_method,e.earliest_at AS eta_earliest_at,e.latest_at AS eta_latest_at,
  o.address,o.order_address_ciphertext,o.order_address_nonce,
  o.order_address_authentication_tag,o.order_address_format_version,o.order_address_key_version`;

const EXCEPTION_FROM = `FROM order_delivery_exceptions x
  JOIN order_fulfillments f ON f.id=x.fulfillment_id
  JOIN orders o ON o.id=x.order_id
  LEFT JOIN users fu ON fu.id=f.responsible_farmer_user_id
  LEFT JOIN farmer_applications fa ON fa.user_id=f.responsible_farmer_user_id
  LEFT JOIN order_delivery_quote_fulfillments qf ON qf.fulfillment_id=f.id
  LEFT JOIN order_delivery_quotes q ON q.id=qf.quote_id
  LEFT JOIN order_fulfillment_eta e ON e.fulfillment_id=f.id`;

function exceptionRow(row, now = new Date()) {
  return {
    id: Number(row.id),
    orderId: Number(row.order_id),
    fulfillmentId: Number(row.fulfillment_id),
    state: stateOf(row),
    status: row.status,
    lifecycleCycle: Number(row.lifecycle_cycle || 1),
    acknowledgedAt: row.acknowledged_at || null,
    acknowledgedByUserId: row.acknowledged_by_user_id === null || row.acknowledged_by_user_id === undefined
      ? null : Number(row.acknowledged_by_user_id),
    reason: row.reason,
    resolution: row.resolution || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at || null,
    ageHours: ageInHours(row.created_at, now),
    responsibleFarmerUserId: row.responsible_farmer_user_id === null || row.responsible_farmer_user_id === undefined
      ? null : Number(row.responsible_farmer_user_id),
    responsibleFarmName: row.responsible_farm_name || null,
    fulfillmentStatus: row.fulfillment_status,
    selectedMethod: row.selected_method || null,
    earliestAt: row.eta_earliest_at || null,
    latestAt: row.eta_latest_at || null,
    destinationPin: destinationPincode(row),
  };
}

async function listDeliveryExceptions(db, filters, { now = new Date() } = {}) {
  const clauses = [];
  const params = [];
  if (filters.state === "open") clauses.push("x.status='open' AND x.acknowledged_at IS NULL");
  else if (filters.state === "acknowledged") clauses.push("x.status='open' AND x.acknowledged_at IS NOT NULL");
  else if (filters.state === "resolved") clauses.push("x.status='resolved'");
  if (filters.farmerUserId !== null) { clauses.push("f.responsible_farmer_user_id=?"); params.push(filters.farmerUserId); }
  if (filters.orderId !== null) { clauses.push("x.order_id=?"); params.push(filters.orderId); }
  if (filters.fulfillmentId !== null) { clauses.push("x.fulfillment_id=?"); params.push(filters.fulfillmentId); }
  if (filters.minAgeHours > 0) {
    const cutoff = new Date(new Date(now).getTime() - filters.minAgeHours * 3600000);
    clauses.push("x.created_at<=?");
    params.push(safeTimestamp(cutoff));
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const totals = await get(db, `SELECT COUNT(*) AS total ${EXCEPTION_FROM} ${where}`, params);
  const total = Number(totals?.total || 0);
  const offset = (filters.page - 1) * filters.pageSize;
  const rows = await all(db, `SELECT ${EXCEPTION_SELECT} ${EXCEPTION_FROM} ${where}
    ORDER BY x.created_at DESC,x.id DESC LIMIT ? OFFSET ?`, [...params, filters.pageSize, offset]);
  return {
    exceptions: rows.map((row) => exceptionRow(row, now)),
    pagination: {
      page: filters.page,
      pageSize: filters.pageSize,
      total,
      pageCount: Math.max(1, Math.ceil(total / filters.pageSize)),
      hasMore: offset + rows.length < total,
    },
  };
}

async function loadDeliveryExceptionDetail(db, exceptionId, { now = new Date() } = {}) {
  const row = await get(db, `SELECT ${EXCEPTION_SELECT} ${EXCEPTION_FROM} WHERE x.id=?`, [exceptionId]);
  if (!row) return null;
  const [order, actionHistory, progressHistory] = await Promise.all([
    get(db, "SELECT id,status,payment_status,created_at FROM orders WHERE id=?", [row.order_id]),
    all(db, `SELECT id,action,lifecycle_cycle,from_state,to_state,actor_user_id,actor_role,note,created_at
      FROM order_delivery_exception_events WHERE exception_id=? ORDER BY id LIMIT ?`, [exceptionId, MAX_HISTORY_ROWS]),
    all(db, `SELECT id,event_type,from_status,to_status,actor_role,created_at
      FROM order_status_events WHERE fulfillment_id=? ORDER BY id DESC LIMIT 25`, [row.fulfillment_id]),
  ]);
  const exception = exceptionRow(row, now);
  return {
    exception,
    order: order ? {
      id: Number(order.id),
      status: order.status,
      paymentStatus: order.payment_status,
      createdAt: order.created_at,
    } : null,
    fulfillment: {
      id: Number(row.fulfillment_id),
      status: row.fulfillment_status,
      selectedMethod: exception.selectedMethod,
      responsibleFarmerUserId: exception.responsibleFarmerUserId,
      responsibleFarmName: exception.responsibleFarmName,
    },
    actionHistory: actionHistory.map((entry) => ({
      id: Number(entry.id),
      action: entry.action,
      lifecycleCycle: Number(entry.lifecycle_cycle || 1),
      fromState: entry.from_state || null,
      toState: entry.to_state,
      actorUserId: Number(entry.actor_user_id),
      actorRole: entry.actor_role,
      note: entry.note || null,
      createdAt: entry.created_at,
    })),
    progressHistory: progressHistory.reverse().map((entry) => ({
      id: Number(entry.id),
      eventType: entry.event_type,
      fromStatus: entry.from_status || null,
      toStatus: entry.to_status || null,
      actorRole: entry.actor_role,
      createdAt: entry.created_at,
    })),
  };
}

// A deterministic or caller-supplied idempotency key makes the append safe to
// retry: an identical repeated request inserts nothing and reports replayed. A key
// reused with different content is a conflict, never a silent success. Constraint
// failures are left to surface because the insert is not an OR IGNORE statement.
async function appendExceptionEvent(db, {
  exceptionId,
  orderId,
  fulfillmentId,
  eventKey,
  action,
  lifecycleCycle,
  fromState = null,
  toState,
  actorUserId,
  actorRole = "admin",
  note = null,
  now = new Date(),
}) {
  if (!EXCEPTION_ACTIONS.includes(action)) throw new TypeError("Invalid delivery exception action");
  if (typeof eventKey !== "string" || eventKey.length < 8 || eventKey.length > 200) throw new TypeError("Invalid delivery exception event key");
  const cycle = Number(lifecycleCycle);
  if (!Number.isSafeInteger(cycle) || cycle < 1) throw new TypeError("A valid lifecycle cycle is required");
  const existing = await get(db, `SELECT exception_id,action,lifecycle_cycle,from_state,to_state,actor_user_id,actor_role,note
    FROM order_delivery_exception_events WHERE event_key=?`, [eventKey]);
  if (existing) {
    const sameEvent = Number(existing.exception_id) === Number(exceptionId)
      && existing.action === action
      && Number(existing.lifecycle_cycle) === cycle
      && (existing.from_state || null) === (fromState || null)
      && existing.to_state === toState
      && Number(existing.actor_user_id) === Number(actorUserId)
      && existing.actor_role === actorRole
      && (existing.note || null) === (note || null);
    if (!sameEvent) {
      throw Object.assign(new Error("This exception event key was already used with different content"), {
        code: "IDEMPOTENCY_KEY_REUSED",
      });
    }
    return false;
  }
  const result = await run(db, `INSERT INTO order_delivery_exception_events
    (exception_id,order_id,fulfillment_id,event_key,action,lifecycle_cycle,from_state,to_state,actor_user_id,actor_role,note,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  [exceptionId, orderId, fulfillmentId, eventKey, action, cycle, fromState, toState, actorUserId, actorRole, note, safeTimestamp(now)]);
  return result.changes === 1;
}

module.exports = {
  ACTIVE_FULFILLMENT_STATUSES,
  EXCEPTION_ACTIONS,
  EXCEPTION_STATES,
  MAX_PAGE_SIZE,
  appendExceptionEvent,
  exceptionEventKey,
  exceptionRow,
  listDeliveryExceptions,
  loadDeliveryExceptionDetail,
  parseExceptionQuery,
  stateOf,
};
