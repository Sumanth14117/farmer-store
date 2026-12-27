'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { getDemoPriceMinor, getDemoPriceMajor, DEMO_PRICE_LABEL } = require('../demo/demoPricing');
const products = require('../catalogue/m14-products.json');

test('demo pricing returns positive minor-unit prices for every M14 product', () => {
  for (const product of products) {
    const price = getDemoPriceMinor({ slug: product.slug, category: product.category, unit: product.unit });
    assert.ok(Number.isInteger(price) && price > 0, `${product.slug} has invalid price ${price}`);
  }
});

test('demo pricing is deterministic', () => {
  for (const product of products) {
    const first = getDemoPriceMinor(product.slug);
    const second = getDemoPriceMinor(product.slug);
    assert.equal(first, second, `${product.slug} price changed between calls`);
  }
});

test('demo pricing varies by product', () => {
  const prices = new Set(products.map((product) => getDemoPriceMinor(product.slug)));
  assert.ok(prices.size > 10, `expected varied prices, got ${prices.size}`);
});

test('high-value gram-priced products use gram pricing', () => {
  assert.equal(getDemoPriceMinor('saffron'), 60000);
  assert.ok(getDemoPriceMinor('saffron') > getDemoPriceMinor('tomato'));
});

test('major-unit helper matches minor-unit helper', () => {
  for (const product of products.slice(0, 5)) {
    assert.equal(getDemoPriceMajor(product.slug), getDemoPriceMinor(product.slug) / 100);
  }
});

test('demo prices are labelled as indicative', () => {
  assert.equal(DEMO_PRICE_LABEL, 'Indicative demo price');
});

test('local seed and production import both use the shared pricing module', () => {
  const seed = fs.readFileSync(path.join(__dirname, '..', 'demo', 'seedDemoMarketplace.js'), 'utf8');
  const importer = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'import-demo-marketplace-postgres.cjs'), 'utf8');
  assert.match(seed, /require\("\.\/demoPricing"\)/);
  assert.match(importer, /require\('\.\.\/demo\/demoPricing'\)/);
});
