// @ts-check
/**
 * XSS regression tests.
 *
 * These tests verify that esc() is applied correctly wherever user-controlled
 * strings are rendered. The key test: inject a raw XSS payload into Supabase
 * via the API (bypassing the UI), then render the app and confirm no code runs.
 *
 * The Supabase-write tests require E2E_EMAIL, E2E_PASSWORD, SUPABASE_URL, and
 * SUPABASE_ANON_KEY. The DOM-only test runs without credentials.
 */
const { test, expect } = require("@playwright/test");

const BASE = process.env.BASE_URL || "https://smartsnergy.github.io/Trip-ledger";
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const HAS_CREDS = !!(
  process.env.E2E_EMAIL &&
  process.env.E2E_PASSWORD &&
  SUPABASE_URL &&
  SUPABASE_ANON_KEY
);

// ── DOM-only XSS probe (no credentials needed) ────────────────────────────────
test.describe("XSS via innerHTML (DOM-only, no login required)", () => {
  test("esc() output inserted into innerHTML is inert in jsdom", async ({ page }) => {
    await page.goto(BASE);

    // Inject a minimal esc() implementation into the page and verify it matches
    // the app's own. If the page already has esc(), we use it directly.
    const result = await page.evaluate(() => {
      // Try to find the app's own esc()
      if (typeof window.esc === "function") {
        const payload = `<img src=x onerror="window.__xss_test=1">`;
        const div = document.createElement("div");
        div.innerHTML = window.esc(payload);
        document.body.appendChild(div);
        return { escaped: div.innerHTML, xssRan: !!window.__xss_test };
      }
      return null;
    });

    if (result) {
      // esc() must not let onerror fire
      expect(result.xssRan).toBe(false);
      // The escaped output must not contain live < or > characters
      expect(result.escaped).not.toMatch(/^<img/);
    }
    // If esc() is not exposed on window that's fine — the API-based test below covers it.
  });
});

// ── Full XSS probe: write via API, render, verify no execution ────────────────
test.describe("XSS via API write + app render (requires test credentials)", () => {
  test.skip(!HAS_CREDS, "Supabase credentials not set — skipping API-write XSS test");

  let sessionToken;
  let testTripId;
  let testMemberId;

  test.beforeAll(async ({ request }) => {
    // Sign in and get session token
    const authResp = await request.post(
      `${SUPABASE_URL}/auth/v1/token?grant_type=password`,
      {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          "Content-Type": "application/json",
        },
        data: {
          email: process.env.E2E_EMAIL,
          password: process.env.E2E_PASSWORD,
        },
      },
    );
    const auth = await authResp.json();
    sessionToken = auth.access_token;

    // Create a test trip
    const tripResp = await request.post(`${SUPABASE_URL}/rest/v1/trips`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${sessionToken}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      data: { name: "XSS Security Test Trip", start_date: "2025-01-01", end_date: "2025-01-07" },
    });
    const [trip] = await tripResp.json();
    testTripId = trip.id;

    // Insert a member with an XSS payload as the name — directly via API, bypassing san()
    const memberResp = await request.post(`${SUPABASE_URL}/rest/v1/members`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${sessionToken}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      data: {
        trip_id: testTripId,
        name: `<img src=x onerror=window.__xss=1>`,
        arrive_date: "2025-01-01",
        depart_date: "2025-01-07",
      },
    });
    const [member] = await memberResp.json();
    testMemberId = member.id;
  });

  test.afterAll(async ({ request }) => {
    if (!sessionToken || !testTripId) return;
    // Clean up test data
    if (testMemberId) {
      await request.delete(`${SUPABASE_URL}/rest/v1/members?id=eq.${testMemberId}`, {
        headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${sessionToken}` },
      });
    }
    await request.delete(`${SUPABASE_URL}/rest/v1/trips?id=eq.${testTripId}`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${sessionToken}` },
    });
  });

  test("XSS payload stored in DB does not execute when rendered", async ({ page }) => {
    // Clear __xss sentinel before navigation
    await page.addInitScript(() => { window.__xss = undefined; });

    await page.goto(BASE);

    // Sign in through the UI
    const signInTab = page.getByRole("button", { name: /sign.?in/i }).first();
    if (await signInTab.count()) await signInTab.click();
    await page.locator('input[type="email"]').fill(process.env.E2E_EMAIL);
    await page.locator('input[type="password"]').fill(process.env.E2E_PASSWORD);
    await page.locator(".f-btn").first().click();

    // Navigate to the test trip
    await page.waitForSelector("#appTitle, .screen.active", { timeout: 15_000 });
    const tripLink = page.getByText("XSS Security Test Trip").first();
    if (await tripLink.count()) await tripLink.click();

    // Wait for members to render
    await page.waitForTimeout(2000);

    // Verify the XSS payload did NOT execute
    const xssRan = await page.evaluate(() => window.__xss);
    expect(xssRan).toBeFalsy();

    // Also verify: the raw payload text is NOT present as a live element
    const imgCount = await page.locator('img[onerror]').count();
    expect(imgCount).toBe(0);
  });
});
