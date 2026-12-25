"use strict";

// Category-based Commons sourcing for the M14 catalogue. Wikimedia's search
// backend (CirrusSearch) is frequently too busy for reliable batch sourcing,
// so this script lists reviewed Commons categories directly, ranks file titles
// for the product, verifies the licence and attribution, and stores WebP copies.
// It never reuses M13 demo assets or files.

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const sharp = require("sharp");
const imageStorage = require("../productImageStorage");
const { safeFetch, verifyCommonsImageInfo } = require("./m14-image-acquisition");

const cataloguePath = path.join(__dirname, "m14-products.json");
const manifestPath = path.join(__dirname, "m14-image-manifest.json");
const outputDir = path.join(__dirname, "m14", "images");
const GENERATOR = "Farmer Store M14 catalogue image acquisition";
const MIN_WIDTH = 300;
const MIN_HEIGHT = 200;
const REQUIRED_COUNT = 120;
const USER_AGENT = "FarmerStoreM14Catalogue/1.0 (licensed catalogue image sourcing; local project)";
const MIN_API_INTERVAL_MS = 2200;
let lastApiAt = 0;

const CATEGORY_MAP = {
  tomato: "Tomatoes", onion: "Onions", potato: "Potatoes", carrot: "Carrots", radish: "Radishes",
  beetroot: "Beets", "sweet-potato": "Sweet potatoes", brinjal: "Solanum melongena (fruit)",
  capsicum: "Bell peppers", "green-chilli": "Green chili peppers", okra: "Okra", cucumber: "Cucumbers",
  "bottle-gourd": "Lagenaria siceraria", "bitter-gourd": "Momordica charantia (fruit)", "ridge-gourd": "Luffa acutangula",
  "sponge-gourd": "Luffa aegyptiaca", "snake-gourd": "Trichosanthes cucumerina (fruit)", pumpkin: "Pumpkins",
  cauliflower: "Cauliflower", cabbage: "Cabbages", spinach: "Spinach", "amaranth-leaves": "Amaranthus tricolor",
  "fenugreek-leaves": "Fenugreek", "mustard-greens": "Mustard greens", "drumstick-pods": "Moringa oleifera (fruit)",
  "green-peas": "Green peas", mango: "Mangoes in India", banana: "Bananas", guava: "Guava", papaya: "Papaya",
  pineapple: "Pineapples", jackfruit: "Jackfruit", sapota: "Manilkara zapota (fruit)",
  "custard-apple": "Annona squamosa (fruit)", orange: "Oranges", "sweet-lime": "Mosambi (fruit)", lemon: "Lemon",
  grapefruit: "Grapefruits", mandarin: "Citrus reticulata (fruit)", apple: "Apples", pomegranate: "Pomegranates", grapes: "Grapes",
  watermelon: "Citrullus lanatus (fruit)", muskmelon: "Cucumis melo (fruit)", strawberry: "Strawberries", coconut: "Coconuts",
  dates: "Dates", fig: "Ficus carica (fruit)", jamun: "Syzygium cumini (fruit)", ber: "Ziziphus mauritiana (fruit)",
  avocado: "Avocado", paddy: "Paddy", "basmati-rice": "Basmati rice", "brown-rice": "Brown rice",
  "parboiled-rice": "Parboiled rice", wheat: "Wheat", barley: "Barley grains", oats: "Oats", maize: "Maize kernels",
  buckwheat: "Buckwheat", sorghum: "Sorghum", "pearl-millet": "Pearl millet", "finger-millet": "Eleusine coracana (seeds)",
  "foxtail-millet": "Foxtail millet", "little-millet": "Panicum sumatrense", "kodo-millet": "Paspalum scrobiculatum",
    "barnyard-millet": "Millets", chickpea: "Cicer arietinum (seeds)", "pigeon-pea": "Cajanus cajan (seeds)",
  "green-gram": "Mung beans", "black-gram": "Vigna mungo", "red-lentil": "Red lentils", "kidney-bean": "Kidney beans", cowpea: "Black-eyed pea",
  "horse-gram": "Macrotyloma uniflorum", "moth-bean": "Vigna aconitifolia", "field-pea": "Peas",
  "broad-bean": "Broad beans", "lima-bean": "Phaseolus lunatus", "cluster-bean": "Cyamopsis tetragonoloba",
  "rice-bean": "Vigna umbellata", "black-pepper": "Peppercorns", cardamom: "Cardamom in India", clove: "Clove",
  cinnamon: "Cinnamon sticks", nutmeg: "Nutmegs", mace: "Mace (spice)", turmeric: "Curcuma longa (rhizomes)", ginger: "Ginger",
  "red-chilli": "Chili peppers", cumin: "Cumin", "coriander-seed": "Coriandrum sativum (fruit)", fennel: "Foeniculum vulgare",
  "fenugreek-seed": "Trigonella foenum-graecum", "bay-leaf": "Laurus nobilis", "curry-leaves": "Murraya koenigii", saffron: "Saffron",
  groundnut: "Peanuts", sesame: "Sesame", sunflower: "Sunflower seeds", mustard: "Mustard seeds", soybean: "Soybeans",
  safflower: "Carthamus tinctorius", niger: "Guizotia abyssinica", perilla: "Perilla frutescens", castor: "Ricinus communis",
  linseed: "Linum usitatissimum", tea: "Tea leaves", coffee: "Coffee beans", rubber: "Natural rubber",
  sugarcane: "Saccharum officinarum", cotton: "Cotton bolls", jute: "Jute", "areca-nut": "Areca nut", "oil-palm": "Elaeis guineensis",
  cocoa: "Cocoa beans", "betel-leaf": "Betel leaves", honey: "Honey", jaggery: "Jaggery",
  "oyster-mushroom": "Pleurotus ostreatus",
};

const KEYWORDS = {
  brinjal: ["brinjal", "eggplant", "aubergine", "solanum melongena"],
  "sweet-potato": ["sweet potato", "sweet potatoes", "shakarkandi"],
  "green-chilli": ["green chili", "green chilli", "green chillies"],
  "bottle-gourd": ["bottle gourd", "lagenaria", "calabash", "lauki"],
  "bitter-gourd": ["bitter gourd", "bitter melon", "momordica"],
  "ridge-gourd": ["ridge gourd", "ridge gourd", "luffa acutangula", "turai"],
  "sponge-gourd": ["sponge gourd", "luffa aegyptiaca", "luffa cylindrica", "luffa"],
  "snake-gourd": ["snake gourd", "trichosanthes", "chichinda"],
  pumpkin: ["pumpkin", "pumpkins", "cucurbita"],
  cauliflower: ["cauliflower", "cauliflowers", "gobi", "brassica oleracea"],
  "amaranth-leaves": ["amaranth", "amaranto", "amaranthus", "chaulai", "lal saag"],
  "fenugreek-leaves": ["fenugreek", "methi", "trigonella"],
  "mustard-greens": ["mustard greens", "mustard", "sarson", "brassica juncea"],
  "drumstick-pods": ["drumstick", "moringa"],
  "green-peas": ["green pea", "green peas", "peas", "matar"],
  "custard-apple": ["custard apple", "sitaphal", "annona squamosa", "sugar apple"],
  "sweet-lime": ["sweet lime", "sweet limes", "mosambi", "citrus limetta"],
  lemon: ["lemon", "lemons", "nimbu", "citrus limon"],
  mandarin: ["mandarin", "mandarins", "tangerine", "tangerines", "santra", "citrus reticulata"],
  pomegranate: ["pomegranate", "pomegranates", "anar", "punica granatum"],
  watermelon: ["watermelon", "watermelons", "tarbooz", "citrullus lanatus"],
  coconut: ["coconut", "coconuts"],
  dates: ["date", "dates", "khajoor"],
  fig: ["fig", "figs", "ficus carica", "anjeer"],
  jamun: ["jamun", "syzygium cumini", "java plum"],
  ber: ["ber", "jujube", "ziziphus"],
  paddy: ["paddy", "paddy grains", "unhusked rice", "rice grains", "rough rice", "rice panicle"],
  wheat: ["wheat", "gehun", "triticum"],
  barley: ["barley", "jau", "hordeum"],
  oats: ["oat", "oats", "avena"],
  buckwheat: ["buckwheat", "kuttu", "fagopyrum"],
  sorghum: ["sorghum", "jowar", "bicolor"],
  "pearl-millet": ["pearl millet", "bajra", "pennisetum"],
  "finger-millet": ["finger millet", "ragi", "eleusine"],
  "foxtail-millet": ["foxtail millet", "kangni", "setaria"],
  "little-millet": ["little millet", "kutki", "panicum sumatrense"],
  "kodo-millet": ["kodo millet", "kodon", "paspalum"],
  "barnyard-millet": ["barnyard millet", "sanwa", "jhangora", "sawa", "echinochloa", "millets"],
  "lima-bean": ["lima bean", "lima beans", "phaseolus lunatus", "butter bean"],
  "pigeon-pea": ["pigeon pea", "pigeon peas", "toor", "arhar", "cajanus"],
  "green-gram": ["mung", "moong", "green gram", "vigna radiata"],
  "black-gram": ["black gram", "urad", "vigna mungo"],
  "red-lentil": ["red lentil", "red lentils", "masoor"],
  cowpea: ["cowpea", "cowpeas", "lobia", "black-eyed pea", "vigna unguiculata"],
  "horse-gram": ["horse gram", "kulthi", "macrotyloma"],
  "moth-bean": ["moth bean", "moth beans", "matki", "vigna aconitifolia"],
  "field-pea": ["field pea", "field peas", "peas", "pisum sativum"],
  "broad-bean": ["broad bean", "broad beans", "fava", "vicia faba"],
  "lima-bean": ["lima bean", "lima beans", "phaseolus lunatus"],
  "cluster-bean": ["cluster bean", "cluster beans", "guar", "cyamopsis"],
  "rice-bean": ["rice bean", "rice beans", "vigna umbellata"],
  "black-pepper": ["black pepper", "peppercorn", "peppercorns", "piper nigrum"],
  cardamom: ["cardamom", "elaichi", "elettaria"],
  clove: ["clove", "cloves", "laung"],
  cinnamon: ["cinnamon", "dalchini", "cinnamomum"],
  nutmeg: ["nutmeg", "nutmegs", "jaiphal", "myristica"],
  mace: ["mace", "javitri", "myristica"],
  turmeric: ["turmeric", "haldi", "curcuma"],
  ginger: ["ginger", "adrak", "zingiber"],
  "red-chilli": ["red chili", "red chilli", "red chillies", "dried chili", "dried chilli", "lal mirch"],
  cumin: ["cumin", "jeera", "cuminum"],
  "coriander-seed": ["coriander", "dhania", "coriandrum"],
  fennel: ["fennel", "fennel seed", "fennel seeds", "saunf", "foeniculum"],
  "fenugreek-seed": ["fenugreek", "methi", "trigonella", "fenugreek seed", "fenugreek seeds"],
  "bay-leaf": ["bay leaf", "bay leaves", "bay laurel", "laurel", "tej patta", "laurus"],
  "curry-leaves": ["curry leaf", "curry leaves", "kadi patta", "murraya"],
  saffron: ["saffron", "kesar", "crocus"],
  groundnut: ["groundnut", "peanut", "peanuts", "moongphali", "arachis"],
  sesame: ["sesame", "til", "sesamum"],
  sunflower: ["sunflower", "sunflowers", "helianthus"],
  mustard: ["mustard", "sarson", "rai", "brassica"],
  soybean: ["soybean", "soybeans", "soy", "glycine max"],
  safflower: ["safflower", "kusum", "carthamus"],
  niger: ["niger", "ramtil", "guizotia"],
  perilla: ["perilla", "shiso"],
  castor: ["castor", "castor bean", "castor seeds", "arandi", "ricinus"],
  linseed: ["linseed", "flax", "flaxseed", "alsi", "linum"],
  tea: ["tea", "chai", "camellia"],
  coffee: ["coffee", "kaapi", "coffea"],
  rubber: ["rubber", "latex", "hevea"],
  sugarcane: ["sugarcane", "sugar cane", "ganna", "saccharum"],
  cotton: ["cotton", "kapas", "gossypium"],
  jute: ["jute", "corchorus"],
  "areca-nut": ["areca", "areca nut", "betel nut", "supari", "areca catechu"],
  "oil-palm": ["oil palm", "oil palm fruit", "palm fruit", "elaeis"],
  cocoa: ["cocoa", "cacao", "theobroma"],
  "betel-leaf": ["betel", "paan", "piper betle"],
  honey: ["honey"],
  jaggery: ["jaggery", "gur", "gud", "jaggery blocks"],
  "oyster-mushroom": ["oyster mushroom", "oyster mushrooms", "pleurotus"],
};

const EXTRA_DISALLOWED_VISUAL = /\b(?:band|album|film|movie|song|genus|beetle|butterfly|painting|drawing|statue|sculpture|coin|stamp|logo|flag|book|cover|magazine|newspaper|cartoon|illustration|vector|icon|toy|doll|costume|festival|parade|building|church|temple|museum|shop|store|people|person|man|woman|child|portrait|village|town|city|river|island|mountain|company|brand|plant|plants|seedling|sauteed|sautéed|sauté|stir[- ]fried|fried|roasted|grilled|baked|boiled|steamed|mashed|barbecue|barbecued|bbq|butter|salted|wasabi|coated|sandwich|burger|pizza|pasta|noodle|chutney|ketchup|juice|beverage|drink|milk|powder|chips|crisps|paratha|bhaji|muesli|porridge|cake|bread|dessert|pudding|sorbet|smoothie|pickled|pickle|jam|jelly|sea cucumber|sugar beet|greenhouse|nursery|sprout|sprouts|flowering|flower|flowers|blossom|inflorescence|branch|branches|vine|vines|field|fields|farm|farms|farmer|garden|orchard|plantation|harvesting|harvester|tractor|market|marketplace|vendor|stall|tree|trees|wallpaper|monument|crab|crabs|shell|shells|diagram|chart|map|mapcalls|poster|relief|carving|mask|dance|dancer|worship|goddess|god|shrine|ritual|ceremony|offering|procession|making|production|feld|chicken|beef|pork|fish|meat|egg|eggs|cheese|cream|yogurt|yoghurt|curd|lassi|halwa|kheer)\b/i;

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function differenceHash(buffer) {
  const { data } = await sharp(buffer).resize(9, 8, { fit: "fill" }).greyscale().raw().toBuffer({ resolveWithObject: true });
  let value = 0n;
  for (let y = 0; y < 8; y += 1) for (let x = 0; x < 8; x += 1) {
    value = (value << 1n) | (data[y * 9 + x] > data[y * 9 + x + 1] ? 1n : 0n);
  }
  return value.toString(16).padStart(16, "0");
}

function hashDistance(left, right) {
  let value = BigInt(`0x${left}`) ^ BigInt(`0x${right}`);
  let count = 0;
  while (value) {
    count += Number(value & 1n);
    value >>= 1n;
  }
  return count;
}

async function apiQuery(params) {
  const url = new URL("https://commons.wikimedia.org/w/api.php");
  url.search = new URLSearchParams({ action: "query", format: "json", formatversion: "2", ...params });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const wait = lastApiAt + MIN_API_INTERVAL_MS - Date.now();
    if (wait > 0) await delay(wait);
    lastApiAt = Date.now();
    try {
      const response = await fetch(url.href, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(30000),
      });
      if (response.status === 429) {
        console.log(`[api] 429; waiting before retry ${attempt + 1}`);
        await delay(12000 * (attempt + 1));
        continue;
      }
      if (!response.ok) {
        await delay(5000 * (attempt + 1));
        continue;
      }
      const body = await response.json();
      if (body.error) {
        console.log(`[api] ${body.error.code}; waiting before retry ${attempt + 1}`);
        await delay(8000 * (attempt + 1));
        continue;
      }
      return body;
    } catch (error) {
      console.log(`[api] ${error.message}; retry ${attempt + 1}`);
      await delay(6000 * (attempt + 1));
    }
  }
  throw new Error("Commons API query failed after retries");
}

async function categoryPages(category) {
  // One API call per product: the generator returns category files together
  // with their imageinfo and licence metadata. This keeps request volume low
  // enough for Wikimedia's API rate limits.
  const body = await apiQuery({
    generator: "categorymembers",
    gcmtitle: `Category:${category}`,
    gcmtype: "file",
    gcmlimit: "100",
    prop: "imageinfo",
    iiprop: "url|extmetadata|size|mime|sha1",
    iiurlwidth: "1280",
  });
  return body.query?.pages || [];
}

function keywordsFor(product) {
  const explicit = KEYWORDS[product.slug];
  const base = product.name.toLowerCase().replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  return [...new Set([...(explicit || []), base, product.slug.replace(/-/g, " ")])].filter(Boolean);
}

function scoreTitle(title, keywords, product) {
  const text = title.replace(/^File:/, "").toLowerCase();
  if (EXTRA_DISALLOWED_VISUAL.test(text)) return -999;
  if (!/\.(?:jpe?g|png|webp)$/i.test(text)) return -999;
  // A vegetable or fruit guide needs the edible produce, not its seed stock.
    if ([ "Vegetables", "Fruits" ].includes(product?.category) && /\b(?:seedlings?|sprouts?|dried|dehydrated|to cook|ready to cook)\b/i.test(text)) return -999;
  const seedAllowed = new Set(["Grains & Cereals", "Pulses & Legumes", "Oilseeds", "Spices & Herbs"]);
  if (!seedAllowed.has(product?.category) && /\bseeds?\b/i.test(text)) return -999;
  const leafAllowed = new Set(["amaranth-leaves", "fenugreek-leaves", "mustard-greens", "spinach", "curry-leaves", "bay-leaf", "betel-leaf", "tea"]);
  if (!leafAllowed.has(product?.slug) && /\b(?:leaf|leaves)\b/i.test(text)) return -999;
  let score = 0;
  for (const keyword of keywords) {
    if (text.includes(keyword)) score += keyword.includes(" ") ? 6 : 3;
  }
  if (score > 0 && /\b(?:seeds?|grains?|kernels?|pods?|fruits?|tubers?|bulbs?|roots?|rhizomes?|leaves|leaf|beans?|lentils?|dal|nuts?|bolls?|fibres?|fiber|lumps?|jaggery|gur|blocks?|threads?|stigmas?|powder|dried|fresh|whole|raw)\b/i.test(text)) score += 2;
  return score;
}

async function downloadCandidate(candidate) {
  try {
    return await safeFetch(candidate.downloadUrl, { timeoutMs: 25000 });
  } catch (error) {
    if (error.status !== 429) throw error;
  }
  const fileName = String(candidate.commons?.title || candidate.title).replace(/^File:/, "");
  const thumbUrl = `https://commons.wikimedia.org/w/thumb.php?f=${encodeURIComponent(fileName)}&w=1280`;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await safeFetch(thumbUrl, { timeoutMs: 25000 });
    } catch (error) {
      if (error.status !== 429 || attempt === 3) throw error;
      await delay(5000 * (attempt + 1));
    }
  }
  throw new Error("Image download failed after retries");
}

async function writeManifest(manifest) {
  const temporary = `${manifestPath}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  try {
    await fs.rename(temporary, manifestPath);
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

async function acquireOne(product, manifest, sets, forcedTitle = null) {
  const category = CATEGORY_MAP[product.slug];
  if (!category && !forcedTitle) return { error: "No category mapping" };
  let pages;
  if (forcedTitle) {
    // Reviewer-selected replacement for a visually rejected image.
    const body = await apiQuery({ titles: forcedTitle, prop: "imageinfo", iiprop: "url|extmetadata|size|mime|sha1", iiurlwidth: "1280" });
    pages = body.query?.pages || [];
    if (!pages.length || pages[0].missing !== undefined) return { error: `Forced title not found: ${forcedTitle}` };
  } else {
    pages = await categoryPages(category);
    if (!pages.length) return { error: `Category ${category} has no files` };
  }
  const keywords = keywordsFor(product);
  const ranked = pages
    .map((page) => ({ ...page, score: forcedTitle ? 100 : scoreTitle(page.title, keywords, product) }))
    .filter((page) => page.score > -999 && !sets.usedAssetIds.has(`wikimedia-commons:${page.pageid}`) && !sets.usedTitles.has(page.title.replace(/^File:/, "")))
    .sort((left, right) => right.score - left.score || left.title.length - right.title.length)
    .slice(0, forcedTitle ? 1 : 16);
  if (!ranked.length) return { error: `No usable candidate title in ${category || forcedTitle}` };
  const errors = [];
  for (const page of ranked) {
    const imageInfo = page?.imageinfo?.[0];
    if (!page || !imageInfo) continue;
    if (EXTRA_DISALLOWED_VISUAL.test(page.title.replace(/^File:/, ""))) continue;
    if (sets.usedAssetIds.has(`wikimedia-commons:${page.pageid}`) || sets.usedTitles.has(String(page.title).replace(/^File:/, ""))) continue;
    const verified = verifyCommonsImageInfo({ ...imageInfo, title: page.title });
    if (!verified) { errors.push(`${page.title}: unverifiable licence or creator`); continue; }
    const title = String(page.title).replace(/^File:/, "");
    if (sets.m13Titles.has(title) || sets.m13AssetIds.has(`wikimedia-commons:${page.pageid}`)) continue;
    try {
      const candidate = {
        provider: "wikimedia-commons",
        providerAssetId: String(page.pageid),
        commons: { pageId: String(page.pageid), title: page.title, imageInfo },
        ...verified,
      };
      const download = await downloadCandidate(candidate);
      const declaredType = download.contentType.split(";")[0].trim().toLowerCase();
      const detectedType = imageStorage.detectImage(download.buffer);
      if (!detectedType || (declaredType.startsWith("image/") && detectedType !== declaredType)) {
        throw new Error("Downloaded image signature/type mismatch");
      }
      const normalized = await imageStorage.normaliseImage(download.buffer, detectedType);
      const webp = await sharp(normalized.buffer, { failOn: "error", limitInputPixels: imageStorage.MAX_INPUT_PIXELS })
        .webp({ quality: 82, effort: 4 }).toBuffer({ resolveWithObject: true });
      if (webp.info.width < MIN_WIDTH || webp.info.height < MIN_HEIGHT) throw new Error("Image dimensions below minimum");
      if (webp.data.length > imageStorage.MAX_IMAGE_BYTES) throw new Error("Normalized image exceeds size limit");
      const imageHash = sha256(webp.data);
      if (sets.hashes.has(imageHash)) throw new Error("Duplicate image bytes found");
      const perceptualHash = await differenceHash(webp.data);
      if (sets.perceptualHashes.some((value) => hashDistance(value, perceptualHash) <= 4)) {
        throw new Error("Near-duplicate image candidate found");
      }
      const canonicalName = `${product.slug}.webp`;
      const alternateName = `${product.slug}-${imageHash.slice(0, 16)}.webp`;
      let localFileName = canonicalName;
      let target = path.join(outputDir, localFileName);
      try {
        await fs.writeFile(target, webp.data, { flag: "wx" });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        localFileName = alternateName;
        target = path.join(outputDir, localFileName);
        try {
          await fs.writeFile(target, webp.data, { flag: "wx" });
        } catch (alternateError) {
          if (alternateError.code !== "EEXIST") throw alternateError;
          const existingBytes = await fs.readFile(target);
          if (sha256(existingBytes) !== imageHash) throw new Error(`Refusing to overwrite an unrelated file for ${product.slug}`);
        }
      }
      return {
        record: {
          productKey: product.slug,
          provider: candidate.provider,
          providerAssetId: candidate.providerAssetId,
          sourceUrl: candidate.sourceUrl,
          originalImageUrl: candidate.originalImageUrl,
          downloadUrl: candidate.downloadUrl,
          title: candidate.title,
          creator: candidate.creator.creator,
          creatorUrl: candidate.creator.creatorUrl,
          license: candidate.license.license,
          licenseVersion: candidate.license.version,
          licenseUrl: candidate.license.url,
          attributionText: candidate.attributionText,
          verifiedSourceLicenseUrl: candidate.license.url,
          originalMetadata: { openverse: null, commons: { pageId: candidate.commons.pageId, title: candidate.commons.title, imageInfo } },
          downloadStatus: "downloaded-and-verified",
          localFileName,
          localStorageKey: null,
          fileSize: webp.data.length,
          width: webp.info.width,
          height: webp.info.height,
          sha256: imageHash,
          perceptualHash,
          importedAt: new Date().toISOString(),
        },
        imageHash,
        perceptualHash,
      };
    } catch (error) {
      errors.push(`${page.title}: ${error.message}`);
      if (error.status === 429 || error.retryable) await delay(5000);
    }
  }
  return { error: `No candidate passed verification (${errors.slice(0, 4).join("; ")})` };
}

async function main() {
  const products = JSON.parse(await fs.readFile(cataloguePath, "utf8"));
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  if (!Array.isArray(manifest.items)) manifest.items = [];
  if (!Array.isArray(manifest.rejectedItems)) manifest.rejectedItems = [];
  await fs.mkdir(outputDir, { recursive: true });
  const m13 = require("./m13-image-manifest.json");
  const m13AssetIds = new Set((m13.items || []).map((item) => `${item.provider}:${item.providerAssetId}`));
  const m13Titles = new Set((m13.items || []).map((item) => String(item.title || "").replace(/^File:/, "")));
  const reviewed = [...manifest.items, ...manifest.rejectedItems];
  const sets = {
    usedAssetIds: new Set(reviewed.map((item) => `${item.provider}:${item.providerAssetId}`)),
    usedTitles: new Set(reviewed.map((item) => String(item.title || "").replace(/^File:/, ""))),
    hashes: new Set(reviewed.map((item) => item.sha256).filter(Boolean)),
    perceptualHashes: reviewed.map((item) => item.perceptualHash).filter(Boolean),
    m13AssetIds,
    m13Titles,
  };
  const byKey = new Map(manifest.items.map((item) => [item.productKey, item]));
  const argv = process.argv.slice(2);
  const titleIndex = argv.indexOf("--title");
  const forcedTitle = titleIndex >= 0 ? argv[titleIndex + 1] : null;
  const only = argv.filter((arg, index) => !arg.startsWith("--") && index !== titleIndex + 1);
  for (const product of products) {
    if (byKey.has(product.slug)) continue;
    if (only.length && !only.includes(product.slug)) continue;
    console.log(`[images] sourcing ${product.slug} from ${forcedTitle || `Category:${CATEGORY_MAP[product.slug] || "(none)"}`}`);
    let result;
    try {
      result = await acquireOne(product, manifest, sets, forcedTitle);
    } catch (error) {
      result = { error: error.message };
    }
    if (!result.record) {
      console.log(`[images] FAILED ${product.slug}: ${result.error}`);
      await delay(2000);
      continue;
    }
    manifest.items.push(result.record);
    byKey.set(product.slug, result.record);
    sets.usedAssetIds.add(`wikimedia-commons:${result.record.providerAssetId}`);
    sets.usedTitles.add(String(result.record.title).replace(/^File:/, ""));
    sets.hashes.add(result.imageHash);
    sets.perceptualHashes.push(result.perceptualHash);
    await writeManifest(manifest);
    console.log(`[images] ${manifest.items.length}/${REQUIRED_COUNT} ${product.name} — ${result.record.title} — ${result.record.license} (${result.record.width}x${result.record.height})`);
    await delay(2200);
  }
  console.log(`[images] finished with ${manifest.items.length}/${REQUIRED_COUNT}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}
