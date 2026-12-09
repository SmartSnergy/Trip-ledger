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

function planFromSub(sub: Stripe.Subscription): string {
  return sub.items.data[0].price.recurring?.interval === "month" ? "monthly" : "yearly";
}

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
      // ── User completed checkout ────────────────────────────────────────────
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        const userId = session.client_reference_id;
        if (!userId) { console.warn("No client_reference_id on session"); break; }
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) {
          console.warn("Invalid client_reference_id format:", userId); break;
        }
        // M1: reject unpaid sessions (e.g. SEPA delayed payment)
        if (session.payment_status !== "paid") { console.warn("Skipping unpaid session", session.id); break; }
        // M1: verify the paying email matches the account to prevent ID tampering
        const { data: au } = await supabase.auth.admin.getUserById(userId);
        const payerEmail = (session.customer_details?.email || "").toLowerCase();
        if (!au?.user || (payerEmail && au.user.email?.toLowerCase() !== payerEmail)) {
          console.warn("client_reference_id/email mismatch", session.id); break;
        }

        const subscriptionId = session.subscription as string;
        const customerId = session.customer as string;
        const sub = await stripe.subscriptions.retrieve(subscriptionId);
        const periodEnd = new Date(sub.current_period_end * 1000).toISOString();

        await dbWrite(supabase.from("subscriptions").upsert({
          user_id:                userId,
          status:                 "active",
          stripe_customer_id:     customerId,
          stripe_subscription_id: subscriptionId,
          plan:                   planFromSub(sub),
          current_period_end:     periodEnd,
        }, { onConflict: "user_id" }) as unknown as Promise<{ error: unknown }>);
        break;
      }

      // ── Renewal paid ──────────────────────────────────────────────────────
      case "invoice.payment_succeeded": {
        const invoice = event.data.object as Stripe.Invoice;
        if (invoice.billing_reason === "subscription_create") break; // already handled above
        const subId = invoice.subscription as string;
        if (!subId) break;

        const sub = await stripe.subscriptions.retrieve(subId);
        const periodEnd = new Date(sub.current_period_end * 1000).toISOString();

        await dbWrite(supabase.from("subscriptions")
          .update({ status: "active", plan: planFromSub(sub), current_period_end: periodEnd })
          .eq("stripe_subscription_id", subId) as unknown as Promise<{ error: unknown }>);
        break;
      }

      // ── Payment failed ────────────────────────────────────────────────────
      case "invoice.payment_failed": {
        const invoice = event.data.object as Stripe.Invoice;
        const subId = invoice.subscription as string;
        if (!subId) break;

        await dbWrite(supabase.from("subscriptions")
          .update({ status: "expired" })
          .eq("stripe_subscription_id", subId) as unknown as Promise<{ error: unknown }>);
        break;
      }

      // ── Subscription cancelled ────────────────────────────────────────────
      case "customer.subscription.deleted": {
        const sub = event.data.object as Stripe.Subscription;
        await dbWrite(supabase.from("subscriptions")
          .update({ status: "cancelled" })
          .eq("stripe_subscription_id", sub.id) as unknown as Promise<{ error: unknown }>);
        break;
      }

      // ── Subscription updated (plan change, etc.) ──────────────────────────
      case "customer.subscription.updated": {
        const sub = event.data.object as Stripe.Subscription;
        const periodEnd = new Date(sub.current_period_end * 1000).toISOString();

        await dbWrite(supabase.from("subscriptions")
          .update({
            status:             sub.status === "active" ? "active" : "expired",
            plan:               planFromSub(sub),
            current_period_end: periodEnd,
          })
          .eq("stripe_subscription_id", sub.id) as unknown as Promise<{ error: unknown }>);
        break;
      }

      default:
        console.log("Unhandled event type:", event.type);
    }
  } catch (err) {
    console.error("Handler error:", err);
    return new Response("Internal error", { status: 500 });
  }

  return new Response("ok", { status: 200 });
});
