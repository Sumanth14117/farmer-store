const { publicImageRightsPredicate } = require("./imageRights");

const PUBLIC_CARD_FROM = `products p
  LEFT JOIN users u ON u.id=p.owner_user_id
  LEFT JOIN farmer_applications a ON a.user_id=u.id
  LEFT JOIN product_categories c ON c.id=p.category_id
  LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id AND ${publicImageRightsPredicate("im.rights_status")}
  LEFT JOIN provider_images pi ON pi.id=p.primary_external_image_id AND pi.product_id=p.id`;
const PUBLIC_CARD_COLUMNS = `p.id,p.name,p.description,p.price_minor,p.price,p.unit,p.quantity,c.name AS category,
  COALESCE(a.farm_name,u.name) AS farmer_name,im.storage_key AS local_storage_key,
  im.source_type AS local_source_type,im.rights_status AS local_rights_status,
  im.rights_attribution_text AS local_attribution_text,im.rights_attribution_url AS local_attribution_url,
  im.rights_license_name AS local_license_name,im.rights_license_url AS local_license_url,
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
    primary_image = { url: `/api/product-images/${encodeURIComponent(row.local_storage_key)}`, source_type: row.local_source_type,
      rights_status: row.local_rights_status, attribution_text: row.local_attribution_text,
      attribution_url: row.local_attribution_url, license_name: row.local_license_name, license_url: row.local_license_url };
  }
  const image = primary_image?.url || null;
  return { id: row.id, name: row.name, description: row.description || "", price: Number(row.price_minor ?? Math.round(Number(row.price) * 100)) / 100,
    unit: row.unit || "kg", quantity: Number(row.quantity || 0), category: row.category || null,
    farmer_name: row.farmer_name || null, image, primary_image };
}

module.exports = { PUBLIC_CARD_FROM, PUBLIC_CARD_COLUMNS, mapPublicProductCard };
