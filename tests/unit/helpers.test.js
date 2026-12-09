const { loadAppHelpers, loadItemsSum, loadDateHelpers } = require("./load-helpers");

const { errMsg, esc, san, sanNum, sanDate, sanEmail } = loadAppHelpers();
const itemsSum = loadItemsSum();
const { dateDiffNights, simplifyDebts, memberName } = loadDateHelpers();

const XSS = [
  `<script>alert(1)</script>`,
  `<img src=x onerror="alert(1)">`,
  `"><svg onload=alert(1)>`,
  `' onmouseover='alert(1)`,
  `javascript:alert(1)`,
];
const SQL = [`'; DROP TABLE trips; --`, `1' OR '1'='1`, `admin'--`];

// ── esc ─────────────────────────────────────────────────────────────────────
describe("esc", () => {
  test("escapes all five HTML-significant characters", () => {
    expect(esc(`& < > " '`)).toBe("&amp; &lt; &gt; &quot; &#39;");
  });
  test("leaves plain text untouched", () => {
    expect(esc("Portugal 2025")).toBe("Portugal 2025");
  });
  test("null / undefined -> empty string", () => {
    expect(esc(null)).toBe("");
    expect(esc(undefined)).toBe("");
  });
  test("empty string -> empty string", () => {
    expect(esc("")).toBe("");
  });
  test("coerces non-strings", () => {
    expect(esc(0)).toBe("0");
    expect(esc(42.5)).toBe("42.5");
    expect(esc(false)).toBe("false");
    expect(esc(NaN)).toBe("NaN");
  });
  test("& is escaped first so entities are not double-decoded", () => {
    expect(esc("&lt;")).toBe("&amp;lt;");
  });
  test.each(XSS)("XSS payload has no live markup: %s", (payload) => {
    const out = esc(payload);
    expect(out).not.toMatch(/[<>"']/);
    // Rendered via innerHTML it must come back as the literal text
    const div = document.createElement("div");
    div.innerHTML = out;
    expect(div.textContent).toBe(payload);
    expect(div.children.length).toBe(0);
  });
  test("safe inside an attribute value", () => {
    const div = document.createElement("div");
    div.innerHTML = `<input value="${esc(`" autofocus onfocus="alert(1)`)}">`;
    const input = div.querySelector("input");
    expect(input.getAttribute("onfocus")).toBeNull();
    expect(input.value).toBe(`" autofocus onfocus="alert(1)`);
  });
  test("oversized input is handled", () => {
    expect(esc("<".repeat(100_000))).toHaveLength(400_000);
  });
});

// ── san ─────────────────────────────────────────────────────────────────────
describe("san", () => {
  test("trims whitespace", () => {
    expect(san("  hello  ")).toBe("hello");
  });
  test("null / undefined -> empty string", () => {
    expect(san(null)).toBe("");
    expect(san(undefined)).toBe("");
  });
  test("empty and whitespace-only -> empty string", () => {
    expect(san("")).toBe("");
    expect(san("   \n\t ")).toBe("");
  });
  test("default max length is 500", () => {
    expect(san("a".repeat(501))).toHaveLength(500);
    expect(san("a".repeat(500))).toHaveLength(500);
    expect(san("a".repeat(499))).toHaveLength(499);
  });
  test("custom max length (as used for trip names = 100)", () => {
    expect(san("x".repeat(5000), 100)).toHaveLength(100);
    expect(san("abc", 0)).toBe("");
  });
  test("truncates AFTER trimming", () => {
    expect(san("   abcdef", 3)).toBe("abc");
  });
  test("strips null bytes and control chars", () => {
    expect(san("a\x00b\x01c\x08d\x0Be\x0Cf\x1Fg")).toBe("abcdefg");
  });
  test("keeps tab, newline and carriage return in the middle", () => {
    expect(san("a\tb\nc\rd")).toBe("a\tb\nc\rd");
  });
  test("coerces numbers", () => {
    expect(san(123)).toBe("123");
    expect(san(0)).toBe("0");
  });
  test.each(XSS)("does NOT escape HTML (esc() is the output guard): %s", (payload) => {
    expect(san(payload)).toBe(payload.trim());
  });
  test.each(SQL)("passes SQL strings through unchanged (Supabase client is parameterised): %s", (s) => {
    expect(san(s)).toBe(s);
  });
  test("oversized 1MB input is capped", () => {
    expect(san("z".repeat(1_000_000))).toHaveLength(500);
  });
});

// ── sanNum ──────────────────────────────────────────────────────────────────
describe("sanNum", () => {
  test("parses numbers and numeric strings", () => {
    expect(sanNum(12.5)).toBe(12.5);
    expect(sanNum("12.5")).toBe(12.5);
  });
  test("rounds to 2 decimals", () => {
    expect(sanNum(1.005 * 1000 / 1000)).toBeCloseTo(1, 2);
    expect(sanNum(3.14159)).toBe(3.14);
    expect(sanNum(2.675)).toBe(2.68);
  });
  test("default clamp is [0, 1_000_000]", () => {
    expect(sanNum(-5)).toBe(0);
    expect(sanNum(2_000_000)).toBe(1_000_000);
    expect(sanNum(0)).toBe(0);
    expect(sanNum(1_000_000)).toBe(1_000_000);
  });
  test("custom bounds (negative discounts allowed for line items)", () => {
    expect(sanNum(-0.36, { min: -10_000, max: 10_000 })).toBe(-0.36);
    expect(sanNum(-20_000, { min: -10_000, max: 10_000 })).toBe(-10_000);
    expect(sanNum(0.001, { min: 0.01 })).toBe(0.01);
  });
  test("NaN, Infinity and non-numeric -> null", () => {
    expect(sanNum(NaN)).toBeNull();
    expect(sanNum(Infinity)).toBeNull();
    expect(sanNum(-Infinity)).toBeNull();
    expect(sanNum("abc")).toBeNull();
    expect(sanNum(undefined)).toBeNull();
    expect(sanNum({})).toBeNull();
    expect(sanNum("1e400")).toBeNull();
  });
  test("Number() coercion quirks: null/''/[] become 0", () => {
    expect(sanNum(null)).toBe(0);
    expect(sanNum("")).toBe(0);
    expect(sanNum("   ")).toBe(0);
    expect(sanNum([])).toBe(0);
  });
  test("hex and exponent strings are accepted by Number()", () => {
    expect(sanNum("0x10")).toBe(16);
    expect(sanNum("1e3")).toBe(1000);
  });
  test.each([...SQL, ...XSS])("attack string -> null: %s", (s) => {
    expect(sanNum(s)).toBeNull();
  });
});

// ── sanDate ─────────────────────────────────────────────────────────────────
describe("sanDate", () => {
  test("valid YYYY-MM-DD returned unchanged", () => {
    expect(sanDate("2025-06-15")).toBe("2025-06-15");
    expect(sanDate("2024-02-29")).toBe("2024-02-29");
  });
  test("empty / null / undefined -> null", () => {
    expect(sanDate("")).toBeNull();
    expect(sanDate(null)).toBeNull();
    expect(sanDate(undefined)).toBeNull();
  });
  test("wrong formats -> null", () => {
    expect(sanDate("15/06/2025")).toBeNull();
    expect(sanDate("2025-6-15")).toBeNull();
    expect(sanDate("2025-06-15T00:00:00Z")).toBeNull();
    expect(sanDate(" 2025-06-15")).toBeNull();
    expect(sanDate("20250615")).toBeNull();
  });
  test("impossible month/day -> null", () => {
    expect(sanDate("2025-13-01")).toBeNull();
    expect(sanDate("2025-00-10")).toBeNull();
    expect(sanDate("2025-01-32")).toBeNull();
  });
  test("rejects dates that JS Date would silently roll over (Feb 30, non-leap Feb 29, Apr 31)", () => {
    expect(sanDate("2025-02-30")).toBeNull();
    expect(sanDate("2025-04-31")).toBeNull();
    expect(sanDate("2025-02-29")).toBeNull();
  });
  test.each([...SQL, ...XSS, "2025-06-15'; DROP TABLE trips;--"])("attack string -> null: %s", (s) => {
    expect(sanDate(s)).toBeNull();
  });
  test("oversized input -> null", () => {
    expect(sanDate("2025-06-15".repeat(10_000))).toBeNull();
  });
});

// ── sanEmail ────────────────────────────────────────────────────────────────
describe("sanEmail", () => {
  test("valid email returned (trimmed)", () => {
    expect(sanEmail("a@b.co")).toBe("a@b.co");
    expect(sanEmail("  user.name+tag@example.com  ")).toBe("user.name+tag@example.com");
  });
  test("empty / null / undefined -> null", () => {
    expect(sanEmail("")).toBeNull();
    expect(sanEmail(null)).toBeNull();
    expect(sanEmail(undefined)).toBeNull();
  });
  test("malformed -> null", () => {
    expect(sanEmail("plainaddress")).toBeNull();
    expect(sanEmail("@example.com")).toBeNull();
    expect(sanEmail("user@")).toBeNull();
    expect(sanEmail("user@domain")).toBeNull();
    expect(sanEmail("us er@example.com")).toBeNull();
    expect(sanEmail("a@@b.com")).toBeNull();
  });
  test("control chars are stripped before validation", () => {
    expect(sanEmail("a\x00@b.com")).toBe("a@b.com");
  });
  test("capped at 254 chars before validation", () => {
    const long = "a".repeat(250) + "@example.com"; // 262 chars -> truncated, loses the TLD
    expect(sanEmail(long)).toBeNull();
    const ok = "a".repeat(240) + "@example.com"; // 252 chars
    expect(sanEmail(ok)).toBe(ok);
  });
  test("XSS payloads containing spaces are rejected", () => {
    expect(sanEmail(`"><img src=x onerror=alert(1)>@x.com`)).toBeNull();
    expect(sanEmail(`<svg onload=alert(1)>@x.com`)).toBeNull();
  });
  test("loose regex accepts angle brackets without spaces — output must still go through esc()", () => {
    // Documents a limitation: sanEmail is a shape check, not an HTML guard.
    expect(sanEmail("<b>@x.com")).toBe("<b>@x.com");
  });
  test.each(SQL)("SQL strings without @ -> null: %s", (s) => {
    expect(sanEmail(s)).toBeNull();
  });
});

// ── errMsg ──────────────────────────────────────────────────────────────────
describe("errMsg", () => {
  const FALLBACK = "Unknown error — please try again.";
  test("Error instance -> message", () => {
    expect(errMsg(new Error("boom"))).toBe("boom");
  });
  test("Supabase-style error object -> message", () => {
    expect(errMsg({ message: "JWT expired", code: "PGRST301" })).toBe("JWT expired");
  });
  test("string -> itself", () => {
    expect(errMsg("network down")).toBe("network down");
  });
  test("null / undefined / empty -> fallback", () => {
    expect(errMsg(null)).toBe(FALLBACK);
    expect(errMsg(undefined)).toBe(FALLBACK);
    expect(errMsg("")).toBe(FALLBACK);
    expect(errMsg({ message: "" })).toBe(FALLBACK);
  });
  test("non-error values -> fallback", () => {
    expect(errMsg(42)).toBe(FALLBACK);
    expect(errMsg({})).toBe(FALLBACK);
    expect(errMsg(NaN)).toBe(FALLBACK);
    expect(errMsg(new Event("error"))).toBe(FALLBACK);
  });
  test("does not escape — callers rendering into innerHTML must esc() it", () => {
    expect(errMsg(new Error("<img src=x onerror=alert(1)>"))).toBe("<img src=x onerror=alert(1)>");
  });
});

// ── dateDiffNights ───────────────────────────────────────────────────────────
describe("dateDiffNights", () => {
  test("same day -> 0", () => {
    expect(dateDiffNights("2025-06-01", "2025-06-01")).toBe(0);
  });
  test("adjacent days -> 1", () => {
    expect(dateDiffNights("2025-06-01", "2025-06-02")).toBe(1);
  });
  test("across month boundary", () => {
    expect(dateDiffNights("2025-01-30", "2025-02-02")).toBe(3);
  });
  test("across year boundary", () => {
    expect(dateDiffNights("2024-12-29", "2025-01-02")).toBe(4);
  });
  test("leap-year Feb 28 to Mar 1", () => {
    expect(dateDiffNights("2024-02-28", "2024-03-01")).toBe(2);
  });
  test("reversed dates -> 0 (Math.max clamp)", () => {
    expect(dateDiffNights("2025-06-05", "2025-06-01")).toBe(0);
  });
  test("null/undefined inputs -> 0", () => {
    expect(dateDiffNights(null, "2025-06-01")).toBe(0);
    expect(dateDiffNights("2025-06-01", null)).toBe(0);
    expect(dateDiffNights(null, null)).toBe(0);
  });
  test("7-night trip", () => {
    expect(dateDiffNights("2025-06-01", "2025-06-08")).toBe(7);
  });
});

// ── simplifyDebts ────────────────────────────────────────────────────────────
describe("simplifyDebts", () => {
  test("empty net -> no payments", () => {
    expect(simplifyDebts({ alice: 0, bob: 0 })).toEqual([]);
  });
  test("simple two-person debt", () => {
    // alice owed €10, bob owes €10 → bob pays alice €10
    const payments = simplifyDebts({ alice: 10, bob: -10 });
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ from: "bob", to: "alice", amount: 10 });
  });
  test("three-person: net-zero result", () => {
    // alice: +20, bob: -15, carol: -5
    const net = { alice: 20, bob: -15, carol: -5 };
    const payments = simplifyDebts(net);
    // All debts must be settled — recalculate the resulting balances
    const result = { alice: 20, bob: -15, carol: -5 };
    payments.forEach(({ from, to, amount }) => {
      result[from] += amount;
      result[to] -= amount;
    });
    Object.values(result).forEach((v) => expect(Math.abs(v)).toBeLessThan(0.01));
  });
  test("minimises number of transactions (greedy pairing)", () => {
    // 4 people where naive approach creates more transactions
    const net = { a: 15, b: -5, c: -5, d: -5 };
    const payments = simplifyDebts(net);
    // Greedy produces at most 3 transactions (one creditor, three debtors)
    expect(payments.length).toBeLessThanOrEqual(3);
  });
  test("noise below 0.005 is ignored", () => {
    // Floating-point noise from allocation calculations
    expect(simplifyDebts({ alice: 0.004, bob: -0.004 })).toEqual([]);
  });
  test("correct payment direction: debtor pays creditor", () => {
    const [p] = simplifyDebts({ creditor: 50, debtor: -50 });
    expect(p.from).toBe("debtor");
    expect(p.to).toBe("creditor");
    expect(p.amount).toBeCloseTo(50);
  });
});

// ── memberName ───────────────────────────────────────────────────────────────
describe("memberName", () => {
  // memberName reads from MEMBERS global — inject it via the closure
  test("returns name for known id", () => {
    const { memberNameWith } = loadDateHelpers();
    expect(memberNameWith([{ id: "u1", name: "Alice" }, { id: "u2", name: "Bob" }])("u1")).toBe("Alice");
  });
  test("unknown id -> null", () => {
    const { memberNameWith } = loadDateHelpers();
    expect(memberNameWith([{ id: "u1", name: "Alice" }])("u99")).toBeNull();
  });
  test("empty members list -> null", () => {
    const { memberNameWith } = loadDateHelpers();
    expect(memberNameWith([])("u1")).toBeNull();
  });
});

// ── itemsSum (parse-receipt Edge Function) ──────────────────────────────────
describe("itemsSum", () => {
  test("sums qty × price", () => {
    expect(itemsSum([{ qty: 2, price: 3.29 }, { qty: 1, price: 1.49 }])).toBe(8.07);
  });
  test("empty list -> 0", () => {
    expect(itemsSum([])).toBe(0);
  });
  test("missing / zero qty defaults to 1", () => {
    expect(itemsSum([{ price: 2.5 }])).toBe(2.5);
    expect(itemsSum([{ qty: 0, price: 2.5 }])).toBe(2.5);
    expect(itemsSum([{ qty: null, price: 2.5 }])).toBe(2.5);
  });
  test("negative discount lines reduce the total", () => {
    expect(itemsSum([{ qty: 1, price: 5 }, { qty: 1, price: -0.36 }])).toBe(4.64);
  });
  test("rounds floating point noise to cents", () => {
    expect(itemsSum([{ qty: 1, price: 0.1 }, { qty: 1, price: 0.2 }])).toBe(0.3);
  });
  test("NaN / Infinity prices propagate (no guard in the function)", () => {
    expect(itemsSum([{ qty: 1, price: NaN }])).toBeNaN();
    expect(itemsSum([{ qty: 1, price: Infinity }])).toBe(Infinity);
  });
  test("string prices are coerced by multiplication", () => {
    expect(itemsSum([{ qty: 2, price: "1.50" }])).toBe(3);
  });
  test("large receipt (10k lines)", () => {
    const items = Array.from({ length: 10_000 }, () => ({ qty: 1, price: 0.01 }));
    expect(itemsSum(items)).toBe(100);
  });
  test("null input throws (caller passes `parsed.items || []`)", () => {
    expect(() => itemsSum(null)).toThrow();
  });
});
