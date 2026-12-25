import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

export async function runPhase7FulfilmentJourneys(ctx) {
  const {
    browser, WEB, readDb, mainDbPath, tomatoes, customer, farmer, admin,
    customerPage, farmerPage, adminPage, customerSession, farmerSession, adminSession,
    captureE2EOrder, captureShot, setTheme, captureCustomerState, assertTheme,
    orderViewports, log, apiRequest, screenshotDir,
  } = ctx;

  log("Phase 7 browser verification begins");

  // Configure the E2E farmer for pincode-based delivery and pickup.
  const settingsRes = await apiRequest("/farmer/delivery-settings", {
    token: farmer.accessToken,
    method: "PATCH",
    body: {
      deliveryEnabled: true,
      pickupEnabled: true,
      coverageMode: "pincode",
      radiusMeters: null,
      supportedPinCodes: ["570001"],
      serviceLatitude: null,
      serviceLongitude: null,
      preparationMinMinutes: 30,
      preparationMaxMinutes: 120,
      pickupAddress: "Farm Gate 7, Mysuru",
      pickupInstructions: "Call at the gate and show your order number",
      deliveryLocationConsent: true,
    },
  });
  assert.equal(settingsRes.status, 200, JSON.stringify(settingsRes.data));

  // Serviceable and unserviceable saved addresses.
  const serviceableRes = await apiRequest("/customer/addresses", {
    token: customer.accessToken,
    method: "POST",
    body: { name: "E2E Buyer", phone: "+91 90000 00000", street: "1 Test Lane", city: "Mysuru", pincode: "570001", isDefault: true },
  });
  assert.equal(serviceableRes.status, 201, JSON.stringify(serviceableRes.data));
  const serviceableAddressId = serviceableRes.data.address.id;

  const unserviceableRes = await apiRequest("/customer/addresses", {
    token: customer.accessToken,
    method: "POST",
    body: { name: "E2E Buyer", phone: "+91 90000 00000", street: "2 Far Lane", city: "Mysuru", pincode: "570002", isDefault: false },
  });
  assert.equal(unserviceableRes.status, 201, JSON.stringify(unserviceableRes.data));
  const unserviceableAddressId = unserviceableRes.data.address.id;

  // Cart coverage panel.
  await customerPage.goto(`${WEB}/marketplace`);
  await customerPage.getByRole("link", { name: "View E2E Tomatoes" }).first().click();
  await customerPage.waitForURL(`${WEB}/products/${tomatoes.data.product.id}`);
  await customerPage.getByRole("button", { name: "Add to cart" }).first().click();
  await customerPage.getByRole("link", { name: /View cart/ }).click();
  await customerPage.getByRole("heading", { name: "Your cart" }).waitFor();
  await customerPage.locator(".delivery-coverage-panel").waitFor();
  await customerPage.getByRole("combobox").selectOption(String(serviceableAddressId));
  await customerPage.getByText(/Delivery is available to this address/i).waitFor({ timeout: 15000 });
  await customerPage.getByText(/Pickup is available from this farmer instead/i).waitFor();
  await customerPage.getByText(/Pickup is available from this farmer instead/i).waitFor();
  await captureShot(customerPage, "phase7-cart-coverage-serviceable-light");
  await customerPage.getByRole("combobox").selectOption(String(unserviceableAddressId));
  await customerPage.getByText(/outside this farmer/i).waitFor({ timeout: 15000 });
  await customerPage.getByText(/Pickup is available from this farmer instead/i).waitFor();
  await captureShot(customerPage, "phase7-cart-coverage-unserviceable-light");

  // Place a pickup order through checkout.
  await customerPage.getByRole("combobox").selectOption(String(serviceableAddressId));
  await customerPage.getByRole("button", { name: "Continue to checkout" }).click();
  await customerPage.getByRole("heading", { name: "Checkout" }).waitFor();
  await customerPage.getByLabel("Full name").fill("E2E Buyer");
  await customerPage.getByLabel("Phone number").fill("+91 90000 00000");
  await customerPage.getByRole("button", { name: /Check delivery and pickup options|Checking delivery…/ }).click();
  await customerPage.getByRole("radio", { name: "Pickup", exact: true }).check();
  await customerPage.getByRole("button", { name: "Place order" }).click();
  await customerPage.waitForURL(/\/success\?id=\d+/, { timeout: 20000 });
  const pickupConfirmation = await customerPage.getByText(/^Order #\d+/).textContent();
  const pickupOrderId = Number(pickupConfirmation.match(/\d+/)[0]);
  const pickupCaptured = await captureE2EOrder(readDb, pickupOrderId, 2000);
  assert.equal(pickupCaptured.outcome, "applied");

  // Farmer marks pickup ready.
  await farmerPage.goto(`${WEB}/farmer/orders`);
  await farmerPage.getByRole("heading", { name: "Farmer order management" }).waitFor();
  const pickupFarmerCard = farmerPage.locator(".farmer-order-card").filter({ hasText: `Order #${pickupOrderId}` });
  await pickupFarmerCard.waitFor();
  await pickupFarmerCard.getByRole("button", { name: "Mark preparing" }).click();
  await pickupFarmerCard.getByRole("button", { name: "Mark ready for pickup" }).waitFor({ timeout: 15000 });
  await pickupFarmerCard.getByRole("button", { name: "Mark ready for pickup" }).click();
  await pickupFarmerCard.getByText(/Ready for pickup/i).first().waitFor({ timeout: 15000 });

  // Customer sees pickup-ready tracking and confirms collection.
  await customerPage.goto(`${WEB}/orders/${pickupOrderId}`);
  await customerPage.getByText(/Ready for pickup/i).first().waitFor({ timeout: 15000 });
  await captureShot(customerPage, "phase7-pickup-ready-light");
  const collectButton = customerPage.getByRole("button", { name: /Confirm pickup collected|Confirm collection/i });
  await collectButton.click();
  await customerPage.getByRole("button", { name: "Confirm collection" }).click();
  await customerPage.getByText(/Collected|delivered/i).first().waitFor({ timeout: 15000 });
  await captureShot(customerPage, "phase7-pickup-collected-light");

  // Place a delivery order.
  await customerPage.goto(`${WEB}/marketplace`);
  await customerPage.getByRole("link", { name: "View E2E Tomatoes" }).first().click();
  await customerPage.waitForURL(`${WEB}/products/${tomatoes.data.product.id}`);
  await customerPage.getByRole("button", { name: "Add to cart" }).first().click();
  await customerPage.getByRole("link", { name: /View cart/ }).click();
  await customerPage.getByRole("combobox").selectOption(String(serviceableAddressId));
  await customerPage.getByRole("button", { name: "Continue to checkout" }).click();
  await customerPage.getByLabel("Full name").fill("E2E Buyer");
  await customerPage.getByLabel("Phone number").fill("+91 90000 00000");
  await customerPage.getByRole("button", { name: /Check delivery and pickup options|Checking delivery…/ }).click();
  await customerPage.getByRole("radio", { name: "Delivery", exact: true }).check();
  await customerPage.getByRole("button", { name: "Place order" }).click();
  await customerPage.waitForURL(/\/success\?id=\d+/, { timeout: 20000 });
  const deliveryConfirmation = await customerPage.getByText(/^Order #\d+/).textContent();
  const deliveryOrderId = Number(deliveryConfirmation.match(/\d+/)[0]);
  const deliveryCaptured = await captureE2EOrder(readDb, deliveryOrderId, 2000);
  assert.equal(deliveryCaptured.outcome, "applied");

  // Farmer progresses delivery.
  await farmerPage.goto(`${WEB}/farmer/orders`);
  const deliveryFarmerCard = farmerPage.locator(".farmer-order-card").filter({ hasText: `Order #${deliveryOrderId}` });
  await deliveryFarmerCard.waitFor();
  for (const label of ["Mark processing", "Mark packed", "Mark dispatched", "Mark in transit", "Mark out for delivery"]) {
    await deliveryFarmerCard.getByRole("button", { name: label }).click();
  }
  await deliveryFarmerCard.getByRole("button", { name: "Mark delivered" }).waitFor({ timeout: 15000 });
  await deliveryFarmerCard.locator("textarea").fill("Address access is blocked by road work");
  await deliveryFarmerCard.getByRole("button", { name: "Report delivery issue" }).click();
  await farmerPage.getByText(/exception/i).waitFor({ timeout: 15000 });

  // Admin resolves the exception.
  await adminPage.goto(`${WEB}/admin/order-requests`);
  await adminPage.getByText(`Order #${deliveryOrderId}`).waitFor({ timeout: 15000 });
  await adminPage.getByLabel(/Resolution/i).first().fill("Road work cleared; delivery reassigned to local depot");
  await adminPage.getByRole("button", { name: /Resolve exception/i }).first().click();
  await adminPage.getByText(/Road work cleared/i).waitFor({ timeout: 15000 });

  // Customer sees updated tracking and completes delivery.
  await customerPage.goto(`${WEB}/orders/${deliveryOrderId}`);
  await customerPage.getByText(/Address access is blocked by road work/i).first().waitFor({ timeout: 15000 });
  await captureShot(customerPage, "phase7-delivery-exception-light");
  await farmerPage.goto(`${WEB}/farmer/orders`);
  const deliveryCard2 = farmerPage.locator(".farmer-order-card").filter({ hasText: `Order #${deliveryOrderId}` });
  await deliveryCard2.getByRole("button", { name: "Mark delivered" }).click();
  await customerPage.reload();
  await customerPage.getByText(/Delivered/i).first().waitFor({ timeout: 15000 });
  await captureShot(customerPage, "phase7-delivery-completed-light");

  await captureCustomerState(customerPage, `/orders/${pickupOrderId}`, "phase7-pickup-tracking");
  await captureCustomerState(customerPage, `/orders/${deliveryOrderId}`, "phase7-delivery-tracking");

  log("Phase 7 browser verification completed");
}
