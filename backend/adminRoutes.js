const express = require("express");
const {
  all,
  get,
  run,
  transaction
} = require("./sqlite");
const {
  requireAdmin
} = require("./middleware");
const { statusKey, EXCLUDED_ORDER_STATUSES } = require("./farmerAnalytics");
const { currencyMinorUnits } = require("./orderLifecycle");
const { createAdminAnalyticsRouter } = require("./adminAnalyticsRoutes");
function publicUser(u) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    status: u.status,
    created_at: u.created_at,
    phone: u.phone || null,
    profile_image_url: u.profile_image_url || null,
    google_linked: Boolean(u.google_sub),
    has_password: Boolean(u.password_hash)
  };
}
function createAdminRouter({
  db,
  auth,
  now,
  sharedDb
}) {
  const router = express.Router();
  router.use("/analytics", createAdminAnalyticsRouter({ db, auth, now, sharedDb }));
  // Platform statistics. `totalOrders` and `totalItems` are placement counts for
  // every order ever created. `totalRevenue` (and `realizedRevenue`, its alias) is
  // realised revenue only: non-legacy orders whose payment is 'paid' and whose
  // canonical status is not in the analytics deny list. Pending-payment, cancelled,
  // expired, refunded and legacy orders are reported separately and never summed
  // into revenue. `placedOrderValue` is the face value of every order placed and is
  // deliberately NOT revenue.
  router.get("/stats", auth, requireAdmin, async (_req, res) => {
    try {
      const rows = await all(db, "SELECT id,items,total,status,payment_status,legacy,currency FROM orders");
      const excluded = new Set(EXCLUDED_ORDER_STATUSES);
      // Authoritative refund totals per order from the refund ledger.
      const refundRows = await all(db, "SELECT order_id, currency, COALESCE(SUM(amount_minor),0) AS amount FROM payment_refund_events GROUP BY order_id, currency");
      const refundsByOrder = new Map();
      for (const r of refundRows) refundsByOrder.set(Number(r.order_id), (refundsByOrder.get(Number(r.order_id)) || 0) + Number(r.amount || 0));
      let totalItems = 0;
      // Per-currency minor-unit accumulators (financial aggregation in integer minor units).
      const currencyMinor = new Map();
      const stats = {
        totalOrders: rows.length,
        totalItems: 0,
        totalRevenue: 0,
        realizedRevenue: 0,
        grossCapturedRevenue: 0,
        totalRefunded: 0,
        netRealizedRevenue: 0,
        grossCapturedRevenueMinor: 0,
        totalRefundedMinor: 0,
        netRealizedRevenueMinor: 0,
        placedOrderValue: 0,
        paidOrders: 0,
        pendingPaymentOrders: 0,
        confirmedOrders: 0,
        fulfilledOrders: 0,
        cancelledOrders: 0,
        expiredOrders: 0,
        legacyOrders: 0,
        nonInrOrders: 0,
        currency: "INR",
        currencies: {}
      };
      for (const row of rows) {
        const items = require("./orderRoutes").decodeOrder(row).items;
        totalItems += items.reduce((sum, item) => sum + item.qty, 0);
        if (row.currency === "INR") stats.placedOrderValue += Number(row.total || 0);
        const key = statusKey(row.status);
        const legacy = Number(row.legacy) === 1;
        const paid = row.payment_status === "paid";
        const inr = row.currency === "INR";
        const currency = String(row.currency || "INR");
        if (!inr) stats.nonInrOrders += 1;
        // Lifecycle buckets are mutually exclusive: a legacy order is reported as
        // legacy only, never also as confirmed/fulfilled from its historical status.
        if (legacy) stats.legacyOrders += 1;
        else if (key === "pending payment") stats.pendingPaymentOrders += 1;
        else if (key === "confirmed") stats.confirmedOrders += 1;
        else if (key === "fulfilled") stats.fulfilledOrders += 1;
        else if (key === "canceled") stats.cancelledOrders += 1;
        else if (key === "expired") stats.expiredOrders += 1;
        if (paid && !legacy && !excluded.has(key)) {
          stats.paidOrders += 1;
          const precision = currencyMinorUnits(currency);
          // Gross captured amount for this order in minor units.
          let grossMinor = 0;
          if (precision !== null) {
            const total = Number(row.total);
            if (Number.isFinite(total) && total >= 0) grossMinor = Math.round(total * 10 ** precision);
          }
          const refundedMinor = Number(refundsByOrder.get(Number(row.id)) || 0);
          const netMinor = grossMinor - refundedMinor;
          if (!currencyMinor.has(currency)) currencyMinor.set(currency, { gross: 0, refunded: 0, net: 0, paidOrders: 0 });
          const acc = currencyMinor.get(currency);
          acc.gross += grossMinor;
          acc.refunded += refundedMinor;
          acc.net += netMinor;
          acc.paidOrders += 1;
        }
      }
      stats.totalItems = totalItems;
      // Build per-currency major-unit figures and INR aggregate (backward compat).
      const inrPrecision = 2;
      let inrGrossMinor = 0, inrRefundedMinor = 0, inrNetMinor = 0;
      for (const [cur, acc] of currencyMinor.entries()) {
        const precision = currencyMinorUnits(cur);
        const div = precision === null ? 1 : 10 ** precision;
        const grossMajor = Math.round(acc.gross) / div;
        const refundedMajor = Math.round(acc.refunded) / div;
        const netMajor = Math.round(acc.net) / div;
        stats.currencies[cur] = {
          grossCapturedRevenue: Math.round(grossMajor * 100) / 100,
          totalRefunded: Math.round(refundedMajor * 100) / 100,
          netRealizedRevenue: Math.round(netMajor * 100) / 100,
          grossCapturedRevenueMinor: Math.round(acc.gross),
          totalRefundedMinor: Math.round(acc.refunded),
          netRealizedRevenueMinor: Math.round(acc.net),
          paidOrders: acc.paidOrders
        };
        if (cur === "INR") { inrGrossMinor = acc.gross; inrRefundedMinor = acc.refunded; inrNetMinor = acc.net; }
      }
      const inrDiv = 10 ** inrPrecision;
      stats.grossCapturedRevenue = Math.round((inrGrossMinor / inrDiv) * 100) / 100;
      stats.totalRefunded = Math.round((inrRefundedMinor / inrDiv) * 100) / 100;
      stats.netRealizedRevenue = Math.round((inrNetMinor / inrDiv) * 100) / 100;
      stats.grossCapturedRevenueMinor = inrGrossMinor;
      stats.totalRefundedMinor = inrRefundedMinor;
      stats.netRealizedRevenueMinor = inrNetMinor;
      // realizedRevenue/totalRevenue now mean NET realized revenue (gross - refunds).
      stats.realizedRevenue = stats.netRealizedRevenue;
      stats.totalRevenue = stats.netRealizedRevenue;
      stats.placedOrderValue = Math.round(stats.placedOrderValue * 100) / 100;
      return res.json(stats);
    } catch {
      return res.status(500).json({
        error: "Unable to load dashboard statistics"
      });
    }
  });
  router.get("/users", auth, requireAdmin, async (req, res) => {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25)),
      offset = Math.max(0, Number(req.query.offset) || 0);
    try {
      const rows = await all(db, "SELECT id,name,email,role,status,created_at,phone,profile_image_url,google_sub,password_hash FROM users ORDER BY id LIMIT ? OFFSET ?", [limit, offset]),
        count = await get(db, "SELECT COUNT(*) AS total FROM users");
      return res.json({
        users: rows.map(publicUser),
        total: count.total,
        limit,
        offset
      });
    } catch {
      return res.status(500).json({
        error: "Unable to list users"
      });
    }
  });
  router.patch("/users/:id/role", auth, requireAdmin, async (req, res) => {
    const id = Number(req.params.id),
      role = req.body?.role;
    if (!Number.isSafeInteger(id) || !['customer', 'farmer', 'admin', 'delivery_partner'].includes(role)) return res.status(400).json({
      error: "Invalid user or role"
    });
    if (id === req.user.id && role !== "admin") return res.status(409).json({
      error: "You cannot remove your own administrator role"
    });
    try {
      const result = await transaction(db, async () => {
        const target = await get(db, "SELECT id,role,status FROM users WHERE id=?", [id]);
        if (!target) return null;
        if (target.role === "admin" && role !== "admin" && target.status === "active") {
          const n = await get(db, "SELECT COUNT(*) AS count FROM users WHERE role='admin' AND status='active'");
          if (n.count <= 1) throw Object.assign(new Error("last_admin"), {
            code: "LAST_ADMIN"
          });
        }
        await run(db, "UPDATE users SET role=?,is_admin=? WHERE id=?", [role, role === "admin" ? 1 : 0, id]);
        await run(db, "INSERT INTO admin_audit_logs(admin_user_id,target_user_id,action,old_value,new_value) VALUES(?,?, 'role_change',?,?)", [req.user.id, id, target.role, role]);
        return get(db, "SELECT id,name,email,role,status,created_at,phone,profile_image_url,google_sub,password_hash FROM users WHERE id=?", [id]);
      });
      if (!result) return res.status(404).json({
        error: "User not found"
      });
      return res.json({
        user: publicUser(result)
      });
    } catch (e) {
      return res.status(e.code === "LAST_ADMIN" ? 409 : 500).json({
        error: e.code === "LAST_ADMIN" ? "At least one active administrator must remain" : "Unable to change role"
      });
    }
  });
  router.patch("/users/:id/status", auth, requireAdmin, async (req, res) => {
    const id = Number(req.params.id),
      status = req.body?.status;
    if (!Number.isSafeInteger(id) || !['active', 'suspended'].includes(status)) return res.status(400).json({
      error: "Invalid user or status"
    });
    if (id === req.user.id && status !== "active") return res.status(409).json({
      error: "You cannot suspend your own account"
    });
    try {
      const result = await transaction(db, async () => {
        const target = await get(db, "SELECT id,role,status FROM users WHERE id=?", [id]);
        if (!target) return null;
        if (target.role === "admin" && target.status === "active" && status !== "active") {
          const n = await get(db, "SELECT COUNT(*) AS count FROM users WHERE role='admin' AND status='active'");
          if (n.count <= 1) throw Object.assign(new Error("last_admin"), {
            code: "LAST_ADMIN"
          });
        }
        await run(db, "UPDATE users SET status=? WHERE id=?", [status, id]);
        if (status === "suspended") await run(db, "UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE user_id=?", [new Date().toISOString(), id]);
        await run(db, "INSERT INTO admin_audit_logs(admin_user_id,target_user_id,action,old_value,new_value) VALUES(?,?, 'status_change',?,?)", [req.user.id, id, target.status, status]);
        return get(db, "SELECT id,name,email,role,status,created_at,phone,profile_image_url,google_sub,password_hash FROM users WHERE id=?", [id]);
      });
      if (!result) return res.status(404).json({
        error: "User not found"
      });
      return res.json({
        user: publicUser(result)
      });
    } catch (e) {
      return res.status(e.code === "LAST_ADMIN" ? 409 : 500).json({
        error: e.code === "LAST_ADMIN" ? "At least one active administrator must remain" : "Unable to change account status"
      });
    }
  });
  return router;
}
module.exports = {
  createAdminRouter
};
