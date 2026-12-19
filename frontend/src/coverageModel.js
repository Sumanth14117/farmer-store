// Coverage presentation derived only from verified `/orders/delivery-options`
// responses. The browser never decides delivery eligibility: the server
// revalidates the address, coverage and method when the order is placed.

export const COVERAGE_AUTHORITY_NOTE = "Final delivery and pickup eligibility is checked again by the server when you place the order.";

export function farmerNameForGroup(group, cart = []) {
  const ids = Array.isArray(group?.productIds) ? group.productIds.map(Number) : [];
  const item = Array.isArray(cart)
    ? cart.find((entry) => ids.includes(Number(entry?.productId ?? entry?.id)))
    : null;
  const name = typeof item?.farmer_name === "string" ? item.farmer_name.trim() : "";
  return name || "Farmer";
}

export function coverageStatus(group) {
  const methods = Array.isArray(group?.availableMethods) ? group.availableMethods : [];
  const deliveryAvailable = methods.includes("delivery");
  const pickupAvailable = methods.includes("pickup");
  const details = [];
  let tone = "warning";
  let title = "Delivery is not available for this address";

  if (group?.legacyUnconfigured) {
    tone = "warning";
    title = "Coverage is unknown for this existing farmer";
    details.push("Delivery eligibility is confirmed by the server at checkout. Delivery distance and arrival time are not available.");
  } else if (deliveryAvailable) {
    tone = "success";
    title = "Delivery is available to this address";
    details.push("This farmer delivers to the selected address.");
  } else if (group?.coverage === "outside") {
    tone = "warning";
    title = "This address is outside this farmer's delivery area";
    details.push("Delivery is not available for these items at this address.");
  } else {
    tone = "warning";
    title = "Delivery is not available for this address";
    details.push("Delivery is not offered or could not be confirmed for this farmer at this address.");
  }

  if (pickupAvailable) {
    details.push("Pickup is available from this farmer instead.");
  } else {
    details.push("Pickup is not offered by this farmer.");
  }
  if (methods.length === 0) {
    details.push("No delivery or pickup method is available for this farmer at this address.");
    tone = "danger";
  }
  return { tone, title, details, deliveryAvailable, pickupAvailable, availableMethods: methods };
}

export function allGroupsPickupOnly(groups = []) {
  if (!Array.isArray(groups) || groups.length === 0) return false;
  return groups.every((group) => {
    const methods = Array.isArray(group?.availableMethods) ? group.availableMethods : [];
    return methods.includes("pickup") && !methods.includes("delivery");
  });
}
