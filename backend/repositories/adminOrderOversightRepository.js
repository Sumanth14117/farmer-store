"use strict";

function ph(db, n) {
  return db.client === "postgres" ? `$${n}` : "?";
}

function utcText(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace("T", " ");
  return value;
}

function normalizeDates(row) {
  const output = {};
  for (const [key, value] of Object.entries(row)) output[key] = value instanceof Date ? utcText(value) : value;
  return output;
}

function jsonText(value) {
  if (value === null || value === undefined) return value;
  return typeof value === "string" ? value : JSON.stringify(value);
}

function normalizeOrderListRow(row) {
  return {
    ...normalizeDates(row),
    id: Number(row.id),
    user_id: Number(row.user_id),
    total: Number(row.total),
    fulfillment_count: Number(row.fulfillment_count || 0),
    event_count: Number(row.event_count || 0),
    failed_notification_count: Number(row.failed_notification_count || 0),
  };
}

function orderSearchClause(db, { status, paymentStatus, from, to, q, like }) {
  const where = [];
  const params = [];
  if (status !== "all") {
    params.push(status);
    where.push(`o.status=${ph(db, params.length)}`);
  }
  if (paymentStatus !== "all") {
    params.push(paymentStatus);
    where.push(`o.payment_status=${ph(db, params.length)}`);
  }
  if (q) {
    params.push(q);
    const idParam = ph(db, params.length);
    if (db.client === "postgres") {
      params.push(like, like);
      where.push(`(CAST(o.id AS TEXT)=${idParam} OR LOWER(u.email) LIKE LOWER(${ph(db, params.length - 1)}) ESCAPE '\\' OR LOWER(u.name) LIKE LOWER(${ph(db, params.length)}) ESCAPE '\\')`);
    } else {
      params.push(like, like);
      where.push(`(CAST(o.id AS TEXT)=${idParam} OR u.email LIKE ${ph(db, params.length - 1)} ESCAPE '\\' OR u.name LIKE ${ph(db, params.length)} ESCAPE '\\')`);
    }
  }
  if (from) {
    params.push(from);
    where.push(db.client === "postgres"
      ? `(o.created_at AT TIME ZONE 'UTC')::date >= CAST(${ph(db, params.length)} AS DATE)`
      : `date(o.created_at)>=date(${ph(db, params.length)})`);
  }
  if (to) {
    params.push(to);
    where.push(db.client === "postgres"
      ? `(o.created_at AT TIME ZONE 'UTC')::date <= CAST(${ph(db, params.length)} AS DATE)`
      : `date(o.created_at)<=date(${ph(db, params.length)})`);
  }
  return { clause: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
}

async function listAdminOrders(db, { status, paymentStatus, from, to, q, like, limit, offset }) {
  const { clause, params } = orderSearchClause(db, { status, paymentStatus, from, to, q, like });
  const rowsResult = await db.query(
    `SELECT o.id,o.user_id,u.name AS customer_name,u.email AS customer_email,o.status,
      o.payment_status,o.total,o.currency,o.created_at,o.paid_at,
      (SELECT COUNT(*) FROM order_fulfillments f WHERE f.order_id=o.id) AS fulfillment_count,
      (SELECT COUNT(*) FROM order_status_events e WHERE e.order_id=o.id) AS event_count,
      (SELECT COUNT(*) FROM notification_delivery_jobs j WHERE j.order_id=o.id AND j.status='failed') AS failed_notification_count
     FROM orders o JOIN users u ON u.id=o.user_id
     ${clause}
     ORDER BY o.created_at DESC,o.id DESC LIMIT ${ph(db, params.length + 1)} OFFSET ${ph(db, params.length + 2)}`,
    [...params, limit, offset]
  );
  const total = await db.queryOne(
    `SELECT COUNT(*) AS n FROM orders o JOIN users u ON u.id=o.user_id ${clause}`, params);
  return { rows: (rowsResult.rows || []).map(normalizeOrderListRow), total: Number(total?.n || 0) };
}

async function getAdminOrderDetailData(db, orderId) {
  const rawOrder = await db.queryOne(
    `SELECT o.*,u.name AS customer_name,u.email AS customer_email,u.status AS customer_status
     FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=${ph(db, 1)}`, [orderId]);
  if (!rawOrder) return null;
  const order = normalizeDates(rawOrder);
  order.id = Number(order.id);
  order.user_id = Number(order.user_id);
  if (Object.hasOwn(order, "items")) order.items = jsonText(order.items);
  if (Object.hasOwn(order, "address")) order.address = jsonText(order.address);
  const [eventsResult, fulfillmentsResult, cancellationsResult, refundsResult, jobsResult] = await Promise.all([
    db.query(
      `SELECT id,fulfillment_id,actor_role,event_type,from_status,to_status,details_json,created_at
       FROM order_status_events WHERE order_id=${ph(db, 1)} ORDER BY created_at,id LIMIT 200`, [orderId]),
    db.query(
      `SELECT f.id,f.farmer_user_id,f.responsible_farmer_user_id,f.ownership_status,f.status,f.accepted_at,f.dispatched_at,
        f.delivered_at,f.created_at,f.updated_at,f.items_snapshot_json,
        COALESCE(NULLIF(a.farm_name,''),u.name) AS farm_name,
        COALESCE(NULLIF(responsible_app.farm_name,''),responsible.name) AS responsible_farm_name,
        q.selected_method AS delivery_method,q.coverage_result,q.model_version,q.quoted_at,
        q.distance_meters_rounded,e.earliest_at,e.latest_at,e.updated_by_role,e.updated_at AS eta_updated_at,
        (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=f.id
          AND se.event_type IN ('delivery_eta_published','delivery_eta_updated') ORDER BY se.id DESC LIMIT 1) AS eta_event_id,
        (SELECT se.created_at FROM order_status_events se WHERE se.fulfillment_id=f.id
          AND se.event_type IN ('farmer_accepted','processing_started','packed','dispatched','in_transit','out_for_delivery','delivered') ORDER BY se.id DESC LIMIT 1) AS progress_at,
        (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=f.id
          AND se.event_type IN ('farmer_accepted','processing_started','packed','dispatched','in_transit','out_for_delivery','delivered') ORDER BY se.id DESC LIMIT 1) AS progress_event_id,
        COALESCE((SELECT se.created_at FROM order_status_events se WHERE se.fulfillment_id=f.id
          AND se.event_type IN ('fulfillment_reassigned','fulfillment_assigned') ORDER BY se.id DESC LIMIT 1),
          (SELECT MAX(re.created_at) FROM order_fulfillment_responsibility_events re WHERE re.fulfillment_id=f.id)) AS responsibility_changed_at,
        (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=f.id
          AND se.event_type IN ('fulfillment_reassigned','fulfillment_assigned') ORDER BY se.id DESC LIMIT 1) AS responsibility_event_id,
        (SELECT se.created_at FROM order_status_events se WHERE se.fulfillment_id=f.id
          AND se.event_type IN ('delivery_exception_opened','delivery_exception_resolved') ORDER BY se.id DESC LIMIT 1) AS exception_at,
        (SELECT se.id FROM order_status_events se WHERE se.fulfillment_id=f.id
          AND se.event_type IN ('delivery_exception_opened','delivery_exception_resolved') ORDER BY se.id DESC LIMIT 1) AS exception_event_id,
        (SELECT COUNT(*) FROM order_delivery_exceptions de WHERE de.fulfillment_id=f.id AND de.status='open') AS open_delivery_exception_count
       FROM order_fulfillments f
       LEFT JOIN users u ON u.id=f.farmer_user_id
       LEFT JOIN farmer_applications a ON a.user_id=f.farmer_user_id
       LEFT JOIN users responsible ON responsible.id=f.responsible_farmer_user_id
       LEFT JOIN farmer_applications responsible_app ON responsible_app.user_id=f.responsible_farmer_user_id
       LEFT JOIN order_delivery_quote_fulfillments qf ON qf.fulfillment_id=f.id
       LEFT JOIN order_delivery_quotes q ON q.id=qf.quote_id
       LEFT JOIN order_fulfillment_eta e ON e.fulfillment_id=f.id
       WHERE f.order_id=${ph(db, 1)} ORDER BY f.id`, [orderId]),
    db.query(
      `SELECT id,fulfillment_id,status,reason,decision_reason,created_at,decided_at
       FROM order_cancellation_requests WHERE order_id=${ph(db, 1)} ORDER BY created_at,id`, [orderId]),
    db.query(
      `SELECT id,fulfillment_id,amount_minor,currency,status,reason,created_at,completed_at
       FROM order_refund_requests WHERE order_id=${ph(db, 1)} ORDER BY created_at,id`, [orderId]),
    db.query(
      `SELECT id,user_id,event_key,event_type,audience,status,attempts,max_attempts,next_attempt_at,
        last_attempt_at,delivered_at,expires_at,error_class,last_error,created_at
       FROM notification_delivery_jobs WHERE order_id=${ph(db, 1)} ORDER BY created_at,id LIMIT 100`, [orderId]),
  ]);
  const events = (eventsResult.rows || []).map((row) => ({
    ...normalizeDates(row),
    id: Number(row.id),
    fulfillment_id: row.fulfillment_id === null ? null : Number(row.fulfillment_id),
    details_json: jsonText(row.details_json),
  }));
  const fulfillments = (fulfillmentsResult.rows || []).map((row) => ({
    ...normalizeDates(row),
    id: Number(row.id),
    farmer_user_id: row.farmer_user_id === null ? null : Number(row.farmer_user_id),
    responsible_farmer_user_id: row.responsible_farmer_user_id === null ? null : Number(row.responsible_farmer_user_id),
    items_snapshot_json: jsonText(row.items_snapshot_json),
    eta_event_id: row.eta_event_id === null ? null : Number(row.eta_event_id),
    progress_event_id: row.progress_event_id === null ? null : Number(row.progress_event_id),
    responsibility_event_id: row.responsibility_event_id === null ? null : Number(row.responsibility_event_id),
    exception_event_id: row.exception_event_id === null ? null : Number(row.exception_event_id),
    open_delivery_exception_count: Number(row.open_delivery_exception_count || 0),
    distance_meters_rounded: row.distance_meters_rounded === null ? null : Number(row.distance_meters_rounded),
  }));
  const cancellations = (cancellationsResult.rows || []).map((row) => ({
    ...normalizeDates(row),
    id: Number(row.id),
    fulfillment_id: row.fulfillment_id === null ? null : Number(row.fulfillment_id),
  }));
  const refunds = (refundsResult.rows || []).map((row) => ({
    ...normalizeDates(row),
    id: Number(row.id),
    fulfillment_id: row.fulfillment_id === null ? null : Number(row.fulfillment_id),
    amount_minor: Number(row.amount_minor),
  }));
  const jobs = (jobsResult.rows || []).map((row) => ({
    ...normalizeDates(row),
    id: Number(row.id),
    user_id: Number(row.user_id),
    attempts: Number(row.attempts),
    max_attempts: Number(row.max_attempts),
  }));
  return { order, events, fulfillments, cancellations, refunds, jobs };
}

module.exports = { listAdminOrders, getAdminOrderDetailData };
