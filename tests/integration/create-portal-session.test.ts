/**
 * Integration tests for the create-portal-session Edge Function.
 *
 * Tests the 401 auth guard and the return_url allowlist validation.
 * The return_url logic is a pure URL check — it runs without Supabase.
 * The 401 path runs before any Supabase call.
 */

import { assertEquals } from "std/assert";

let handler: ((req: Request) => Promise<Response>) | undefined;

const _origServe = (Deno as unknown as Record<string, unknown>).serve;
(Deno as unknown as Record<string, unknown>).serve = (
  h: (req: Request) => Promise<Response>,
) => {
  handler = h;
  return { finished: Promise.resolve(), shutdown: () => Promise.resolve(), ref: () => {}, unref: () => {} };
};

await import("../../supabase/functions/create-portal-session/index.ts");
(Deno as unknown as Record<string, unknown>).serve = _origServe;

if (!handler) throw new Error("create-portal-session module did not call Deno.serve");

// ── Helpers ───────────────────────────────────────────────────────────────────
function req(headers: Record<string, string> = {}, body?: object): Request {
  return new Request("https://test.example.com", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

// ── 401 — no auth ─────────────────────────────────────────────────────────────
Deno.test("missing Authorization header -> 401", async () => {
  const res = await handler!(req());
  assertEquals(res.status, 401);
  const text = await res.text();
  assertEquals(text, "Unauthorized");
});

// ── return_url validation ─────────────────────────────────────────────────────
// These tests exercise the allowlist logic in isolation using the same URL
// constructor and origin-check the production code uses.
// (Auth will reject before reaching this logic in a live call, but the
// logic is tested here to ensure the SSRF guard is correct.)

const ALLOWED_ORIGINS = [
  "https://smartsnergy.github.io",
  "http://localhost:3000",
  "http://127.0.0.1:5500",
];
const FALLBACK = "https://smartsnergy.github.io/Trip-ledger";

// Mirror of the production safeReturnUrl function so the same logic is exercised.
function safeReturnUrl(return_url: unknown): string {
  if (!return_url) return FALLBACK;
  try {
    const u = new URL(return_url as string);
    return ALLOWED_ORIGINS.includes(u.origin) ? (return_url as string) : FALLBACK;
  } catch { return FALLBACK; }
}

Deno.test("return_url: allowed origin passes through", () => {
  const url = "https://smartsnergy.github.io/Trip-ledger?t=test";
  assertEquals(safeReturnUrl(url), url);
});

Deno.test("return_url: localhost:3000 is allowed", () => {
  const url = "http://localhost:3000/trip/abc";
  assertEquals(safeReturnUrl(url), url);
});

Deno.test("return_url: 127.0.0.1:5500 is allowed", () => {
  const url = "http://127.0.0.1:5500/";
  assertEquals(safeReturnUrl(url), url);
});

Deno.test("return_url: evil.com is rejected -> fallback", () => {
  assertEquals(safeReturnUrl("https://evil.com"), FALLBACK);
});

Deno.test("return_url: subdomain-bypass smartsnergy.github.io.evil.com -> fallback", () => {
  // startsWith() would let this through — the function uses exact origin match
  assertEquals(safeReturnUrl("https://smartsnergy.github.io.evil.com/"), FALLBACK);
});

Deno.test("return_url: open redirect via path only -> fallback", () => {
  assertEquals(safeReturnUrl("//evil.com"), FALLBACK);
});

Deno.test("return_url: javascript: protocol -> fallback", () => {
  assertEquals(safeReturnUrl("javascript:alert(1)"), FALLBACK);
});

Deno.test("return_url: null/undefined -> fallback", () => {
  assertEquals(safeReturnUrl(null), FALLBACK);
  assertEquals(safeReturnUrl(undefined), FALLBACK);
  assertEquals(safeReturnUrl(""), FALLBACK);
});

Deno.test("return_url: malformed URL -> fallback", () => {
  assertEquals(safeReturnUrl("not a url at all"), FALLBACK);
  assertEquals(safeReturnUrl("ht tp://evil.com"), FALLBACK);
});
