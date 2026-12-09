// Supabase Edge Function: create-portal-session
// Returns a Stripe Customer Portal URL so users can manage/cancel their subscription.
//
// Required secrets:
//   STRIPE_SECRET_KEY         — Stripe secret key
//   SUPABASE_URL              — auto-injected
//   SUPABASE_ANON_KEY         — auto-injected
//   SUPABASE_SERVICE_ROLE_KEY — auto-injected

import Stripe from "npm:stripe@14";
import { createClient } from "npm:@supabase/supabase-js@2";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!);

Deno.serve(async (req) => {
  // Verify the caller is an authenticated Supabase user
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return new Response("Unauthorized", { status: 401 });

  const supabaseUser = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: authHeader } } },
  );
  const { data: { user }, error: authErr } = await supabaseUser.auth.getUser();
  if (authErr || !user) return new Response("Unauthorized", { status: 401 });

  // Look up their Stripe customer ID
  const supabaseAdmin = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );
  const { data: sub } = await supabaseAdmin
    .from("subscriptions")
    .select("stripe_customer_id")
    .eq("user_id", user.id)
    .single();

  if (!sub?.stripe_customer_id) {
    return new Response(
      JSON.stringify({ error: "No active subscription found." }),
      { status: 404, headers: { "Content-Type": "application/json" } },
    );
  }

  const { return_url } = await req.json().catch(() => ({}));

  const ALLOWED_RETURN_ORIGINS = [
    "https://smartsnergy.github.io",
  ];
  const safeReturnUrl = (() => {
    if (!return_url) return "https://smartsnergy.github.io/Trip-ledger";
    try {
      const u = new URL(return_url);
      // Exact origin match — startsWith() would allow "https://smartsnergy.github.io.evil.com".
      return ALLOWED_RETURN_ORIGINS.includes(u.origin) ? return_url : "https://smartsnergy.github.io/Trip-ledger";
    } catch { return "https://smartsnergy.github.io/Trip-ledger"; }
  })();

  const session = await stripe.billingPortal.sessions.create({
    customer: sub.stripe_customer_id,
    return_url: safeReturnUrl,
  });

  return new Response(
    JSON.stringify({ url: session.url }),
    { headers: { "Content-Type": "application/json" } },
  );
});
