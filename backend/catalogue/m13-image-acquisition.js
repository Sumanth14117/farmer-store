"use strict";

const dns = require("node:dns").promises;
const net = require("node:net");
const { setTimeout: delay } = require("node:timers/promises");

const USER_AGENT = "FarmerStoreM13Catalogue/1.0 (licensed catalogue import; contact: project-maintainer)";
const ALLOWED_HOSTS = new Set([
  "api.openverse.org",
  "commons.wikimedia.org",
  "upload.wikimedia.org",
  "thumb.wikimedia.org",
]);
const MAX_REDIRECTS = 4;
const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024;
const GENERIC_IMAGE_TERMS = new Set([
  "and", "the", "whole", "fresh", "farm", "farms", "farmer", "farmers", "photo", "photograph",
  "photographs", "picture", "pictures", "image", "images", "fruit", "fruits", "vegetable", "vegetables",
  "grain", "grains", "seed", "seeds", "spice", "spices", "dairy", "food", "product", "products",
  "nuts", "kernel", "kernels", "dried", "dry", "glass", "bowl", "basket", "piece", "pieces",
  "green", "red", "white", "black", "brown", "yellow", "freshly", "edible",
]);
const TOKEN_ALIASES = new Map([
  ["chilli", ["chili"]], ["chili", ["chilli"]], ["brinjal", ["eggplant", "aubergine"]],
  ["eggplant", ["brinjal", "aubergine"]], ["aubergine", ["brinjal", "eggplant"]],
  ["coriander", ["cilantro"]], ["cilantro", ["coriander"]], ["curd", ["yogurt", "yoghurt"]],
  ["yogurt", ["curd", "yoghurt"]], ["yoghurt", ["curd", "yogurt"]], ["maize", ["corn"]],
  ["corn", ["maize"]], ["groundnuts", ["peanuts"]], ["peanuts", ["groundnuts"]],
  ["toor", ["arhar", "pigeon pea"]], ["arhar", ["toor", "pigeon pea"]], ["moong", ["mung", "green gram"]],
  ["mung", ["moong", "green gram"]], ["urad", ["black gram"]], ["chana", ["chickpea", "gram"]],
  ["masoor", ["red lentil"]], ["rajma", ["kidney bean"]], ["kidney", ["rajma"]],
  ["bajra", ["pearl millet"]], ["jowar", ["sorghum"]], ["ragi", ["finger millet"]],
  ["cumin", ["jeera"]], ["turmeric", ["haldi"]], ["cardamom", ["elaichi"]],
  ["mosambi", ["sweet lime"]], ["lime", ["mosambi"]], ["kesar", ["kesar mango"]],
]);
const VISUAL_MODIFIERS = new Set(["whole", "dry", "country", "farm", "fresh", "ripe", "finger", "lady", "seeds", "dal"]);
const LICENSES = new Map([
  ["cc by 2.0", { license: "by", version: "2.0" }],
  ["cc by 2.5", { license: "by", version: "2.5" }],
  ["cc by 3.0", { license: "by", version: "3.0" }],
  ["cc by 4.0", { license: "by", version: "4.0" }],
  ["cc by-sa 2.0", { license: "by-sa", version: "2.0" }],
  ["cc by-sa 2.5", { license: "by-sa", version: "2.5" }],
  ["cc by-sa 3.0", { license: "by-sa", version: "3.0" }],
  ["cc by-sa 4.0", { license: "by-sa", version: "4.0" }],
  ["cc0 1.0", { license: "cc0", version: "1.0" }],
  ["cc0", { license: "cc0", version: "1.0" }],
  ["public domain mark 1.0", { license: "pdm", version: "1.0" }],
]);
const DISALLOWED_VISUAL_TERMS = /\b(?:ai[- ]generated|illustration|cartoon|vector|icon|logo|diagram|chart|map|poster|watermark|insect|worm|pest|disease|flower|blossom|seedling|bird|animal|market|marketplace|stall|vendor|advertisement|packaging|package|packet|sack|bag|label|billboard|sign|text|brand|field|plantation|forest|orchard|tree|garden|cooked|cooking|recipe|curry\s+(?:dish|sauce|recipe)|salad|soup|dish|meal|omelette|omelet|sauce|ketchup|plate|restaurant|snack|mixed|assorted|breakfast|lunch|dinner|jambalaya|stew|porridge|casserole|gravy|pudding|cookie|cake|pizza|muffin|pastry|kulfi|dessert|sweetmeat|sorbet|ice\s+cream|smoothie|juice|beverage|drink|jam|jelly|pickle|preserve|collage|montage|composite|spice\s+mix|mixed\s+spices|assorted\s+spices)\b/i;

function stripHtml(value) {
  return String(value || "").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"").replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
}

function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const [a, b] = address.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19));
  }
  if (family === 6) {
    const value = address.toLowerCase().split("%")[0];
    return value === "::" || value === "::1" || value.startsWith("fc") || value.startsWith("fd")
      || /^fe[89ab]/.test(value)
      || value.startsWith("::ffff:")
      || value.startsWith("2001:db8:");
  }
  return true;
}

async function validateSourceUrl(value, lookup = dns.lookup) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Image source URL is invalid"); }
  const hostname = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || !ALLOWED_HOSTS.has(hostname)
    || url.port && url.port !== "443") throw new Error("Image source host is not allow-listed");
  if (net.isIP(hostname)) throw new Error("IP-literal image source URLs are not permitted");
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new Error("Image source resolved to a non-public address");
  }
  return url;
}

async function readBoundedBody(body, maximumBytes) {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumBytes) {
        await reader.cancel();
        throw Object.assign(new Error("Downloaded image exceeds the size limit"), { code: "IMAGE_TOO_LARGE" });
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, bytes);
}

async function safeFetch(value, {
  fetchImpl = globalThis.fetch,
  lookup = dns.lookup,
  timeoutMs = 15000,
  maximumBytes = MAX_DOWNLOAD_BYTES,
} = {}) {
  let current = value;
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    const url = await validateSourceUrl(current, lookup);
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": USER_AGENT, Accept: "application/json,image/*;q=0.9,*/*;q=0.1" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (redirect === MAX_REDIRECTS) throw new Error("Image source redirected too many times");
      const location = response.headers.get("location");
      if (!location) throw new Error("Image source redirect omitted its destination");
      current = new URL(location, url).href;
      continue;
    }
    if (!response.ok) {
      const error = new Error(`Image source returned HTTP ${response.status}`);
      error.status = response.status;
      if (response.status === 429 || response.status >= 500) error.retryable = true;
      const retryAfter = response.headers.get("retry-after");
      if (retryAfter) {
        const seconds = Number(retryAfter);
        const dateDelay = Date.parse(retryAfter) - Date.now();
        const delayMs = Number.isFinite(seconds) ? seconds * 1000 : dateDelay;
        if (Number.isFinite(delayMs) && delayMs > 0) error.retryAfterMs = Math.min(delayMs, 60000);
      }
      throw error;
    }
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
      await response.body?.cancel();
      throw Object.assign(new Error("Downloaded image exceeds the size limit"), { code: "IMAGE_TOO_LARGE" });
    }
    return {
      url: url.href,
      contentType: response.headers.get("content-type") || "",
      buffer: await readBoundedBody(response.body, maximumBytes),
    };
  }
  throw new Error("Image source redirect handling failed");
}

async function fetchJson(url, options = {}) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const response = await safeFetch(url, { ...options, maximumBytes: 2 * 1024 * 1024 });
      return JSON.parse(response.buffer.toString("utf8"));
    } catch (error) {
      if (!error.retryable || attempt === 4) throw error;
      await delay(error.retryAfterMs || Math.min(30000, 1000 * (2 ** attempt)));
    }
  }
  throw new Error("Image metadata provider did not respond");
}

function canonicalLicenseUrl(value) {
  // Commons commonly records the authoritative licence URL with http and a
  // language deed suffix (for example http://creativecommons.org/publicdomain/
  // zero/1.0/deed.en). Normalize protocol, deed suffix and trailing slash so
  // the same Creative Commons licence is not rejected for presentation only.
  const text = stripHtml(value).trim();
  if (!text) return "";
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    const host = parsed.hostname.toLowerCase();
    if (host !== "creativecommons.org" && host !== "www.creativecommons.org") return "";
    const pathname = parsed.pathname.replace(/\/deed(?:\.\w+)?$/i, "").replace(/\/+$/, "");
    return `https://creativecommons.org${pathname}/`;
  } catch {
    return "";
  }
}

function normalizeVerifiedLicense(extmetadata) {
  const shortName = stripHtml(extmetadata?.LicenseShortName?.value).toLowerCase();
  const mapped = LICENSES.get(shortName);
  if (!mapped) return null;
  const url = stripHtml(extmetadata?.LicenseUrl?.value);
  const expected = mapped.license === "by"
    ? `https://creativecommons.org/licenses/by/${mapped.version}`
    : mapped.license === "by-sa"
      ? `https://creativecommons.org/licenses/by-sa/${mapped.version}`
      : mapped.license === "cc0"
        ? "https://creativecommons.org/publicdomain/zero/1.0"
        : "https://creativecommons.org/publicdomain/mark/1.0";
  if (canonicalLicenseUrl(url) !== canonicalLicenseUrl(expected)) return null;
  return { ...mapped, url: `${expected}/`, shortName: stripHtml(extmetadata.LicenseShortName.value) };
}

function creatorFromMetadata(extmetadata) {
  const artist = extmetadata?.Artist?.value;
  if (typeof artist !== "string") return null;
  const creator = stripHtml(artist);
  if (!creator || /^(?:unknown|anonymous|n\/a)$/i.test(creator)) return null;
  const href = /\bhref=["']([^"']+)["']/i.exec(artist)?.[1];
  let creatorUrl = null;
  if (href) {
    try {
      const parsed = new URL(href.startsWith("//") ? `https:${href}` : href, "https://commons.wikimedia.org");
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
      creatorUrl = parsed.href;
    } catch { return null; }
  }
  return { creator, creatorUrl };
}

function candidateText(candidate, imageInfo) {
  const ext = imageInfo?.extmetadata || {};
  return [
    candidate?.title,
    candidate?.description,
    stripHtml(ext.ObjectName?.value),
    stripHtml(ext.ImageDescription?.value),
    stripHtml(ext.Categories?.value),
  ].filter(Boolean).join(" ").toLowerCase();
}

function candidateMatchesProduct(candidate, imageInfo, product) {
  const text = candidateText(candidate, imageInfo);
  if (!text || DISALLOWED_VISUAL_TERMS.test(text)) return false;
  const identityTokens = product.productKey.toLowerCase().split(/[^a-z0-9]+/)
    .filter((token) => token.length > 2 && !VISUAL_MODIFIERS.has(token));
  if (!identityTokens.length) return false;
  return identityTokens.every((token) => {
    const variants = [token, ...(TOKEN_ALIASES.get(token) || [])];
    if (token.endsWith("ies")) variants.push(`${token.slice(0, -3)}y`);
    else if (token.endsWith("s")) variants.push(token.slice(0, -1));
    return variants.some((candidateToken) => text.includes(candidateToken));
  });
}

function verifyCommonsImageInfo(imageInfo) {
  if (!imageInfo || !/^image\/(?:jpeg|png|webp)$/i.test(imageInfo.mime || "")) return null;
  const ext = imageInfo.extmetadata || {};
  const license = normalizeVerifiedLicense(ext);
  const creator = creatorFromMetadata(ext);
  const title = stripHtml(ext.ObjectName?.value) || String(imageInfo.title || "").replace(/^File:/, "");
  const sourceUrl = imageInfo.descriptionurl;
  const originalImageUrl = imageInfo.url;
  const downloadUrl = imageInfo.thumburl || imageInfo.url;
  if (!license || !creator || !title
    || !isHttps(sourceUrl) || !isHttps(originalImageUrl) || !isHttps(downloadUrl)) return null;
  const attributionText = `${creator.creator} — ${title} (${license.shortName})`;
  return { license, creator, title, sourceUrl, originalImageUrl, downloadUrl, attributionText, extmetadata: ext };
}

function isHttps(value) {
  try { return new URL(value).protocol === "https:"; } catch { return false; }
}

async function commonsMetadata({ pageId, title, fetchOptions = {} }) {
  const url = new URL("https://commons.wikimedia.org/w/api.php");
  url.search = new URLSearchParams({
    action: "query",
    format: "json",
    formatversion: "2",
    ...(pageId ? { pageids: String(pageId) } : { titles: title }),
    prop: "imageinfo",
    iiprop: "url|extmetadata|size|mime|sha1",
    iiurlwidth: "1280",
  });
  const body = await fetchJson(url.href, fetchOptions);
  return body.query?.pages?.[0] || null;
}

function pageIdFromLandingUrl(value) {
  try {
    const url = new URL(value);
    return url.searchParams.get("curid") || /\/Special:Redirect\/page\/(\d+)/i.exec(url.pathname)?.[1] || null;
  } catch {
    return null;
  }
}

async function openverseCandidates(searchTerms, fetchOptions) {
  const url = new URL("https://api.openverse.org/v1/images/");
  url.search = new URLSearchParams({
    q: searchTerms,
    source: "wikimedia",
    license: "cc0,pdm,by,by-sa",
    page_size: "30",
  });
  const result = await fetchJson(url.href, fetchOptions);
  return Array.isArray(result.results) ? result.results : [];
}

async function commonsCandidates(searchTerms, fetchOptions) {
  const url = new URL("https://commons.wikimedia.org/w/api.php");
  url.search = new URLSearchParams({
    action: "query",
    format: "json",
    formatversion: "2",
    generator: "search",
    gsrsearch: `filetype:bitmap ${searchTerms}`,
    gsrnamespace: "6",
    gsrlimit: "30",
    prop: "imageinfo",
    iiprop: "url|extmetadata|size|mime|sha1",
    iiurlwidth: "1280",
  });
  const result = await fetchJson(url.href, fetchOptions);
  return (result.query?.pages || []).map((page) => ({ id: String(page.pageid), title: page.title, pageId: page.pageid, page }));
}

async function findLicensedCandidate(product, { usedAssetIds = new Set(), fetchOptions = {} } = {}) {
  let candidates = [];
  let openverseError = null;
  try { candidates = await openverseCandidates(product.imageSearchTerms, fetchOptions); }
  catch (error) { openverseError = error; }
  for (const candidate of candidates) {
    if (candidate.source !== "wikimedia" || usedAssetIds.has(`openverse:${candidate.id}`)) continue;
    if (!candidateMatchesProduct(candidate, null, product)) continue;
    const pageId = pageIdFromLandingUrl(candidate.foreign_landing_url);
    if (!pageId) continue;
    const page = await commonsMetadata({ pageId, fetchOptions });
    const imageInfo = page?.imageinfo?.[0];
    const verified = verifyCommonsImageInfo({ ...imageInfo, title: page?.title });
    if (!verified || !candidateMatchesProduct(candidate, imageInfo, product)) continue;
    if (usedAssetIds.has(`openverse:${candidate.id}`)) continue;
    return {
      provider: "openverse",
      providerAssetId: String(candidate.id),
      openverse: candidate,
      commons: { pageId: String(page.pageid), title: page.title, imageInfo },
      ...verified,
    };
  }
  let fallbackCandidates;
  try { fallbackCandidates = await commonsCandidates(product.imageSearchTerms, fetchOptions); }
  catch (error) {
    if (openverseError) throw new AggregateError([openverseError, error], `Openverse and Wikimedia Commons searches failed for ${product.name}`);
    throw error;
  }
  for (const candidate of fallbackCandidates) {
    if (usedAssetIds.has(`wikimedia-commons:${candidate.pageId}`)) continue;
    const imageInfo = candidate.page?.imageinfo?.[0];
    const verified = verifyCommonsImageInfo({ ...imageInfo, title: candidate.page?.title });
    if (!verified || !candidateMatchesProduct(candidate, imageInfo, product)) continue;
    return {
      provider: "wikimedia-commons",
      providerAssetId: String(candidate.pageId),
      commons: { pageId: String(candidate.pageId), title: candidate.title, imageInfo },
      ...verified,
    };
  }
  if (openverseError) console.warn(`Openverse search unavailable for ${product.productKey}; Wikimedia Commons fallback was exhausted: ${openverseError.message}`);
  throw Object.assign(new Error(`No matching image with a verifiable accepted licence for ${product.name}`), {
    code: "NO_VERIFIED_IMAGE",
    productKey: product.productKey,
  });
}

module.exports = {
  ALLOWED_HOSTS,
  LICENSES,
  MAX_DOWNLOAD_BYTES,
  USER_AGENT,
  candidateMatchesProduct,
  canonicalLicenseUrl,
  commonsCandidates,
  commonsMetadata,
  creatorFromMetadata,
  findLicensedCandidate,
  isPrivateAddress,
  normalizeVerifiedLicense,
  openverseCandidates,
  safeFetch,
  stripHtml,
  validateSourceUrl,
  verifyCommonsImageInfo,
};
