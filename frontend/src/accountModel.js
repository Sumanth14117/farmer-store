// Shared, framework-free account validation and display helpers.

export function maskEmail(email) {
  const value = typeof email === "string" ? email.trim() : "";
  const at = value.lastIndexOf("@");
  if (at < 1 || at === value.length - 1) return "your email address";
  const local = value.slice(0, at);
  const visible = local.length > 2 ? local.slice(0, 2) : local.slice(0, 1);
  return `${visible}***${value.slice(at)}`;
}

export function validateProfile(values) {
  const errors = {};
  const name = String(values.name || "").trim();
  const phone = String(values.phone || "").trim();
  const image = String(values.image || "").trim();
  if (name.length < 2 || name.length > 100) errors.name = "Name must be between 2 and 100 characters.";
  if (phone.length > 30) errors.phone = "Phone must be 30 characters or fewer.";
  else if (phone && !/^[+0-9()\-.\s]{5,30}$/.test(phone)) errors.phone = "Enter a valid phone number using digits, spaces, +, -, ( ) or .";
  if (image) {
    try {
      const url = new URL(image);
      if (url.protocol !== "https:" || !url.hostname || url.username || url.password) throw new Error("invalid");
    } catch {
      errors.image = "Enter a valid HTTPS image URL.";
    }
  }
  return errors;
}

export function validateAddress(values) {
  const errors = {};
  const name = String(values.name || "").trim();
  const phone = String(values.phone || "").trim();
  const street = String(values.street || "").trim();
  const city = String(values.city || "").trim();
  const pincode = String(values.pincode || "").trim();
  if (name.length < 2 || name.length > 100) errors.name = "Recipient name must be between 2 and 100 characters.";
  if (!/^\+?[0-9 ()-]{8,20}$/.test(phone)) errors.phone = "Enter a phone number with 8–20 digits; spaces, +, -, ( and ) are allowed.";
  if (street.length < 3 || street.length > 240) errors.street = "Street and house number must be between 3 and 240 characters.";
  if (city.length < 2 || city.length > 100) errors.city = "City must be between 2 and 100 characters.";
  if (!/^[A-Za-z0-9 -]{4,12}$/.test(pincode)) errors.pincode = "Enter a valid PIN or postal code (4–12 letters, digits, spaces or hyphens).";
  const latitude = String(values.latitude ?? "").trim();
  const longitude = String(values.longitude ?? "").trim();
  if (Boolean(latitude) !== Boolean(longitude)) {
    errors.latitude = "Enter both latitude and longitude, or leave both blank.";
  } else if (latitude && longitude) {
    const lat = Number(latitude);
    const lng = Number(longitude);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) errors.latitude = "Latitude must be a number between -90 and 90.";
    else if (!Number.isFinite(lng) || lng < -180 || lng > 180) errors.longitude = "Longitude must be a number between -180 and 180.";
    else if (lat === 0 && lng === 0) errors.latitude = "0,0 is a valid coordinate pair but usually does not match a delivery address. Enter the real location or leave both blank.";
  }
  return errors;
}
