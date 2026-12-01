function normalizeProductSearchText(value) {
  return String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en");
}

module.exports = { normalizeProductSearchText };
