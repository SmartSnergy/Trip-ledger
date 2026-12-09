// Tribu — create-checkout Edge Function
// Creates a Stripe Checkout Session for a plan purchase.
// Required secrets: STRIPE_SECRET_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY

import Stripe from "npm:stripe@14";
import { createClient } from "npm:@supabase/supabase-js@2";

const ALLOWED_ORIGINS = ["https://smartsnergy.github.io"];

function corsHeaders(origin: string | null) {
  const allowed = origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Vary": "Origin",
  };
}

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!);

Deno.serve(async (req) => {
  const origin = req.headers.get("Origin");
  const ch = corsHeaders(origin);
  if (req.method === "OPTIONS") return new Response("ok", { headers: ch });

  const auth = req.headers.get("Authorization");
  if (!auth) return new Response("Unauthorized", { status: 401, headers: ch });

  try {
    const sbUser = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
    const { data: { user } } = await sbUser.auth.getUser();
    if (!user) return new Response("Unauthorized", { status: 401, headers: ch });

    const sbAdmin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { plan_id, trip_id, success_url, cancel_url } = await req.json();

    if (!plan_id) return new Response(JSON.stringify({ error: "plan_id required" }), { status: 400, headers: { ...ch, "Content-Type": "application/json" } });

    // Load plan from DB (source of truth — not client-supplied price)
    const { data: plan, error: planErr } = await sbAdmin.from("plans").select("*").eq("id", plan_id).eq("active", true).single();
    if (planErr || !plan) return new Response(JSON.stringify({ error: "Invalid plan" }), { status: 400, headers: { ...ch, "Content-Type": "application/json" } });

    // For pass/topup, verify the caller is the trip organizer
    if ((plan.kind === "pass" || plan.kind === "topup") && trip_id) {
      const { data: trip } = await sbAdmin.from("trips").select("user_id").eq("id", trip_id).single();
      if (!trip || trip.user_id !== user.id) {
        return new Response(JSON.stringify({ error: "Not trip organizer" }), { status: 403, headers: { ...ch, "Content-Type": "application/json" } });
      }

      // For topup: verify there is an active trip entitlement to top up
      if (plan.kind === "topup") {
        const { data: activeEnt } = await sbAdmin.from("entitlements")
          .select("id").eq("user_id", user.id).eq("trip_id", trip_id).eq("status", "active")
          .gt("expires_at", new Date().toISOString()).single();
        if (!activeEnt) {
          return new Response(JSON.stringify({ error: "No active entitlement to top up for this trip" }), { status: 400, headers: { ...ch, "Content-Type": "application/json" } });
        }
      }
    }

    const returnBase = success_url?.startsWith("https://smartsnergy.github.io") ? success_url : ALLOWED_ORIGINS[0];
    const cancelBase = cancel_url?.startsWith("https://smartsnergy.github.io") ? cancel_url : ALLOWED_ORIGINS[0];

    // Annual plan → subscription mode (uses pre-configured Stripe price)
    if (plan.kind === "annual") {
      if (!plan.stripe_price_id) return new Response(JSON.stringify({ error: "Annual plan not configured with Stripe price yet" }), { status: 503, headers: { ...ch, "Content-Type": "application/json" } });

      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        customer_email: user.email,
        line_items: [{ price: plan.stripe_price_id, quantity: 1 }],
        metadata: { user_id: user.id, plan_id },
        subscription_data: { metadata: { user_id: user.id } },
        client_reference_id: user.id,
        success_url: `${returnBase}?checkout=success&plan=${plan_id}`,
        cancel_url: `${cancelBase}?checkout=cancel`,
      });
      return new Response(JSON.stringify({ url: session.url }), { headers: { ...ch, "Content-Type": "application/json" } });
    }

    // Pass / topup → one-time payment (price from DB, not Stripe catalog)
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer_email: user.email,
      line_items: [{
        price_data: {
          currency: "eur",
          unit_amount: plan.price_cents,
          product_data: { name: planLabel(plan) },
        },
        quantity: 1,
      }],
      metadata: { user_id: user.id, plan_id, trip_id: trip_id || "" },
      client_reference_id: user.id,
      payment_intent_data: { metadata: { user_id: user.id, plan_id, trip_id: trip_id || "" } },
      success_url: `${returnBase}?checkout=success&plan=${plan_id}&trip=${trip_id || ""}`,
      cancel_url: `${cancelBase}?checkout=cancel`,
    });

    return new Response(JSON.stringify({ url: session.url }), { headers: { ...ch, "Content-Type": "application/json" } });
  } catch (err) {
    console.error("create-checkout error:", err);
    return new Response(JSON.stringify({ error: "Internal error" }), { status: 500, headers: { ...ch, "Content-Type": "application/json" } });
  }
});

function planLabel(plan: { id: string; scan_cap: number; price_cents: number }): string {
  const euros = (plan.price_cents / 100).toFixed(0);
  if (plan.id === "topup_50") return `Tribu Top-up (+${plan.scan_cap} scans)`;
  return `Tribu Trip Pass — ${plan.scan_cap} scans (€${euros})`;
}
