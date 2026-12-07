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

function demoImageAttributionPredicate(imageAlias = "product_images", attributionAlias = "demo_image_attributions") {
  const identifier = /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?[A-Za-z_][A-Za-z0-9_]*$/;
  if (!identifier.test(imageAlias) || !identifier.test(attributionAlias)) {
    throw new TypeError("Image attribution SQL aliases must be qualified column names");
  }
  const licenseUrl = `lower(${attributionAlias}.license_url)`;
  return `EXISTS (
    SELECT 1 FROM demo_image_attributions ${attributionAlias}
    WHERE ${attributionAlias}.product_image_id=${imageAlias}.id
      AND ${attributionAlias}.product_id=${imageAlias}.product_id
      AND ${attributionAlias}.provider IN ('openverse','wikimedia-commons')
      AND ${attributionAlias}.license IN ('cc0','pdm','by','by-sa')
      AND trim(${attributionAlias}.title)<>''
      AND trim(${attributionAlias}.creator)<>''
      AND trim(${attributionAlias}.attribution_text)<>''
      AND trim(${attributionAlias}.provider_asset_id)<>''
      AND lower(${attributionAlias}.source_url) LIKE 'https://%'
      AND lower(${attributionAlias}.original_image_url) LIKE 'https://%'
      AND json_valid(${attributionAlias}.original_metadata_json)
      AND ${attributionAlias}.verified_source_license_url=${attributionAlias}.license_url
      AND (
        (${attributionAlias}.license='by' AND ${attributionAlias}.license_version IN ('2.0','2.5','3.0','4.0')
          AND ${licenseUrl}='https://creativecommons.org/licenses/by/'||${attributionAlias}.license_version||'/')
        OR (${attributionAlias}.license='by-sa' AND ${attributionAlias}.license_version IN ('2.0','2.5','3.0','4.0')
          AND ${licenseUrl}='https://creativecommons.org/licenses/by-sa/'||${attributionAlias}.license_version||'/')
        OR (${attributionAlias}.license='cc0' AND ${attributionAlias}.license_version='1.0'
          AND ${licenseUrl}='https://creativecommons.org/publicdomain/zero/1.0/')
        OR (${attributionAlias}.license='pdm' AND ${attributionAlias}.license_version='1.0'
          AND ${licenseUrl}='https://creativecommons.org/publicdomain/mark/1.0/')
      )
  )`;
}

function publicProductImagePredicate(imageAlias = "product_images") {
  return `(${publicImageRightsPredicate(`${imageAlias}.rights_status`)} OR ${demoImageAttributionPredicate(imageAlias)})`;
}

module.exports = {
  PUBLIC_IMAGE_RIGHTS_STATUSES,
  demoImageAttributionPredicate,
  isPublicImageRightsStatus,
  publicImageRightsPredicate,
  publicProductImagePredicate,
};
