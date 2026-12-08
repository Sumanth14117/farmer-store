const { publicProductImagePredicate } = require("./imageRights");

const PUBLIC_CARD_FROM = `products p
  LEFT JOIN users u ON u.id=p.owner_user_id
  LEFT JOIN farmer_applications a ON a.user_id=u.id
  LEFT JOIN product_categories c ON c.id=p.category_id
  LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id AND ${publicProductImagePredicate("im")}
  LEFT JOIN demo_image_attributions dia ON dia.product_image_id=im.id AND dia.product_id=im.product_id
  LEFT JOIN provider_images pi ON pi.id=p.primary_external_image_id AND pi.product_id=p.id`;
const PUBLIC_CARD_COLUMNS = `p.id,p.name,p.description,p.price_minor,p.price,p.unit,p.quantity,c.name AS category,
  p.catalogue_product_id,p.offer_seed_key,COALESCE(a.farm_name,u.name) AS farmer_name,a.public_id AS farmer_public_id,
  a.city_village AS farmer_city,a.district AS farmer_district,a.state AS farmer_state,u.is_demo AS farmer_is_demo,
  im.storage_key AS local_storage_key,
  im.source_type AS local_source_type,im.rights_status AS local_rights_status,
  im.rights_attribution_text AS local_attribution_text,im.rights_attribution_url AS local_attribution_url,
  im.rights_license_name AS local_license_name,im.rights_license_url AS local_license_url,
  dia.provider AS demo_provider,dia.creator AS demo_creator,dia.attribution_text AS demo_attribution_text,
  dia.source_url AS demo_source_url,dia.license AS demo_license,dia.license_version AS demo_license_version,
  dia.license_url AS demo_license_url,
  pi.image_url AS provider_image_url,pi.provider AS image_provider,pi.source_url AS image_source_url,
  pi.creator AS image_creator,pi.attribution_text AS image_attribution_text,pi.attribution_url AS image_attribution_url,
  pi.license_name AS image_license_name,pi.license_url AS image_license_url`;

function mapPublicProductCard(row) {
  let primary_image = null;
  if (row.provider_image_url) {
    primary_image = { url: row.provider_image_url, provider: row.image_provider, source_url: row.image_source_url,
      creator: row.image_creator, attribution_text: row.image_attribution_text, attribution_url: row.image_attribution_url,
      license_name: row.image_license_name, license_url: row.image_license_url };
  } else if (row.local_storage_key) {
    const demoLicense = row.demo_license === "by" ? `CC BY ${row.demo_license_version}`
      : row.demo_license === "by-sa" ? `CC BY-SA ${row.demo_license_version}`
        : row.demo_license === "cc0" ? `CC0 ${row.demo_license_version}`
          : row.demo_license === "pdm" ? `Public Domain Mark ${row.demo_license_version}` : null;
    primary_image = { url: `/api/product-images/${encodeURIComponent(row.local_storage_key)}`, source_type: row.demo_provider ? "demo_import" : row.local_source_type,
      rights_status: row.local_rights_status, attribution_url: row.local_attribution_url,
      creator: row.demo_creator || null, source_url: row.demo_source_url || null,
      attribution_text: row.demo_attribution_text || row.local_attribution_text,
      license_name: demoLicense || row.local_license_name, license_url: row.demo_license_url || row.local_license_url,
      demo_attribution_verified: Boolean(row.demo_provider), provider: row.demo_provider || null };
  }
  const image = primary_image?.url || null;
  return { id: row.id, name: row.name, description: row.description || "", price: Number(row.price_minor ?? Math.round(Number(row.price) * 100)) / 100,
    unit: row.unit || "kg", quantity: Number(row.quantity || 0), category: row.category || null,
    farmer_name: row.farmer_name || null, image, primary_image,
    catalogue_product_id: row.catalogue_product_id ?? null, offer_id: row.id,
    farmer_public_id: row.farmer_public_id || null,
    farmer_location: [row.farmer_city, row.farmer_district, row.farmer_state].filter(Boolean).join(", "),
    farmer_is_demo: Boolean(row.farmer_is_demo) };
}

module.exports = { PUBLIC_CARD_FROM, PUBLIC_CARD_COLUMNS, mapPublicProductCard };
