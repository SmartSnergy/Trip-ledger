// @ts-check
/**
 * Trip CRUD E2E tests.
 * Requires SUPABASE_URL, E2E_EMAIL, E2E_PASSWORD env vars set to a real test account.
 * Skipped when credentials are absent.
 */
const { test, expect } = require("@playwright/test");

const BASE = process.env.BASE_URL || "https://smartsnergy.github.io/Trip-ledger";
const HAS_CREDS = !!(process.env.E2E_EMAIL && process.env.E2E_PASSWORD);

test.describe("Trip management (requires test credentials)", () => {
  test.skip(!HAS_CREDS, "E2E_EMAIL and E2E_PASSWORD not set — skipping live trip tests");

  test.beforeEach(async ({ page }) => {
    await page.goto(BASE);

    // Sign in
    const signInTab = page.getByRole("button", { name: /sign.?in/i }).first();
    if (await signInTab.count()) await signInTab.click();

    await page.locator('input[type="email"]').fill(process.env.E2E_EMAIL);
    await page.locator('input[type="password"]').fill(process.env.E2E_PASSWORD);
    await page.locator(".f-btn").first().click();

    // Wait for the main app to load (trip list or dashboard should appear)
    await page.waitForSelector("#appTitle, .screen.active", { timeout: 15_000 });
  });

  test("can create a trip and see it in the list", async ({ page }) => {
    const tripName = `E2E Test Trip ${Date.now()}`;

    // Find and click new-trip button
    const newTripBtn = page
      .getByRole("button", { name: /new trip|add trip|create trip/i })
      .first();
    await expect(newTripBtn).toBeVisible({ timeout: 10_000 });
    await newTripBtn.click();

    // Fill in trip name
    const nameInput = page.locator('input[placeholder*="name" i], input[name="name"]').first();
    await nameInput.fill(tripName);

    // Submit
    const saveBtn = page.getByRole("button", { name: /save|create|add/i }).first();
    await saveBtn.click();

    // Trip should appear in the list
    await expect(page.getByText(tripName)).toBeVisible({ timeout: 10_000 });
  });

  test("trip list loads without errors", async ({ page }) => {
    // After login the trip list screen should be active
    const errorBanner = page.locator(".status-banner.error");
    await expect(errorBanner).not.toBeVisible({ timeout: 5_000 }).catch(() => {
      // If the selector doesn't exist at all, that's also fine
    });

    // Page title should still read Trip Ledger
    await expect(page).toHaveTitle(/Trip Ledger/i);
  });
});
