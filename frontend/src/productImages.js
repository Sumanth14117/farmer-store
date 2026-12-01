import { API_BASE } from "./api.js";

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

export function localProductImage(product) {
  const primaryUrl = product?.primary_image?.url;
  if (product?.primary_image?.provider === "pexels") {
    try {
      const url = new URL(primaryUrl);
      if (url.protocol === "https:" && url.hostname === "images.pexels.com") return url.toString();
    } catch {
      return "/images/fallback.svg";
    }
  }
  if (typeof primaryUrl === "string" && primaryUrl.startsWith("/api/product-images/")) {
    const base = API_BASE.startsWith("http") ? API_BASE : typeof window !== "undefined" ? window.location.origin : "http://localhost";
    return new URL(primaryUrl, base).toString();
  }
  if (typeof product?.image === "string" && product.image.startsWith("/api/product-images/")) {
    const base = API_BASE.startsWith("http") ? API_BASE : typeof window !== "undefined" ? window.location.origin : "http://localhost";
    return new URL(product.image, base).toString();
  }
  const storedName = /^(?:\/images\/)?([A-Za-z0-9._-]+)$/.exec(typeof product?.image === "string" ? product.image : "");
  if (storedName) return `/images/${legacyImageNames[storedName[1]] || storedName[1]}`;
  const match = imageByName.find(([pattern]) => pattern.test(String(product?.name || "").toLowerCase()));
  return `/images/${match?.[1] || "fallback.svg"}`;
}

export function galleryImageUrl(image) {
  if (image?.provider === "pexels") return localProductImage({ primary_image: image });
  if (typeof image?.storage_key === "string" && /^[A-Za-z0-9_-]{20,100}$/.test(image.storage_key)) {
    const base = API_BASE.startsWith("http") ? API_BASE : typeof window !== "undefined" ? window.location.origin : "http://localhost";
    return new URL(`/api/product-images/${encodeURIComponent(image.storage_key)}`, base).toString();
  }
  return "/images/fallback.svg";
}
