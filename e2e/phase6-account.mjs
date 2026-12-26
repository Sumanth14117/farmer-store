// Phase 6 browser verification: real OTP signup/resend, password reset,
// customer profile/address CRUD, checkout with the selected saved address,
// logout, account switching, session expiry and OAuth callback error states.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

function outboxText(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.text === "string") return parsed.text;
  } catch { /* plain text payload */ }
  return raw;
}

function extractOtp(text) {
  const match = String(text).match(/\b(\d{6})\b/);
  return match ? match[1] : "";
}

export async function runPhase6AccountJourneys(ctx) {
  const {
    browser, WEB, readDb, mainDbPath, productId, PASSWORD,
    spawnService, waitFor, sqlGet, sql, sqlite3, log, tempRoot,
    BACKEND, FRONTEND, decryptOutboxPayload, readOrderAddress,
    PHASE6_OUTBOX_KEY, captureShot, captureCustomerState, assertTheme,
    orderViewports, signup, login,
  } = ctx;

  const AUTH_API_PORT = Number(process.env.E2E_AUTH_API_PORT || 4320);
  const AUTH_WEB_PORT = Number(process.env.E2E_AUTH_WEB_PORT || 4321);
  const AUTH_API = `http://127.0.0.1:${AUTH_API_PORT}`;
  const AUTH_WEB = `http://127.0.0.1:${AUTH_WEB_PORT}`;
  const authDist = path.join(tempRoot, "phase6-auth-dist");
  const authDbPath = path.join(tempRoot, "phase6-auth.sqlite");
  const authReadDb = { db: null };
  const phase6Contexts = [];

  const openPhase6Context = async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(25000);
    page.on("pageerror", (error) => console.error(`[e2e] phase6 page error: ${error.message}`));
    page.on("dialog", (dialog) => dialog.accept());
    phase6Contexts.push(context);
    return page;
  };

  try {
    log("17/18 Phase 6 isolated non-bypass auth server and browser bundle");
    const authBuild = spawnSync(process.execPath, [
      path.join(FRONTEND, "node_modules", "vite", "bin", "vite.js"),
      "build", "--outDir", authDist, "--emptyOutDir"
    ], {
      cwd: FRONTEND,
      env: { ...process.env, VITE_API_BASE_URL: `${AUTH_API}/api`, VITE_E2E_ALLOW_ABSOLUTE_API_BASE: "true" },
      encoding: "utf8"
    });
    if (authBuild.status !== 0) throw new Error(`Phase 6 auth frontend build failed:\n${authBuild.stdout}\n${authBuild.stderr}`);

    spawnService("phase6-auth-backend", process.execPath, ["index.js"], {
      cwd: BACKEND,
      env: {
        ...process.env,
        // Development deployment mode keeps the real OTP signup/login path:
        // only `deploymentEnv=test` and the explicit test bypass allow the
        // immediate-session shortcut used by the regression suite.
        NODE_ENV: "development",
        DEPLOYMENT_ENV: "development",
        M3_TEST_SECURITY_BYPASS: "false",
        PORT: String(AUTH_API_PORT),
        DB_FILE: authDbPath,
        UPLOAD_DIR: path.join(tempRoot, "phase6-auth-uploads"),
        ENV_FILE: path.join(tempRoot, "phase6-auth-absent.env"),
        JWT_SECRET: "phase6-auth-e2e-secret-never-use-in-production-123456",
        OAUTH_FLOW_ENCRYPTION_KEY: "77".repeat(32),
        CORS_ALLOWED_ORIGINS: AUTH_WEB,
        FRONTEND_BASE_URL: AUTH_WEB,
        COOKIE_SECURE: "false",
        SESSION_COOKIE_SAME_SITE: "lax",
        ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
        ORDER_ADDRESS_ENCRYPTION_KEY_V1: "dd".repeat(32),
        DELIVERY_LOCATION_ENCRYPTION_KEY: "ce".repeat(32),
        // The durable outbox is written and encrypted, but no provider delivers
        // it. This disposable server lets the browser test read real OTP/reset
        // links from the encrypted outbox instead of pretending delivery.
        EMAIL_PROVIDER: "none",
        EMAIL_OUTBOX_ENCRYPTION_KEY: PHASE6_OUTBOX_KEY,
        OTP_RESEND_COOLDOWN_SECONDS: "15",
        AUTH_RATE_LIMIT_MAX: "100",
        ORDER_RATE_LIMIT_MAX: "100",
        UPLOAD_MIN_FREE_BYTES: "0",
        HEALTH_TIMEOUT_MS: "2000",
        GOOGLE_CLIENT_ID: "",
        GOOGLE_CLIENT_SECRET: "",
        GOOGLE_CALLBACK_URL: ""
      }
    });
    await waitFor(`${AUTH_API}/health`);

    spawnService("phase6-auth-frontend", process.execPath, ["server.js"], {
      cwd: FRONTEND,
      env: {
        ...process.env,
        PORT: String(AUTH_WEB_PORT),
        CSP_CONNECT_SRC: AUTH_API,
        CSP_IMG_SRC: AUTH_API,
        FRONTEND_DIST_DIR: authDist
      }
    });
    await waitFor(`${AUTH_WEB}/healthz`);

    authReadDb.db = new sqlite3.Database(authDbPath);
    authReadDb.db.configure("busyTimeout", 5000);

    const latestOutboxRow = (category, afterId = 0) => sqlGet(authReadDb.db,
      "SELECT id,payload_ciphertext FROM email_outbox WHERE category=? AND id>? AND payload_ciphertext IS NOT NULL ORDER BY id DESC LIMIT 1",
      [category, afterId]);
    const waitForOutboxRow = async (category, afterId = 0, message = "outbox email") => {
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const row = await latestOutboxRow(category, afterId);
        if (row?.payload_ciphertext) return row;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`Timed out waiting for ${message}`);
    };

    const setAuthTheme = async (page, mode) => {
      await page.getByRole("button", { name: mode === "dark" ? "Use dark theme" : "Use light theme" }).click();
      await assertTheme(page, mode, mode);
    };
    const captureAuthState = async (page, stateName) => {
      for (const theme of ["light", "dark"]) {
        await setAuthTheme(page, theme);
        for (const viewport of orderViewports) {
          await page.setViewportSize({ width: viewport.width, height: viewport.height });
          await page.waitForTimeout(70);
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
          assert.equal(overflow, true, `${stateName} must not overflow horizontally at ${viewport.width}px (${theme})`);
          const shortControl = await page.evaluate(() => [...document.querySelectorAll(".auth-card button:not(.link-button):not(.otp-secondary), .auth-card input:not(.otp-digit), .otp-secondary")]
            .filter((element) => { const rect = element.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; })
            .some((element) => element.getBoundingClientRect().height < 40));
          assert.equal(shortControl, false, `${stateName} keeps primary controls at least 40px tall at ${viewport.width}px (${theme})`);
          await captureShot(page, `phase6-${stateName}-${viewport.name}-${theme}`);
        }
      }
      await setAuthTheme(page, "light");
      await page.setViewportSize({ width: 1440, height: 900 });
    };
    const fillOtp = async (page, code) => {
      const boxes = page.locator(".otp-digit");
      await boxes.first().click();
      for (let index = 0; index < code.length; index += 1) await boxes.nth(index).fill(code[index]);
    };

    const otpEmail = "phase6-otp@example.test";
    const otpPassword = "phase6-otp-passphrase-987654321";
    const newPassword = "phase6-reset-passphrase-987654321";
    const authPage = await openPhase6Context();

    // 1. Signup with OTP boxes, masked destination, wrong code and resend cooldown.
    log("18/18 Phase 6 browser signup, OTP boxes, resend countdown and verification");
    await authPage.goto(`${AUTH_WEB}/signup?returnTo=%2Fprofile`);
    await authPage.getByRole("heading", { name: "Create your account" }).waitFor();
    await captureAuthState(authPage, "signup");
    await authPage.locator("#signup-name").fill("Phase Six OTP Customer");
    await authPage.locator("#signup-email").fill(otpEmail);
    await authPage.locator("#signup-password").fill(otpPassword);
    await authPage.locator("#signup-confirm").fill(otpPassword);
    await authPage.getByRole("button", { name: "Create account" }).click();
    await authPage.getByRole("heading", { name: "Verify your email" }).waitFor();
    const intro = await authPage.locator(".otp-intro").textContent();
    assert.match(intro, /ph\*\*\*@example\.test/);
    assert.equal(intro.includes(otpEmail), false, "the OTP destination is masked in the browser");
    assert.equal(await authPage.locator(".otp-digit").count(), 6);
    assert.equal(await authPage.evaluate(() => document.activeElement === document.querySelector(".otp-digit")), true, "first OTP box receives focus");
    const resendButton = authPage.locator(".otp-secondary");
    assert.equal(await resendButton.isDisabled(), true, "resend is disabled during the real backend cooldown");
    assert.match(await resendButton.textContent(), /Resend code in 00:(15|14)/);
    await captureAuthState(authPage, "otp-entry");
    await captureShot(authPage, "phase6-otp-resend-countdown");

    const firstOtpRow = await waitForOutboxRow("verification", 0, "signup OTP email");
    const firstOtp = extractOtp(outboxText(decryptOutboxPayload(firstOtpRow.payload_ciphertext)));
    assert.match(firstOtp, /^\d{6}$/);
    const wrongOtp = firstOtp === "000000" ? "111111" : "000000";
    await fillOtp(authPage, wrongOtp);
    await authPage.getByRole("button", { name: "Verify email" }).click();
    await authPage.getByRole("alert").filter({ hasText: /invalid|incorrect|expired/i }).waitFor();
    assert.match(await authPage.locator(".form-error").textContent(), /invalid|incorrect|expired/i);
    await captureShot(authPage, "phase6-otp-invalid-code");

    // Wait for the real 15 second cooldown to end, then resend through the UI.
    await authPage.waitForFunction(() => {
      const button = document.querySelector(".otp-secondary");
      return Boolean(button) && !button.disabled && button.textContent.trim() === "Resend code";
    }, null, { timeout: 30000 });
    await resendButton.click();
    await authPage.waitForFunction(() => {
      const button = document.querySelector(".otp-secondary");
      return Boolean(button) && button.disabled && /Resend code in 00:(15|14)/.test(button.textContent);
    }, null, { timeout: 10000 });
    const resentRow = await waitForOutboxRow("verification", firstOtpRow.id, "resent OTP email");
    const resentOtp = extractOtp(outboxText(decryptOutboxPayload(resentRow.payload_ciphertext)));
    assert.match(resentOtp, /^\d{6}$/);
    await captureShot(authPage, "phase6-otp-resend-countdown-after-resend");
    await fillOtp(authPage, resentOtp);
    await authPage.getByRole("button", { name: "Verify email" }).click();
    await authPage.waitForURL(`${AUTH_WEB}/profile`, { timeout: 25000 });
    await authPage.getByRole("heading", { name: "Your profile" }).waitFor();
    await authPage.getByText(otpEmail).waitFor();
    await authPage.getByText("Verified", { exact: true }).first().waitFor();
    await captureShot(authPage, "phase6-profile-after-otp-verification");

    // 2. Logout, protected-route redirect and login surface.
    await authPage.locator(".nav-account-toggle").click();
    await authPage.getByRole("button", { name: "Sign out" }).click();
    await authPage.waitForURL(`${AUTH_WEB}/login`, { timeout: 20000 });
    await authPage.getByRole("heading", { name: "Sign in" }).waitFor();
    assert.equal(await authPage.getByRole("heading", { name: "Your profile" }).count(), 0);
    assert.equal((await authPage.locator("body").textContent()).includes("Phase Six OTP Customer"), false, "signed-out login page shows no stale profile identity");
    await authPage.goto(`${AUTH_WEB}/profile`);
    await authPage.waitForURL(/\/login\?returnTo=%2Fprofile$/, { timeout: 20000 });
    await authPage.getByRole("heading", { name: "Sign in" }).waitFor();
    assert.equal((await authPage.locator("body").textContent()).includes("Phase Six OTP Customer"), false, "no stale profile identity is shown after logout");

    // 3. Password reset through the UI and the real outbox link.
    log("18/18 Phase 6 browser password reset, login validation and account switch");
    await authPage.goto(`${AUTH_WEB}/login`);
    await authPage.getByRole("heading", { name: "Sign in" }).waitFor();
    await captureAuthState(authPage, "login");
    await authPage.getByRole("link", { name: "Forgot password?" }).click();
    await authPage.getByRole("heading", { name: "Forgot password" }).waitFor();
    await captureAuthState(authPage, "forgot-password");
    await authPage.locator("#forgot-email").fill(otpEmail);
    await authPage.getByRole("button", { name: "Send reset link" }).click();
    await authPage.getByRole("status").filter({ hasText: /If an account exists/ }).waitFor();
    const resetRow = await waitForOutboxRow("password_reset", 0, "password reset email");
    const resetBody = outboxText(decryptOutboxPayload(resetRow.payload_ciphertext));
    const tokenMatch = resetBody.match(/\/reset-password#token=([A-Za-z0-9_-]+)/);
    assert.ok(tokenMatch, `reset email must contain a fragment token: ${resetBody}`);
    await authPage.goto(`${AUTH_WEB}/reset-password#token=${tokenMatch[1]}`);
    await authPage.getByRole("heading", { name: "Reset password" }).waitFor();
    await captureAuthState(authPage, "reset-password");
    await authPage.locator("#reset-password").fill("short");
    await authPage.getByRole("button", { name: "Reset password" }).click();
    await authPage.getByRole("alert").waitFor();
    await captureShot(authPage, "phase6-password-reset-validation-error");
    await authPage.locator("#reset-password").fill(newPassword);
    await authPage.getByRole("button", { name: "Reset password" }).click();
    await authPage.getByText(/Password reset successfully/).waitFor();
    await captureShot(authPage, "phase6-password-reset-success");
    await authPage.getByRole("link", { name: "Sign in" }).click();
    await authPage.getByRole("heading", { name: "Sign in" }).waitFor();

    // 4. Login failure feedback, then login with the new password.
    await authPage.locator("#login-email").fill(otpEmail);
    await authPage.locator("#login-password").fill(otpPassword);
    await authPage.getByRole("button", { name: "Sign in" }).click();
    await authPage.getByRole("alert").filter({ hasText: /Invalid email or password/ }).waitFor();
    await captureShot(authPage, "phase6-login-validation-error");
    await authPage.locator("#login-password").fill(newPassword);
    await authPage.getByRole("button", { name: "Sign in" }).click();
    await authPage.waitForURL(`${AUTH_WEB}/marketplace`, { timeout: 25000 });

    // 5. OAuth callback error/unsupported states never render a blank screen.
    const oauthPage = await openPhase6Context();
    await oauthPage.goto(`${AUTH_WEB}/auth/callback?error=access_denied`);
    await oauthPage.locator('[data-oauth-callback="error"]').waitFor();
    assert.match(await oauthPage.locator('[data-oauth-callback="error"]').textContent(), /cancelled/);
    assert.ok(await oauthPage.getByRole("link", { name: "Return to sign in" }).isVisible());
    await captureShot(oauthPage, "phase6-oauth-callback-error");
    await oauthPage.goto(`${AUTH_WEB}/auth/callback?google=success`);
    await oauthPage.locator('[data-oauth-callback="error"]').waitFor();
    assert.match(await oauthPage.locator('[data-oauth-callback="error"]').textContent(), /No valid sign-in session/);
    await captureShot(oauthPage, "phase6-oauth-callback-no-session");

    // 6. Main E2E server: profile, addresses and checkout with the selected default address.
    log("18/18 Phase 6 browser profile, addresses, default selection and checkout");
    const phase6Customer = await signup("E2E Phase 6 Customer", "e2e-phase6@example.test");
    await signup("E2E Phase 6 Other", "e2e-phase6-other@example.test");
    const accountPage = await openPhase6Context();
    await login(accountPage, "e2e-phase6@example.test", "/marketplace");
    await accountPage.goto(`${WEB}/profile`);
    await accountPage.getByRole("heading", { name: "Your profile" }).waitFor();
    await accountPage.getByText("e2e-phase6@example.test").waitFor();
    await accountPage.locator("#profile-name").fill("A");
    await accountPage.locator("#profile-image").fill("http://insecure.example/photo.jpg");
    await accountPage.getByRole("button", { name: "Save profile" }).click();
    await accountPage.getByRole("alert").filter({ hasText: /Name must be between/ }).waitFor();
    await captureShot(accountPage, "phase6-profile-validation-error");
    await accountPage.locator("#profile-name").fill("E2E Phase 6 Updated");
    await accountPage.locator("#profile-phone").fill("+91 90000 77777");
    await accountPage.locator("#profile-image").fill("");
    await accountPage.getByRole("button", { name: "Save profile" }).click();
    await accountPage.getByText("Profile saved.").waitFor();
    await captureShot(accountPage, "phase6-profile-success");
    await accountPage.reload();
    await accountPage.getByRole("heading", { name: "Your profile" }).waitFor();
    assert.equal(await accountPage.locator("#profile-name").inputValue(), "E2E Phase 6 Updated");
    await captureCustomerState(accountPage, "/profile", "profile");

    await accountPage.goto(`${WEB}/account/addresses`);
    await accountPage.getByRole("heading", { name: "Saved addresses", exact: true }).waitFor();
    await accountPage.getByRole("heading", { name: "No saved addresses yet", exact: true }).waitFor();
    await captureShot(accountPage, "phase6-address-empty");
    const addAddress = async (fields) => {
      await accountPage.getByRole("button", { name: "Add address" }).click();
      await accountPage.getByRole("heading", { name: "Add a new address" }).waitFor();
      await accountPage.locator("#address-name").fill(fields.name);
      await accountPage.locator("#address-phone").fill(fields.phone);
      await accountPage.locator("#address-street").fill(fields.street);
      await accountPage.locator("#address-city").fill(fields.city);
      await accountPage.locator("#address-pincode").fill(fields.pincode);
    };
    await addAddress({ name: "A", phone: "123", street: "x", city: "Y", pincode: "!" });
    await accountPage.getByRole("button", { name: "Save address" }).click();
    await accountPage.getByRole("alert").filter({ hasText: /Check the highlighted address fields/ }).waitFor();
    await captureShot(accountPage, "phase6-address-validation-error");
    await accountPage.locator("#address-name").fill("E2E Phase 6 Updated");
    await accountPage.locator("#address-phone").fill("+91 90000 77777");
    await accountPage.locator("#address-street").fill("12 Phase6 Lane");
    await accountPage.locator("#address-city").fill("Mysuru");
    await accountPage.locator("#address-pincode").fill("570001");
    await accountPage.getByRole("button", { name: "Save address" }).click();
    await accountPage.getByText("Address saved.").waitFor();
    await accountPage.locator(".address-card").filter({ hasText: "12 Phase6 Lane" }).waitFor();
    await captureShot(accountPage, "phase6-address-form-success");
    await addAddress({ name: "E2E Harvest Desk", phone: "+91 90000 77778", street: "44 Harvest Road", city: "Mysuru", pincode: "570002" });
    await accountPage.getByRole("button", { name: "Save address" }).click();
    await accountPage.locator(".address-card").filter({ hasText: "44 Harvest Road" }).waitFor();
    assert.equal(await accountPage.locator(".address-card").count(), 2);
    const harvestCard = () => accountPage.locator(".address-card").filter({ hasText: "44 Harvest Road" });
    await harvestCard().getByRole("button", { name: "Set as default" }).click();
    await accountPage.getByText("Default address updated.").waitFor();
    await harvestCard().getByText("Default address", { exact: true }).waitFor();
    assert.equal(await accountPage.locator(".address-card").filter({ hasText: "12 Phase6 Lane" }).getByText("Default address", { exact: true }).count(), 0);
    await harvestCard().getByRole("button", { name: "Edit" }).click();
    await accountPage.getByRole("heading", { name: "Edit address" }).waitFor();
    await accountPage.locator("#address-street").fill("45 Harvest Road");
    await accountPage.getByRole("button", { name: "Save address" }).click();
    await accountPage.getByText("Address updated.").waitFor();
    await accountPage.locator(".address-card").filter({ hasText: "45 Harvest Road" }).waitFor();
    await captureCustomerState(accountPage, "/account/addresses", "address-list");

    await accountPage.locator(".address-card").filter({ hasText: "12 Phase6 Lane" }).getByRole("button", { name: "Delete" }).click();
    await accountPage.locator(".address-delete-confirm").getByRole("button", { name: "Confirm delete" }).click();
    await accountPage.getByText("Address deleted.").waitFor();
    assert.equal(await accountPage.locator(".address-card").count(), 1);
    const savedAddresses = await ctx.apiRequest("/customer/addresses", { token: phase6Customer.accessToken });
    assert.equal(savedAddresses.status, 200);
    const defaultAddress = savedAddresses.data.addresses.find((address) => address.isDefault);
    assert.equal(defaultAddress.street, "45 Harvest Road");
    assert.equal(defaultAddress.pincode, "570002");

    await accountPage.goto(`${WEB}/products/${productId}`);
    await accountPage.getByRole("heading", { name: "E2E Compare Spinach" }).waitFor();
    await accountPage.getByRole("button", { name: "Add to cart" }).first().click();
    await accountPage.getByRole("link", { name: "Cart 1" }).waitFor({ timeout: 20000 });
    assert.equal(await accountPage.getByRole("link", { name: "Cart 1" }).count(), 1, "the navbar cart count must show the added item");
    await accountPage.goto(`${WEB}/cart`);
    await accountPage.getByRole("heading", { name: "Your cart" }).waitFor().catch(async () => {
      await accountPage.getByRole("heading", { name: /cart/i }).first().waitFor();
    });
    await accountPage.getByText("E2E Compare Spinach").waitFor();
    await accountPage.getByRole("button", { name: "Continue to checkout" }).waitFor();
    await accountPage.getByRole("button", { name: "Continue to checkout" }).click();
    await accountPage.getByRole("heading", { name: "Checkout" }).waitFor();
    const addressSelect = accountPage.getByLabel("Saved delivery address");
    await accountPage.waitForFunction(() => {
      const select = document.querySelector(".checkout-card select");
      return Boolean(select) && Boolean(select.value) && select.selectedOptions[0]?.textContent.includes("45 Harvest Road");
    }, null, { timeout: 20000 });
    assert.equal(await addressSelect.inputValue(), String(defaultAddress.id), "checkout selects the saved default address");
    assert.match(await addressSelect.locator("option:checked").textContent(), /45 Harvest Road/);
    assert.equal(await accountPage.getByLabel("Street and house number").inputValue(), "45 Harvest Road");
    await captureShot(accountPage, "phase6-checkout-selected-address");
    await accountPage.getByRole("button", { name: "Check delivery and pickup options" }).click();
    await accountPage.getByRole("heading", { name: "Delivery options by farmer" }).waitFor();
    await captureShot(accountPage, "phase6-checkout-delivery-options");
    await accountPage.getByRole("button", { name: "Place order" }).click();
    await accountPage.waitForURL(/\/success\?id=\d+/, { timeout: 25000 });
    const orderId = Number(new URL(accountPage.url()).searchParams.get("id"));
    assert.ok(orderId > 0);
    const orderRow = await sqlGet(readDb, "SELECT * FROM orders WHERE id=?", [orderId]);
    assert.ok(orderRow, "the checkout order exists");
    const snapshot = readOrderAddress(orderRow, {
      expectedOrderId: orderRow.id,
      env: {
        ...process.env,
        ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1",
        ORDER_ADDRESS_ENCRYPTION_KEY_V1: "dd".repeat(32)
      }
    });
    assert.equal(snapshot.street, "45 Harvest Road", "the order snapshot stores the selected saved address");
    assert.equal(snapshot.pincode, "570002");
    await captureShot(accountPage, "phase6-order-success-selected-address");

    // 7. Logout, account switching, session expiry and returnTo after re-login.
    log("18/18 Phase 6 browser logout, account switching and session expiry");
    await accountPage.locator(".nav-account-toggle").click();
    await accountPage.getByRole("button", { name: "Sign out" }).click();
    await accountPage.waitForURL(`${WEB}/login`, { timeout: 20000 });
    await accountPage.getByRole("heading", { name: "Sign in" }).waitFor();
    assert.equal((await accountPage.locator("body").textContent()).includes("E2E Phase 6 Updated"), false, "signed-out UI shows no stale identity");
    await login(accountPage, "e2e-phase6-other@example.test", "/marketplace");
    await accountPage.goto(`${WEB}/profile`);
    await accountPage.getByRole("heading", { name: "Your profile" }).waitFor();
    await accountPage.getByText("e2e-phase6-other@example.test").waitFor();
    const otherProfileText = await accountPage.locator(".account-page").textContent();
    assert.equal(otherProfileText.includes("e2e-phase6@example.test"), false, "another account never sees the first customer's profile");
    assert.equal(otherProfileText.includes("45 Harvest Road"), false, "another account never sees the first customer's address");
    await accountPage.goto(`${WEB}/account/addresses`);
    await accountPage.getByRole("heading", { name: "No saved addresses yet", exact: true }).waitFor();
    await captureShot(accountPage, "phase6-account-switch-isolated-addresses");

    const expiryDb = new sqlite3.Database(mainDbPath);
    try {
      await sql(expiryDb, "UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=(SELECT id FROM users WHERE email=?) AND revoked_at IS NULL", ["e2e-phase6-other@example.test"]);
    } finally {
      await new Promise((resolve) => expiryDb.close(resolve));
    }
    await accountPage.goto(`${WEB}/profile`);
    await accountPage.waitForURL(/\/login\?returnTo=%2Fprofile$/, { timeout: 25000 });
    await accountPage.getByRole("heading", { name: "Sign in" }).waitFor();
    assert.equal((await accountPage.locator("body").textContent()).includes("e2e-phase6-other@example.test"), false, "an expired session clears the customer identity");
    await captureShot(accountPage, "phase6-session-expired-login");
    await accountPage.locator("#login-email").fill("e2e-phase6-other@example.test");
    await accountPage.locator("#login-password").fill(PASSWORD);
    await accountPage.getByRole("button", { name: "Sign in" }).click();
    await accountPage.waitForURL(`${WEB}/profile`, { timeout: 25000 });
    await accountPage.getByRole("heading", { name: "Your profile" }).waitFor();
    await accountPage.getByText("e2e-phase6-other@example.test").waitFor();
    await captureShot(accountPage, "phase6-return-to-profile-after-session-expiry");

    log("Phase 6 account browser journeys completed");
  } finally {
    for (const context of phase6Contexts) await context.close().catch(() => {});
    if (authReadDb.db) await new Promise((resolve) => authReadDb.db.close(() => resolve())).catch(() => {});
  }
}
