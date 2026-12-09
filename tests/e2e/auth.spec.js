// @ts-check
/**
 * Auth screen E2E tests.
 * These run against the deployed GitHub Pages URL (or BASE_URL env var).
 * No Supabase credentials required — only page structure is verified.
 */
const { test, expect } = require("@playwright/test");

const BASE = process.env.BASE_URL || "https://smartsnergy.github.io/Trip-ledger";

test.describe("Auth screen", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(BASE);
  });

  test("page title is Trip Ledger", async ({ page }) => {
    await expect(page).toHaveTitle(/Trip Ledger/i);
  });

  test("sign-in / sign-up tabs are visible", async ({ page }) => {
    // Wait for the auth card to appear (may need config first)
    const signIn = page.getByRole("button", { name: /sign.?in|log.?in/i }).first();
    const signUp = page.getByRole("button", { name: /sign.?up|register/i }).first();
    // At least one tab should be present
    const hasAuth = (await signIn.count()) > 0 || (await signUp.count()) > 0;
    expect(hasAuth).toBe(true);
  });

  test("email and password fields are present in sign-in mode", async ({ page }) => {
    // Click sign-in tab if it exists
    const signInBtn = page.getByRole("button", { name: /sign.?in/i }).first();
    if (await signInBtn.count()) await signInBtn.click();

    const email = page.locator('input[type="email"], input[name="email"], input[placeholder*="email" i]').first();
    const pass = page.locator('input[type="password"]').first();
    await expect(email).toBeVisible({ timeout: 5000 });
    await expect(pass).toBeVisible({ timeout: 5000 });
  });

  test("error shown on submitting empty credentials", async ({ page }) => {
    const signInBtn = page.getByRole("button", { name: /sign.?in/i }).first();
    if (await signInBtn.count()) await signInBtn.click();

    const submit = page.locator(".f-btn").first();
    await submit.click();

    // Should show some error/validation UI — either browser native validation
    // or the app's own .f-error element
    const fError = page.locator(".f-error");
    const hasError =
      (await fError.count()) > 0 &&
      (await fError.first().textContent()).trim().length > 0;
    // Browser native :invalid state is also acceptable
    const emailField = page.locator('input[type="email"]').first();
    const isInvalid = await emailField.evaluate((el) =>
      !el.validity.valid
    ).catch(() => false);
    expect(hasError || isInvalid).toBe(true);
  });
});
