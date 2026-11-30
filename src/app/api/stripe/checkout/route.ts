import { NextRequest, NextResponse } from "next/server";
import { hasAppAccess } from "@/lib/auth/app-access";
import { getStripe, planFromPriceId } from "@/lib/stripe/config";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/server";

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3002";

/**
 * POST /api/stripe/checkout
 *
 * Creates a Stripe Checkout Session for subscription upgrade.
 * Requires authenticated user.
 */
export async function POST(request: NextRequest) {
  try {
    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    // Membership gate (app-access.ts): this route reads the session itself,
    // and on the marketing host /api/* skips the proxy, so it checks here.
    if (!user || !hasAppAccess(user)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { priceId } = await request.json();

    if (!priceId) {
      return NextResponse.json(
        { error: "Price ID is required" },
        { status: 400 }
      );
    }
    // Only prices in our plan map may start a checkout. Any recurring price
    // in the Stripe account would otherwise reach the webhook, which grants
    // nothing for an unmapped price — so this is the door, that is the lock.
    if (typeof priceId !== "string" || !planFromPriceId(priceId)) {
      return NextResponse.json({ error: "Unknown price" }, { status: 400 });
    }

    // Get or create Stripe customer
    const service = createServiceClient();

    const { data: sub } = await service
      .from("subscriptions")
      .select("stripe_customer_id")
      .eq("user_id", user.id)
      .single();

    let customerId = sub?.stripe_customer_id ?? undefined;

    if (!customerId) {
      // Create Stripe customer
      const customer = await getStripe().customers.create({
        email: user.email,
        metadata: { supabase_user_id: user.id },
      });
      customerId = customer.id;

      // Store customer ID
      await service
        .from("subscriptions")
        .update({
          stripe_customer_id: customerId,
          updated_at: new Date().toISOString(),
        })
        .eq("user_id", user.id);
    }

    // Create Checkout Session
    const session = await getStripe().checkout.sessions.create({
      customer: customerId,
      mode: "subscription",
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${APP_URL}/account?tab=billing&checkout=success`,
      cancel_url: `${APP_URL}/account?tab=billing&checkout=canceled`,
      metadata: { supabase_user_id: user.id },
      subscription_data: {
        metadata: { supabase_user_id: user.id },
      },
    });

    return NextResponse.json({ url: session.url });
  } catch (err) {
    console.error("Stripe checkout error:", err);
    return NextResponse.json(
      { error: "Failed to create checkout session" },
      { status: 500 }
    );
  }
}
