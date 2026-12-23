"use strict";

const express = require("express");
const { all, get } = require("./sqlite");
const { publicProductPredicate } = require("./productVisibility");
const { getDefaultCatalogueRepository } = require("./catalogueRepository");

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;

function parseListQuery(query) {
  const known = new Set(["q", "category", "limit", "offset"]);
  if (Object.keys(query || {}).some((key) => !known.has(key))) return { error: "Unsupported catalogue parameter" };
  const rawQ = query.q === undefined ? "" : query.q;
  const rawCategory = query.category === undefined ? "" : query.category;
  if (typeof rawQ !== "string" || typeof rawCategory !== "string") return { error: "Invalid catalogue filter" };
  if (CONTROL_CHARACTERS.test(rawQ) || CONTROL_CHARACTERS.test(rawCategory)) return { error: "Invalid catalogue filter" };
  if (rawQ.length > 100) return { error: "Search must be 100 characters or fewer" };
  if (rawCategory.length > 80) return { error: "Category filter is too long" };
  const limit = query.limit === undefined ? 24 : Number(query.limit);
  const offset = query.offset === undefined ? 0 : Number(query.offset);
  if (!Number.isInteger(limit) || limit < 1 || limit > 60) return { error: "limit must be an integer between 1 and 60" };
  if (!Number.isInteger(offset) || offset < 0 || offset > 10000) return { error: "offset must be a non-negative integer" };
  return { value: { q: rawQ, category: rawCategory.trim(), limit, offset } };
}

async function eligibleOffersForCatalogue(db, slug) {
  const anchor = await get(db, "SELECT id FROM products WHERE catalogue_seed_key=? AND owner_user_id IS NULL", [`m14:${slug}`]);
  if (!anchor) return [];
  const predicate = publicProductPredicate(db);
  const rows = await all(db, `SELECT p.id,p.name,p.price_minor,p.price,p.unit,p.quantity,p.available,
    COALESCE(NULLIF(a.farm_name,''),u.name) AS farmer_name,
    a.public_id AS farmer_public_id,a.city_village AS farmer_city,a.district AS farmer_district,a.state AS farmer_state
    FROM products p
    JOIN users u ON u.id=p.owner_user_id
    JOIN farmer_applications a ON a.user_id=u.id
    LEFT JOIN product_categories c ON c.id=p.category_id
    WHERE p.catalogue_product_id=? AND p.owner_user_id IS NOT NULL
      AND COALESCE(p.is_demo,FALSE)=FALSE AND COALESCE(u.is_demo,FALSE)=FALSE
      AND ${predicate}
    ORDER BY p.price_minor ASC,p.id ASC LIMIT 25`, [anchor.id]);
  return rows.map((row) => ({
    offer_id: row.id,
    product_id: row.id,
    name: row.name,
    price: Number(row.price_minor ?? Math.round(Number(row.price) * 100)) / 100,
    unit: row.unit || "kg",
    quantity: Number(row.quantity || 0),
    available: Boolean(row.available) && Number(row.quantity || 0) > 0,
    farmer_name: row.farmer_name || "Farmer",
    farmer_public_id: row.farmer_public_id || null,
    farmer_location: [row.farmer_city, row.farmer_district, row.farmer_state].filter(Boolean).join(", "),
  }));
}

async function eligibleOfferCounts(db) {
  const predicate = publicProductPredicate(db);
  const rows = await all(db, `SELECT anchor.catalogue_seed_key, COUNT(p.id) AS offer_count
    FROM products p
    JOIN products anchor ON anchor.id=p.catalogue_product_id
    JOIN users u ON u.id=p.owner_user_id
    JOIN farmer_applications a ON a.user_id=u.id
    LEFT JOIN product_categories c ON c.id=p.category_id
    WHERE anchor.catalogue_seed_key LIKE 'm14:%'
      AND ${predicate}
    GROUP BY anchor.catalogue_seed_key`);
  const counts = new Map();
  for (const row of rows) {
    const slug = String(row.catalogue_seed_key || "").replace(/^m14:/, "");
    if (slug) counts.set(slug, Number(row.offer_count || 0));
  }
  return counts;
}

function createCatalogueRouter({ db, catalogue = getDefaultCatalogueRepository() }) {
  const router = express.Router();

  router.get("/", async (req, res) => {
    const parsed = parseListQuery(req.query);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const result = catalogue.list(parsed.value);
    if (result.error) return res.status(400).json({ error: result.error });
    try {
      const counts = await eligibleOfferCounts(db);
      const products = (result.products || []).map((product) => ({
        ...product,
        available_offer_count: counts.get(product.slug) || 0,
      }));
      return res.json({ ...result, products });
    } catch {
      return res.status(500).json({ error: "Unable to load catalogue" });
    }
  });

  router.get("/categories", (req, res) => {
    if (Object.keys(req.query || {}).length) return res.status(400).json({ error: "Unsupported catalogue parameter" });
    return res.json(catalogue.categories());
  });

  router.get("/:slug", async (req, res) => {
    if (Object.keys(req.query || {}).length) return res.status(400).json({ error: "Unsupported catalogue parameter" });
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(req.params.slug || "")) return res.status(404).json({ error: "Catalogue product not found" });
    const product = catalogue.getProduct(req.params.slug);
    if (!product) return res.status(404).json({ error: "Catalogue product not found" });
    try {
      const offers = await eligibleOffersForCatalogue(db, product.slug);
      return res.json({
        catalogue_product: { ...product, offers },
        offer_policy: "Seller, price and stock details appear only for eligible farmer offers linked to this catalogue product. Catalogue information alone is not an offer.",
      });
    } catch {
      return res.status(500).json({ error: "Unable to load catalogue product" });
    }
  });

  return router;
}

function createCatalogueImageRouter({ catalogue = getDefaultCatalogueRepository() } = {}) {
  const router = express.Router();
  router.get("/:key", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const key = req.params.key || "";
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.webp$/.test(key)) return res.status(404).json({ error: "Image not found" });
    try {
      const image = await catalogue.getImage(key);
      if (!image) return res.status(404).json({ error: "Image not found" });
      res.set({
        "Content-Type": image.mimeType,
        "Content-Length": String(image.buffer.length),
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cross-Origin-Resource-Policy": "cross-origin",
      });
      return res.send(image.buffer);
    } catch {
      return res.status(404).json({ error: "Image not found" });
    }
  });
  return router;
}

module.exports = {
  createCatalogueImageRouter,
  createCatalogueRouter,
  eligibleOffersForCatalogue,
  parseListQuery,
};
