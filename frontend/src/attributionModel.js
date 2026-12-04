// Attribution presentation helpers. They never rewrite creator names: the creator is
// either a stored field or the leading part of the stored attribution text.

const LICENCE_IN_TEXT = /\b(CC BY(?:-SA)?(?:-NC)?(?:-ND)?|CC0|PDM|Public Domain(?: Mark)?)\b/i;

function cleanName(value) {
  return typeof value === "string" ? value.replace(/^["'\s]+|["'\s]+$/g, "").trim() : "";
}

// Gallery rows expose rights_* columns while card responses use the plain names.
export function attributionText(image) {
  if (!image) return "";
  return [image.attribution_text, image.rights_attribution_text]
    .find((value) => typeof value === "string" && value.trim())?.trim() || "";
}

export function attributionCreator(image) {
  if (!image) return "";
  if (typeof image.creator === "string" && image.creator.trim()) return image.creator.trim();
  const text = attributionText(image);
  if (!text) return "";
  const byline = /"([^"]+)"\s+by\s+([^,]+?)\s+(?:is licensed|is marked|\(|,)/i.exec(text);
  if (byline) return cleanName(byline[2]);
  if (text.includes(",")) {
    const first = cleanName(text.split(",")[0]);
    if (first && first.length <= 80) return first;
  }
  if (!LICENCE_IN_TEXT.test(text) && text.length <= 80) return cleanName(text);
  return "";
}

// Readable licence label: short codes are expanded, full licences kept verbatim.
export function licenceLabel(image) {
  if (!image) return "";
  const raw = [image.license_name, image.rights_license_name, image.license, image.rights_license_name]
    .find((value) => typeof value === "string" && value.trim());
  const text = raw ? raw.trim() : licenceFromText(attributionText(image));
  if (!text) return "";
  if (/^CC\s/i.test(text) || /^CC0/i.test(text)) return text;
  if (/^BY(?:-|\s)/i.test(text)) return `CC ${text}`;
  if (/^PDM\b/i.test(text)) return text.replace(/^PDM\b/i, "Public Domain Mark");
  if (/^Public Domain/i.test(text)) return text;
  return text.length <= 40 ? text : "";
}

function licenceFromText(value) {
  if (typeof value !== "string") return "";
  const match = LICENCE_IN_TEXT.exec(value);
  if (!match) return "";
  const version = new RegExp(`${match[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*(\\d+(?:\\.\\d+)?)`).exec(value);
  return version && !/Public Domain$/i.test(match[1]) ? `${match[1]} ${version[1]}` : match[1];
}

export function attributionSourceUrl(image) {
  if (!image) return "";
  return [image.attribution_url, image.rights_attribution_url, image.source_url].find((value) => typeof value === "string" && /^https?:\/\//i.test(value)) || "";
}

export function attributionLicenceUrl(image) {
  if (!image) return "";
  return [image.license_url, image.rights_license_url].find((value) => typeof value === "string" && /^https?:\/\//i.test(value)) || "";
}

export function attributionFullText(image) {
  if (!image) return "";
  const text = attributionText(image);
  if (text) return text;
  const creator = attributionCreator(image);
  const licence = licenceLabel(image);
  return [creator && `Photo by ${creator}`, licence].filter(Boolean).join(" · ");
}
