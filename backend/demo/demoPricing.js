'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CATALOGUE_PATH = path.resolve(__dirname, '..', 'catalogue', 'm14-products.json');

let catalogueBySlug = null;
function loadCatalogue() {
  if (catalogueBySlug) return catalogueBySlug;
  catalogueBySlug = new Map();
  try {
    const products = JSON.parse(fs.readFileSync(CATALOGUE_PATH, 'utf8'));
    for (const product of products) {
      catalogueBySlug.set(String(product.slug), product);
    }
  } catch (error) {
    // Pricing still works from explicit input if the catalogue file is unavailable.
  }
  return catalogueBySlug;
}

const CATEGORY_BASE_MINOR = Object.freeze({
  'Vegetables': { kg: 3500, piece: 2500, bunch: 2000, gram: 300, default: 3000 },
  'Fruits': { kg: 6000, piece: 4000, dozen: 6000, default: 5000 },
  'Grains & Cereals': { kg: 4500, default: 4500 },
  'Pulses & Legumes': { kg: 9000, default: 9000 },
  'Spices & Herbs': { kg: 15000, bunch: 1500, gram: 60000, default: 12000 },
  'Oilseeds': { kg: 9000, default: 9000 },
  'Plantation & Commercial Crops': { kg: 25000, bunch: 1500, default: 20000 },
  'Other Farm Products': { kg: 15000, default: 12000 },
  default: { default: 4000 },
});

const SLUG_PRICE_OVERRIDES_MINOR = Object.freeze({
  saffron: 60000,
  cardamom: 180000,
  clove: 80000,
  nutmeg: 120000,
  mace: 150000,
  'black-pepper': 60000,
  turmeric: 12000,
  ginger: 8000,
  cumin: 30000,
  'coriander-seed': 12000,
  fennel: 20000,
  'fenugreek-seed': 10000,
  honey: 45000,
  jaggery: 6000,
  'oyster-mushroom': 20000,
  tea: 25000,
  coffee: 35000,
  rubber: 18000,
  sugarcane: 3000,
  cotton: 5500,
  jute: 4500,
  'areca-nut': 20000,
  'oil-palm': 12000,
  cocoa: 40000,
  'betel-leaf': 1500,
  coconut: 3500,
  pineapple: 4000,
  cauliflower: 3000,
  cabbage: 3000,
  'bottle-gourd': 2500,
  banana: 6000,
});

function normalizeSlug(value) {
  return String(value || '').trim().toLowerCase();
}

function slugFromInput(input) {
  if (!input) return '';
  if (typeof input === 'string') return normalizeSlug(input);
  if (input.slug) return normalizeSlug(input.slug);
  if (input.catalogueSeedKey) return normalizeSlug(String(input.catalogueSeedKey).replace(/^m14:/, ''));
  if (input.catalogue_seed_key) return normalizeSlug(String(input.catalogue_seed_key).replace(/^m14:/, ''));
  return '';
}

function stableFactor(slug) {
  let hash = 0;
  for (let i = 0; i < slug.length; i += 1) {
    hash = (hash * 31 + slug.charCodeAt(i)) >>> 0;
  }
  return 0.9 + (hash % 21) / 100;
}

function getDemoPriceMinor(input) {
  const normalizedInput = typeof input === 'string' ? { slug: input } : (input || {});
  const slug = slugFromInput(normalizedInput);
  const catalogue = loadCatalogue();
  const catalogueProduct = slug ? catalogue.get(slug) : null;
  const category = normalizedInput.category || normalizedInput.categoryName || catalogueProduct?.category || 'default';
  const unit = normalizedInput.unit || catalogueProduct?.unit || 'kg';

  if (slug && Object.prototype.hasOwnProperty.call(SLUG_PRICE_OVERRIDES_MINOR, slug)) {
    return SLUG_PRICE_OVERRIDES_MINOR[slug];
  }

  const categoryTable = CATEGORY_BASE_MINOR[category] || CATEGORY_BASE_MINOR.default;
  const base = categoryTable[unit] || categoryTable.default || CATEGORY_BASE_MINOR.default.default;
  const price = Math.round(base * stableFactor(slug || unit));
  return price > 0 ? price : base;
}

function getDemoPriceMajor(input) {
  return getDemoPriceMinor(input) / 100;
}

module.exports = {
  DEMO_PRICE_LABEL: 'Indicative demo price',
  getDemoPriceMinor,
  getDemoPriceMajor,
};
