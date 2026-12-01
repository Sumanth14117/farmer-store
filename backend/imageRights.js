const PUBLIC_IMAGE_RIGHTS_STATUSES = Object.freeze(["farmer_attested", "admin_verified"]);

function isPublicImageRightsStatus(status) {
  return PUBLIC_IMAGE_RIGHTS_STATUSES.includes(status);
}

function publicImageRightsPredicate(column = "rights_status") {
  if (!/^(?:[A-Za-z_][A-Za-z0-9_]*\.)?[A-Za-z_][A-Za-z0-9_]*$/.test(column)) {
    throw new TypeError("Image rights SQL column must be a qualified column name");
  }
  return `${column} IN (${PUBLIC_IMAGE_RIGHTS_STATUSES.map((status) => `'${status}'`).join(",")})`;
}

module.exports = { PUBLIC_IMAGE_RIGHTS_STATUSES, isPublicImageRightsStatus, publicImageRightsPredicate };
