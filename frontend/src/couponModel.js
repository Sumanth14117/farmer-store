function localDateTime(value) {
  if (!value) return "";
  const date = new Date(`${value.replace(" ", "T")}Z`);
  const pad = (part) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function minorUnits(value, optional = false) {
  const text = String(value);
  if (optional && text === "") return null;
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(text)) throw new Error("Enter a non-negative amount with at most two decimal places.");
  const [whole, fraction = ""] = text.split(".");
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(amount) || (optional && amount === 0)) throw new Error("Enter a valid amount.");
  return amount;
}

function percentageHundredths(value) {
  const text = String(value);
  if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(text)) throw new Error("Enter a percentage with at most two decimal places.");
  const [whole, fraction = ""] = text.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

function timestamp(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error("Enter a valid date and time.");
  return date.toISOString();
}

function draftFromCoupon(coupon) {
  return {
    code: coupon.code,
    discountType: coupon.discountType,
    value: String(coupon.value / 100),
    minimum: String(coupon.minimumSubtotalMinor / 100),
    maximum: coupon.maximumDiscountMinor === null ? "" : String(coupon.maximumDiscountMinor / 100),
    globalLimit: coupon.maxRedemptions === null ? "" : String(coupon.maxRedemptions),
    customerLimit: coupon.maxRedemptionsPerUser === null ? "" : String(coupon.maxRedemptionsPerUser),
    farmerUserId: coupon.farmerUserId === null ? "" : String(coupon.farmerUserId),
    startsAt: localDateTime(coupon.startsAt),
    expiresAt: localDateTime(coupon.expiresAt),
    active: coupon.active,
    categoryIds: coupon.categoryIds.map(String),
    productIds: coupon.productIds.join(", "),
  };
}

function payloadFromDraft(draft) {
  const value = draft.discountType === "percentage"
    ? percentageHundredths(draft.value)
    : minorUnits(draft.value);
  if (!Number.isSafeInteger(value) || value < 1 || (draft.discountType === "percentage" && value > 10000)) {
    throw new Error("Enter a valid positive discount (maximum 100%).");
  }
  const productIds = draft.productIds.trim()
    ? draft.productIds.split(",").map((id) => Number(id.trim()))
    : [];
  if (productIds.some((id) => !Number.isSafeInteger(id) || id < 1) || new Set(productIds).size !== productIds.length) {
    throw new Error("Product restrictions must be unique positive product IDs separated by commas.");
  }
  const globalLimit = draft.globalLimit === "" ? null : Number(draft.globalLimit);
  const customerLimit = draft.customerLimit === "" ? null : Number(draft.customerLimit);
  for (const limit of [globalLimit, customerLimit]) {
    if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("Usage limits must be positive whole numbers.");
  }
  const farmerUserId = draft.farmerUserId === "" ? null : Number(draft.farmerUserId);
  if (farmerUserId !== null && (!Number.isSafeInteger(farmerUserId) || farmerUserId < 1)) throw new Error("Choose a valid farmer.");
  return {
    code: draft.code,
    discountType: draft.discountType,
    value,
    minimumSubtotalMinor: minorUnits(draft.minimum),
    maximumDiscountMinor: minorUnits(draft.maximum, true),
    maxRedemptions: globalLimit,
    maxRedemptionsPerUser: customerLimit,
    farmerUserId,
    startsAt: timestamp(draft.startsAt),
    expiresAt: timestamp(draft.expiresAt),
    active: Boolean(draft.active),
    categoryIds: draft.categoryIds.map(Number),
    productIds,
  };
}

function statusFor(coupon, now = new Date()) {
  const current = now.toISOString().replace("T", " ").slice(0, 19);
  if (coupon.archivedAt) return "Archived";
  if (!coupon.active) return "Inactive";
  if (coupon.startsAt && coupon.startsAt > current) return "Scheduled";
  if (coupon.expiresAt && coupon.expiresAt <= current) return "Expired";
  return "Active";
}

export { draftFromCoupon, minorUnits, payloadFromDraft, statusFor };
