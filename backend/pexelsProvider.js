const API_ORIGIN = "https://api.pexels.com";
const IMAGE_HOST = "images.pexels.com";
const PHOTO_HOST = "www.pexels.com";
const MAX_RESPONSE_BYTES = 1024 * 1024;
const LICENSE_URL = "https://www.pexels.com/license/";

function isProviderUrl(value, host) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === host && !url.username && !url.password;
  } catch {
    return false;
  }
}

async function readBoundedJson(response) {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) throw new Error("provider_response_too_large");
  if (!response.body) throw new Error("provider_response_empty");
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error("provider_response_too_large");
    }
    chunks.push(Buffer.from(value));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function mapPhoto(photo) {
  if (!photo || !Number.isSafeInteger(photo.id) || photo.id < 1 ||
      !isProviderUrl(photo.url, PHOTO_HOST) || !isProviderUrl(photo.src?.medium, IMAGE_HOST) ||
      !isProviderUrl(photo.photographer_url, PHOTO_HOST) ||
      typeof photo.photographer !== "string" || photo.photographer.length > 200) return null;
  const creator = photo.photographer.trim();
  if (!creator) return null;
  return {
    id: String(photo.id),
    imageUrl: photo.src.medium,
    sourceUrl: photo.url,
    creator,
    attributionText: `Photo by ${creator} on Pexels`,
    attributionUrl: photo.photographer_url,
    licenseName: "Pexels License",
    licenseUrl: LICENSE_URL,
    alt: typeof photo.alt === "string" ? photo.alt.slice(0, 300) : ""
  };
}

function createPexelsProvider({ apiKey = "", fetchImpl = globalThis.fetch } = {}) {
  return {
    async search(query) {
      return this.request("/v1/search", { query, per_page: "12", page: "1" });
    },
    async getPhoto(id) {
      if (!/^[1-9]\d{0,14}$/.test(String(id))) throw new Error("invalid_provider_asset_id");
      return this.request(`/v1/photos/${encodeURIComponent(id)}`);
    },
    async request(path, params = {}) {
      if (!apiKey) throw Object.assign(new Error("provider_not_configured"), { code: "PROVIDER_NOT_CONFIGURED" });
      if (typeof fetchImpl !== "function") throw Object.assign(new Error("provider_unavailable"), { code: "PROVIDER_UNAVAILABLE" });
      const url = new URL(path, API_ORIGIN);
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const response = await fetchImpl(url, {
          method: "GET",
          headers: { Authorization: apiKey, Accept: "application/json" },
          redirect: "error",
          signal: controller.signal
        });
        if (!response.ok) throw Object.assign(new Error("provider_request_failed"), { code: "PROVIDER_UNAVAILABLE" });
        const body = await readBoundedJson(response);
        const photos = Array.isArray(body.photos) ? body.photos : [body];
        return photos.map(mapPhoto).filter(Boolean);
      } catch (error) {
        if (error.code === "PROVIDER_NOT_CONFIGURED" || error.code === "PROVIDER_UNAVAILABLE") throw error;
        throw Object.assign(new Error("provider_unavailable"), { code: "PROVIDER_UNAVAILABLE" });
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

module.exports = { createPexelsProvider, isProviderUrl, LICENSE_URL };
