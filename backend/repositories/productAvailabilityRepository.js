"use strict";

const { insertAdminAuditEvent } = require("./adminAuditRepository");

// Repository for the admin product availability update and its audit event.
// Both writes run inside one transaction on the same database connection.
function ph(db, n) {
  return db.client === "postgres" ? `$${n}` : "?";
}

// products.available and auto_sold_out are INTEGER 0/1 in SQLite and
// BOOLEAN in PostgreSQL. Convert the flag to the type of the active database.
function flagValue(db, value) {
  return db.client === "postgres" ? Boolean(value) : (value ? 1 : 0);
}

// Updates products.available and resets auto_sold_out in one transaction and
// appends the product.availability_changed audit event on the same transaction
// handle. Returns null when the product is missing, { archived: true } for an
// archived product, { blocked: true } when enabling without stock, or
// { ok: true } when both writes commit.
async function updateProductAvailability(db, { productId, available, actorUserId, requestId = null } = {}) {
  return db.transaction(async (tx) => {
    const product = await tx.queryOne(
      `SELECT id,quantity,available,archived_at FROM products WHERE id=${ph(tx, 1)}`,
      [productId]
    );
    if (!product) return null;
    if (product.archived_at) return { archived: true };
    if (available && Number(product.quantity) <= 0) return { blocked: true };
    const updated = await tx.run(
      `UPDATE products SET available=${ph(tx, 1)},auto_sold_out=${ph(tx, 2)},updated_at=CURRENT_TIMESTAMP WHERE id=${ph(tx, 3)} AND archived_at IS NULL`,
      [flagValue(db, available), flagValue(db, false), productId]
    );
    if (updated.rowCount !== 1) return { archived: true };
    await insertAdminAuditEvent(tx, {
      actorUserId,
      action: "product.availability_changed",
      entityType: "product",
      entityId: productId,
      metadata: { from_available: Boolean(product.available), to_available: Boolean(available) },
      requestId,
    });
    return { ok: true };
  });
}

module.exports = { updateProductAvailability };
