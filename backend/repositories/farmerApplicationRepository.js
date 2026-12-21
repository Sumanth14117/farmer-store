"use strict";

const APPLICANT_APPLICATION_COLUMNS = "id,public_id,revision,farm_name,full_name,contact_phone,contact_email,farm_description,farm_address,state,district,city_village,pincode,latitude,longitude,farming_type,primary_crops,additional_crop_info,farm_size,farm_size_unit,years_experience,farming_practices,directory_consent,directory_consent_updated_at,status,submitted_at,updated_at,reviewed_at,admin_feedback,rejection_reason";

function ph(db, n) {
  return db.client === "postgres" ? `$${n}` : "?";
}

const APPLICANT_APPLICATION_SELECT = `SELECT ${APPLICANT_APPLICATION_COLUMNS} FROM farmer_applications`;

async function loadApplication(db, userId) {
  const app = await db.queryOne(
    `SELECT ${APPLICANT_APPLICATION_COLUMNS} FROM farmer_applications WHERE user_id=${ph(db, 1)}`,
    [userId]
  );
  if (!app) return null;
  const events = await db.query(
    `SELECT id,revision,from_status,to_status,event_type,actor_role,comments,application_snapshot_json,created_at FROM farmer_application_events WHERE application_id=${ph(db, 1)} ORDER BY id`,
    [app.id]
  );
  app.events = events.rows || [];
  if (app && app.directory_consent !== undefined) app.directory_consent = app.directory_consent ? 1 : 0;
  return app;
}

async function updateDirectoryVisibility(db, { userId, userRole, consent }) {
  return db.transaction(async (tx) => {
    const app = await tx.queryOne(`SELECT * FROM farmer_applications WHERE user_id=${ph(tx, 1)}`, [userId]);
    if (!app) return { missing: true };
    if (userRole !== "farmer" || app.status !== "approved") return { conflict: true };
    const now = new Date().toISOString();
    const consentVal = consent ? 1 : 0;
    await tx.run(
      `UPDATE farmer_applications SET directory_consent=${ph(tx, 1)},directory_consent_updated_at=${ph(tx, 2)},updated_at=${ph(tx, 3)} WHERE id=${ph(tx, 4)} AND user_id=${ph(tx, 5)}`,
      [consentVal, now, now, app.id, userId]
    );
    const updated = await tx.queryOne(`${APPLICANT_APPLICATION_SELECT} WHERE id=${ph(tx, 1)} AND user_id=${ph(tx, 2)}`, [app.id, userId]);
    if (updated && updated.directory_consent !== undefined) updated.directory_consent = updated.directory_consent ? 1 : 0;
    await tx.run(
      `INSERT INTO farmer_application_events(application_id,revision,from_status,to_status,event_type,actor_user_id,actor_role,comments,application_snapshot_json) VALUES(${ph(tx, 1)},${ph(tx, 2)},${ph(tx, 3)},${ph(tx, 4)},${ph(tx, 5)},${ph(tx, 6)},${ph(tx, 7)},${ph(tx, 8)},${ph(tx, 9)})`,
      [app.id, app.revision, app.status, app.status, "saved", userId, userRole, consent ? "Farmer enabled public directory visibility" : "Farmer disabled public directory visibility", JSON.stringify({ directory_consent: consentVal, previous_directory_consent: app.directory_consent })]
    );
    return updated;
  });
}

module.exports = { loadApplication, APPLICANT_APPLICATION_COLUMNS, updateDirectoryVisibility };
