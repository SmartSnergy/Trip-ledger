// Supabase Edge Function: stripe-webhook
// Handles Stripe events and keeps the subscriptions table in sync.
//
// Required secrets (set via: supabase secrets set KEY=value):
//   STRIPE_SECRET_KEY       — from Stripe Dashboard → Developers → API keys
//   STRIPE_WEBHOOK_SECRET   — from Stripe Dashboard → Webhooks → signing secret
//   SUPABASE_URL            — auto-injected by Supabase
//   SUPABASE_SERVICE_ROLE_KEY — auto-injected by Supabase

import Stripe from "npm:stripe@14";
import { createClient } from "npm:@supabase/supabase-js@2";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!);
const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

// Throws on DB error so the outer catch returns 500 and Stripe retries the event.
async function dbWrite(promise: Promise<{ error: unknown }>): Promise<void> {
  const { error } = await promise;
  if (error) throw error;
}

Deno.serve(async (req) => {
  const signature = req.headers.get("stripe-signature");
  if (!signature) return new Response("Missing signature", { status: 400 });

  const body = await req.text();
  let event: Stripe.Event;

  try {
    event = await stripe.webhooks.constructEventAsync(
      body,
      signature,
      Deno.env.get("STRIPE_WEBHOOK_SECRET")!,
    );
  } catch (err) {
    console.error("Webhook signature verification failed:", err);
    return new Response("Bad signature", { status: 400 });
  }

  console.log("Stripe event:", event.type);

  // Volume alert: warn if same event type fires >20 times in a minute within this instance.
  // shortcut: resets on cold start; good enough to catch Stripe retry storms.
  const bucket = `evt:${event.type}:${Math.floor(Date.now() / 60000)}`;
  const g = globalThis as Record<string, number>;
  g[bucket] = (g[bucket] || 0) + 1;
  if (g[bucket] > 20) console.warn(`HIGH VOLUME: ${event.type} x${g[bucket]} this minute`);

  try {
    switch (event.type) {

      // ── Pass or top-up purchased (one-time payment) ───────────────────────
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        const userId = session.client_reference_id;
        if (!userId) { console.warn("No client_reference_id"); break; }
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) {
          console.warn("Invalid client_reference_id format"); break;
        }
        if (session.payment_status !== "paid") { console.warn("Skipping unpaid session"); break; }

        const { data: au } = await supabase.auth.admin.getUserById(userId);
        const payerEmail = (session.customer_details?.email || "").toLowerCase();
        if (!au?.user || (payerEmail && au.user.email?.toLowerCase() !== payerEmail)) {
          console.warn("client_reference_id/email mismatch"); break;
        }

        const { plan_id, trip_id } = session.metadata ?? {};
        if (!plan_id) { console.warn("No plan_id in metadata"); break; }

        // Annual subscription: handled by invoice.paid below
        if (session.mode === "subscription") break;

        // Load plan from DB (source of truth)
        const { data: plan } = await supabase.from("plans").select("*").eq("id", plan_id).single();
        if (!plan) { console.warn("Plan not found:", plan_id); break; }

        if (plan.kind === "topup") {
          // Add scans to the active trip entitlement
          const { data: ent } = await supabase.from("entitlements")
            .select("id, scans_cap").eq("user_id", userId).eq("trip_id", trip_id).eq("status", "active")
            .gt("expires_at", new Date().toISOString()).order("expires_at", { ascending: false }).limit(1).single();
          if (ent) {
            await dbWrite(supabase.from("entitlements")
              .update({ scans_cap: ent.scans_cap + plan.scan_cap }).eq("id", ent.id) as unknown as Promise<{ error: unknown }>);
          }
        } else if (plan.kind === "pass") {
          const expiresAt = new Date(Date.now() + (plan.duration_days || 30) * 86400_000).toISOString();
          await dbWrite(supabase.from("entitlements").insert({
            user_id: userId,
            trip_id: trip_id || null,
            plan_id,
            scans_cap: plan.scan_cap,
            scans_used: 0,
            expires_at: expiresAt,
            stripe_ref: session.id,
          }) as unknown as Promise<{ error: unknown }>);
        }
        break;
      }

      // ── Annual subscription: initial + renewals ───────────────────────────
      case "invoice.paid": {
        const invoice = event.data.object as Stripe.Invoice;
        const subId = invoice.subscription as string;
        if (!subId) break;

        const stripeSub = await stripe.subscriptions.retrieve(subId);
        const userId = stripeSub.metadata?.user_id;
        if (!userId) { console.warn("No user_id in subscription metadata"); break; }

        const expiresAt = new Date(stripeSub.current_period_end * 1000).toISOString();

        // Expire any previous annual entitlement, then create a fresh one for this period
        await supabase.from("entitlements")
          .update({ status: "expired" }).eq("user_id", userId).eq("plan_id", "annual").eq("status", "active");

        await dbWrite(supabase.from("entitlements").insert({
          user_id: userId,
          trip_id: null,
          plan_id: "annual",
          scans_cap: 1000,
          scans_used: 0,
          expires_at: expiresAt,
          stripe_ref: subId,
        }) as unknown as Promise<{ error: unknown }>);
        break;
      }

      // ── Annual subscription cancelled ─────────────────────────────────────
      case "customer.subscription.deleted": {
        const sub = event.data.object as Stripe.Subscription;
        await supabase.from("entitlements")
          .update({ status: "canceled" }).eq("stripe_ref", sub.id).eq("status", "active");
        break;
      }

      // ── Refund issued ─────────────────────────────────────────────────────
      case "charge.refunded": {
        const charge = event.data.object as Stripe.Charge;
        const sessionId = charge.metadata?.checkout_session_id;
        if (sessionId) {
          await supabase.from("entitlements")
            .update({ status: "refunded" }).eq("stripe_ref", sessionId);
        }
        break;
      }

      default:
        console.log("Unhandled event:", event.type);
    }
  } catch (err) {
    console.error("Handler error:", err);
    return new Response("Internal error", { status: 500 });
  }

  return new Response("ok", { status: 200 });
});
