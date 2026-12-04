import { API_BASE } from "./api.js";
import { FALLBACK_IMAGE, productImageUrl, storedProductImageUrl } from "./imageUrlModel.js";

// Legacy product rows and orders may still store the removed third-party filenames
// ("axe.jpg" or "/images/axe.jpg"). They resolve to the project-created SVG replacements
// so no historical record is rewritten and no broken image is rendered.
const legacyImageNames = {
  "tomatoes-320860_1280.jpg": "tomatoes.svg",
  "potato.jpg": "potato.svg",
  "onion.jpg": "onion.svg",
  "banana.jpg": "banana.svg",
  "mango.jpg": "mango.svg",
  "chilli.jpg": "chilli.svg",
  "brown_rice.jpg": "brown_rice.svg",
  "rice.jpg": "rice.svg",
  "organicfertilizer.jpg": "organicfertilizer.svg",
  "npk_fertilizer.jpg": "npk_fertilizer.svg",
  "hoe.jpg": "hoe.svg",
  "axe.jpg": "axe.svg",
  "spade.jpg": "spade.svg",
};

const imageByName = [
  [/tomato/, "tomatoes.svg"], [/potato/, "potato.svg"], [/onion/, "onion.svg"],
  [/banana/, "banana.svg"], [/mango/, "mango.svg"], [/chilli|chili/, "chilli.svg"],
  [/brown\s*rice/, "brown_rice.svg"], [/(^|\s)rice/, "rice.svg"], [/fertilizer.*organic|organic.*fertilizer/, "organicfertilizer.svg"],
  [/npk|fertilizer/, "npk_fertilizer.svg"], [/hoe/, "hoe.svg"], [/axe/, "axe.svg"], [/spade|shovel/, "spade.svg"],
];

function currentOrigin() {
  return typeof window !== "undefined" ? window.location.origin : undefined;
}

export function localProductImage(product) {
  const primaryUrl = product?.primary_image?.url;
  if (product?.primary_image?.provider === "pexels") {
    try {
      const url = new URL(primaryUrl);
      if (url.protocol === "https:" && url.hostname === "images.pexels.com") return url.toString();
    } catch {
      return FALLBACK_IMAGE;
    }
  }
  const primaryFromKey = productImageUrl(product?.primary_image?.storage_key, API_BASE, currentOrigin());
  if (primaryFromKey !== FALLBACK_IMAGE) return primaryFromKey;
  const primaryFromApi = storedProductImageUrl(primaryUrl, API_BASE, currentOrigin());
  if (primaryFromApi) return primaryFromApi;
  const productFromApi = storedProductImageUrl(product?.image, API_BASE, currentOrigin());
  if (productFromApi) return productFromApi;
  const storedName = /^(?:\/images\/)?([A-Za-z0-9._-]+)$/.exec(typeof product?.image === "string" ? product.image : "");
  if (storedName) return `/images/${legacyImageNames[storedName[1]] || storedName[1]}`;
  const match = imageByName.find(([pattern]) => pattern.test(String(product?.name || "").toLowerCase()));
  return `/images/${match?.[1] || "fallback.svg"}`;
}

export function galleryImageUrl(image) {
  if (image?.provider === "pexels") return localProductImage({ primary_image: image });
  if (image?.storage_key) return productImageUrl(image.storage_key, API_BASE, currentOrigin());
  const stored = storedProductImageUrl(image?.url, API_BASE, currentOrigin());
  return stored || FALLBACK_IMAGE;
}
