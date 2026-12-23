const CATEGORY_ATTRIBUTE_SCHEMAS = {
  fruits: [
    { key: "variety", label: "Variety", type: "text", required: false },
    { key: "origin", label: "Origin", type: "text", required: false },
    { key: "ripeness", label: "Ripeness", type: "select", required: false, options: ["Unripe", "Semi-ripe", "Ripe"] },
    { key: "organic", label: "Organic", type: "boolean", required: false },
    { key: "season", label: "Season", type: "text", required: false }
  ],
  vegetables: [
    { key: "variety", label: "Variety", type: "text", required: false },
    { key: "organic", label: "Organic", type: "boolean", required: false },
    { key: "farming_method", label: "Farming method", type: "select", required: false, options: ["Conventional", "Organic", "Natural"] }
  ],
  "grains-cereals": [
    { key: "variety", label: "Grain variety", type: "text", required: false },
    { key: "grade", label: "Grade", type: "text", required: false },
    { key: "moisture_percentage", label: "Moisture", type: "number", required: false, unit: "%", min: 0, max: 100 },
    { key: "processing_type", label: "Processing type", type: "text", required: false },
    { key: "crop_year", label: "Crop year", type: "number", required: false, min: 1900, max: 2100 }
  ],
  "dairy-products": [
    { key: "product_type", label: "Product type", type: "text", required: false },
    { key: "fat_percentage", label: "Fat percentage", type: "number", required: false, unit: "%", min: 0, max: 100 },
    { key: "production_date", label: "Production date", type: "date", required: false },
    { key: "storage_requirements", label: "Storage requirements", type: "text", required: false }
  ],
  "seeds-seedlings": [
    { key: "seed_variety", label: "Seed variety", type: "text", required: false },
    { key: "germination_percentage", label: "Germination", type: "number", required: false, unit: "%", min: 0, max: 100 },
    { key: "season", label: "Season", type: "text", required: false },
    { key: "certification_information", label: "Certification information", type: "text", required: false }
  ]
};

const CATEGORY_SEEDS = [
  { name: "Fruits", slug: "fruits", order: 10 },
  { name: "Tropical Fruits", slug: "tropical-fruits", parent: "Fruits", order: 10 },
  { name: "Citrus Fruits", slug: "citrus-fruits", parent: "Fruits", order: 20 },
  { name: "Seasonal Fruits", slug: "seasonal-fruits", parent: "Fruits", order: 30 },
  { name: "Vegetables", slug: "vegetables", order: 20 },
  { name: "Root Vegetables", slug: "root-vegetables", parent: "Vegetables", order: 10 },
  { name: "Leafy Vegetables", slug: "leafy-vegetables", parent: "Vegetables", order: 20 },
  { name: "Gourds", slug: "gourds", parent: "Vegetables", order: 30 },
  { name: "Grains & Cereals", slug: "grains-cereals", order: 30 },
  { name: "Rice", slug: "rice", parent: "Grains & Cereals", order: 10 },
  { name: "Millets", slug: "millets", parent: "Grains & Cereals", order: 20 },
  { name: "Wheat", slug: "wheat", parent: "Grains & Cereals", order: 30 },
  { name: "Pulses & Legumes", slug: "pulses-legumes", order: 40 },
  { name: "Spices & Herbs", slug: "spices-herbs", order: 50 },
  { name: "Oilseeds", slug: "oilseeds", order: 52 },
  { name: "Plantation & Commercial Crops", slug: "plantation-commercial-crops", order: 55 },
  { name: "Dairy Products", slug: "dairy-products", order: 60 },
  { name: "Eggs & Poultry", slug: "eggs-poultry", order: 70 },
  { name: "Honey & Natural Products", slug: "honey-natural-products", order: 80 },
  { name: "Nuts & Dry Fruits", slug: "nuts-dry-fruits", order: 90 },
  { name: "Seeds & Seedlings", slug: "seeds-seedlings", order: 100 },
  { name: "Plants & Gardening", slug: "plants-gardening", order: 110 },
  { name: "Other Farm Products", slug: "other-farm-products", order: 120 }
];

function normalizeCategoryName(value) {
  return value.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en");
}

function slugifyCategory(value) {
  const slug = value.normalize("NFKD").toLocaleLowerCase("en")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.slice(0, 80) || "category";
}

function plainText(value, maxLength) {
  return typeof value === "string" && value.length <= maxLength &&
    !/[<>]/.test(value) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
}

function validateAttributeSchema(input) {
  if (!Array.isArray(input) || input.length > 32) return { error: "Attribute schema must be a list of at most 32 fields" };
  const seen = new Set();
  const schema = [];
  for (const field of input) {
    if (!field || typeof field !== "object" || Array.isArray(field)) return { error: "Invalid attribute definition" };
    const allowed = new Set(["key", "label", "description", "type", "required", "unit", "options", "min", "max"]);
    if (Object.keys(field).some((key) => !allowed.has(key))) return { error: "Unsupported attribute definition field" };
    const { key, label, type, required = false } = field;
    if (typeof key !== "string" || !/^[a-z][a-z0-9_]{0,47}$/.test(key) || seen.has(key)) return { error: "Attribute keys must be unique lowercase identifiers" };
    if (!plainText(label, 80) || !label.trim()) return { error: "Attribute labels must be plain text up to 80 characters" };
    if (!["text", "number", "boolean", "date", "select", "multiselect"].includes(type)) return { error: "Unsupported attribute type" };
    if (typeof required !== "boolean") return { error: "Attribute required must be true or false" };
    const normalized = { key, label: label.trim(), type, required };
    if (field.description !== undefined) {
      if (!plainText(field.description, 240)) return { error: "Attribute descriptions must be plain text up to 240 characters" };
      normalized.description = field.description.trim();
    }
    if (field.unit !== undefined) {
      if (!plainText(field.unit, 24) || !field.unit.trim()) return { error: "Attribute units must be plain text up to 24 characters" };
      normalized.unit = field.unit.trim();
    }
    if (type === "select" || type === "multiselect") {
      if (!Array.isArray(field.options) || field.options.length < 1 || field.options.length > 50) return { error: "Select attributes require 1 to 50 allowed values" };
      const options = [];
      const optionSet = new Set();
      for (const option of field.options) {
        if (!plainText(option, 80) || !option.trim() || optionSet.has(option.trim())) return { error: "Select values must be unique plain text up to 80 characters" };
        options.push(option.trim());
        optionSet.add(option.trim());
      }
      normalized.options = options;
    } else if (field.options !== undefined) return { error: "Only select attributes may have allowed values" };
    if (type === "number") {
      if (field.min !== undefined && (typeof field.min !== "number" || !Number.isFinite(field.min))) return { error: "Attribute minimum must be a finite number" };
      if (field.max !== undefined && (typeof field.max !== "number" || !Number.isFinite(field.max))) return { error: "Attribute maximum must be a finite number" };
      if (field.min !== undefined) normalized.min = field.min;
      if (field.max !== undefined) normalized.max = field.max;
      if (field.min !== undefined && field.max !== undefined && field.min > field.max) return { error: "Attribute minimum cannot exceed maximum" };
    } else if (field.min !== undefined || field.max !== undefined) return { error: "Only number attributes may have a range" };
    seen.add(key);
    schema.push(normalized);
  }
  return { value: schema };
}

function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(value);
    return parsed;
  } catch {
    return fallback;
  }
}

function validateAttributeValues(input, schema, { requireAll = true } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "Product attributes must be an object" };
  if (Object.keys(input).some((key) => !schema.some((field) => field.key === key))) return { error: "Product contains an attribute not defined for its category" };
  const result = {};
  for (const field of schema) {
    const value = input[field.key];
    if (value === undefined || value === null || value === "") {
      if (field.required && requireAll) return { error: `${field.label} is required` };
      continue;
    }
    if (field.type === "text") {
      if (typeof value !== "string" || value.trim().length < 1 || value.trim().length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return { error: `${field.label} must be plain text up to 500 characters` };
      result[field.key] = value.trim();
    } else if (field.type === "number") {
      if (typeof value !== "number" || !Number.isFinite(value) || (field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max)) return { error: `${field.label} must be a valid number within its allowed range` };
      result[field.key] = value;
    } else if (field.type === "boolean") {
      if (typeof value !== "boolean") return { error: `${field.label} must be true or false` };
      result[field.key] = value;
    } else if (field.type === "date") {
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`)) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) return { error: `${field.label} must use YYYY-MM-DD` };
      result[field.key] = value;
    } else if (field.type === "select") {
      if (typeof value !== "string" || !field.options.includes(value)) return { error: `Choose an allowed value for ${field.label}` };
      result[field.key] = value;
    } else {
      if (!Array.isArray(value) || value.length > field.options.length || value.some((entry) => typeof entry !== "string" || !field.options.includes(entry)) || new Set(value).size !== value.length) return { error: `Choose valid, unique values for ${field.label}` };
      result[field.key] = value;
    }
  }
  return { value: result };
}

module.exports = {
  CATEGORY_ATTRIBUTE_SCHEMAS,
  CATEGORY_SEEDS,
  normalizeCategoryName,
  slugifyCategory,
  validateAttributeSchema,
  validateAttributeValues,
  parseJson
};
