// Pure helpers for M5.2 discovery and comparison. The server remains authoritative for
// validation, locality matching, grouping and prices; these helpers mirror validation for
// fast feedback and provide deterministic labels for the UI.

function hasControlCharacters(value) {
  for (const character of value) {
    const code = character.codePointAt(0);
    if ((code >= 0x00 && code <= 0x1f) || code === 0x7f || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return true;
  }
  return false;
}

export function validateDiscoveryInput({ location = "", sort = "proximity", latitude = null, longitude = null } = {}) {
  const raw = String(location ?? "");
  if (raw !== raw.trim()) return "Remove extra spaces from the location";
  const place = raw.trim().normalize("NFKC").replace(/\s+/g, " ");
  if (hasControlCharacters(place)) return "Location contains unsupported control characters";
  if (place.length > 100) return "Location must be 100 characters or fewer";
  if (!place) return "Enter a city, locality or six-digit PIN code";
  if (place.length === 1) return "Enter at least two characters for the location";
  const isPin = /^\d{6}$/.test(place);
  const hasLetter = /\p{L}/u.test(place);
  if (!isPin && !hasLetter) return "Enter a six-digit PIN code or a place name";

  // The redesigned public API no longer accepts caller-controlled coordinates or distance
  // thresholds. Keep this guard in the client model so an old caller fails fast.
  if ((latitude !== null && latitude !== undefined && latitude !== "") || (longitude !== null && longitude !== undefined && longitude !== "")) {
    return "Coordinate search is not available. Search by city, locality or six-digit PIN code.";
  }
  if (!["proximity", "name", "newest"].includes(sort)) return "Invalid sort option";
  return "";
}

// The API returns only an administrative-area match, never a numeric distance or coordinate.
export function proximityLabel(farmer) {
  if (farmer?.proximity?.label) return farmer.proximity.label;
  switch (farmer?.proximity?.match) {
    case "pincode": return "Same PIN code";
    case "city": return "Same city or village";
    case "district": return "Same district";
    case "state": return "Same state";
    default: return "Location match unavailable";
  }
}

export function proximityExplanation(farmer) {
  const match = farmer?.proximity?.match;
  if (match === "pincode") return "Matched by the public PIN code on this farm's approved application. This is an administrative-area match, not a distance.";
  if (match === "city") return "Matched by the public city or village on this farm's approved application. This is an administrative-area match, not a distance.";
  if (match === "district") return "Matched by the public district on this farm's approved application. This is an administrative-area match, not a distance.";
  if (match === "state") return "Matched by the public state on this farm's approved application. This is an administrative-area match, not a distance.";
  return "The public location for this farm is unavailable.";
}

export function locationSummary(farmer) {
  const parts = [farmer?.city, farmer?.district, farmer?.state].filter(Boolean);
  return parts.length ? parts.join(", ") : "Location not published";
}

export function marketplaceState({ loading, error, count }) {
  if (loading) return "loading";
  if (error) return "error";
  return Number(count) > 0 ? "ready" : "empty";
}

export function lowestPriceOffer(offers) {
  if (!Array.isArray(offers) || offers.length === 0) return null;
  return offers.reduce((cheapest, offer) => (Number(offer.price) < Number(cheapest.price) ? offer : cheapest), offers[0]);
}

export function priceLabel(price, unit) {
  return Number.isFinite(Number(price)) ? `₹${Number(price).toFixed(2)} / ${unit}` : "Price unavailable";
}
