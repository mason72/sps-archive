import { NextRequest, NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";
import { getPresignedDownloadUrl } from "@/lib/r2/client";
import type { Branding } from "@/types/user-profile";
import { DEFAULT_BRANDING } from "@/types/user-profile";
import { normalizeAlertEmail } from "@/lib/email/deliveries";

interface ProfileRow {
  user_id: string;
  display_name: string | null;
  business_name: string | null;
  bio: string | null;
  logo_url: string | null;
  website: string | null;
  phone: string | null;
  location: string | null;
  branding: Record<string, unknown>;
  gallery_defaults: Record<string, unknown>;
  alert_email: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * GET /api/account
 * Fetch the authenticated user's profile.
 * Auto-creates profile if it doesn't exist yet.
 */
export async function GET() {
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;

    // Try to fetch existing profile
    const profileResult = await supabase
      .from("user_profiles")
      .select("*")
      .eq("user_id", user!.id)
      .single() as { data: ProfileRow | null; error: unknown };

    let profile = profileResult.data;

    // Auto-create if not found (handles users created before the trigger)
    if (profileResult.error || !profile) {
      const { data: newProfile, error: insertError } = await supabase
        .from("user_profiles")
        .upsert({ user_id: user!.id })
        .select()
        .single() as { data: ProfileRow | null; error: unknown };

      if (insertError) throw insertError;
      profile = newProfile;
    }

    if (!profile) {
      return NextResponse.json({ error: "Failed to create profile" }, { status: 500 });
    }

    const branding: Branding = {
      ...DEFAULT_BRANDING,
      ...(profile.branding as Partial<Branding> || {}),
    };

    return NextResponse.json({
      profile: {
        userId: profile.user_id,
        email: user!.email,
        displayName: profile.display_name,
        businessName: profile.business_name,
        bio: profile.bio,
        logoUrl: profile.logo_url
          ? profile.logo_url.startsWith(`branding/${user!.id}/`)
            ? await getPresignedDownloadUrl(profile.logo_url, 86400) // 1 day TTL, refreshed each load
            : profile.logo_url.startsWith("branding/") ? null : profile.logo_url // Legacy presigned URLs still work until they expire
          : null,
        website: profile.website,
        phone: profile.phone,
        location: profile.location,
        branding,
        galleryDefaults: profile.gallery_defaults || {},
        alertEmail: profile.alert_email ?? null,
        createdAt: profile.created_at,
        updatedAt: profile.updated_at,
      },
    });
  } catch (error) {
    console.error("Get account error:", error);
    return NextResponse.json(
      { error: "Failed to load account" },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/account
 * Update user profile fields.
 */
export async function PATCH(request: NextRequest) {
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;

    const body = await request.json();
    const updates: Record<string, unknown> = {};

    if (body.displayName !== undefined) updates.display_name = body.displayName;
    if (body.businessName !== undefined) updates.business_name = body.businessName;
    if (body.bio !== undefined) updates.bio = body.bio;
    // logo_url is NOT client-writable. It names an R2 key that the logo
    // routes later DELETE, so a client value let one account point it at
    // another account's logo and have it removed (pilot audit, 2026-11-14).
    // PUT/DELETE /api/account/logo are the only writers; no client sent it.
    if (body.website !== undefined) updates.website = body.website;
    if (body.phone !== undefined) updates.phone = body.phone;
    if (body.location !== undefined) updates.location = body.location;
    // Where bounce alerts go. Blank = the sign-in email (null). Checked here
    // with the same rule as the column's constraint, so a typo is a clear
    // 400 instead of a database error.
    if (body.alertEmail !== undefined) {
      const alert = normalizeAlertEmail(body.alertEmail);
      if (!alert.ok) {
        return NextResponse.json({ error: "That alert email doesn't look like an email address." }, { status: 400 });
      }
      updates.alert_email = alert.value;
    }

    // Branding: deep merge with existing
    if (body.branding !== undefined) {
      const { data: existing } = await supabase
        .from("user_profiles")
        .select("branding")
        .eq("user_id", user!.id)
        .single();

      const currentBranding = (existing?.branding ?? {}) as Record<string, unknown>;
      updates.branding = { ...currentBranding, ...body.branding };
    }

    // Gallery defaults: deep merge with existing
    if (body.galleryDefaults !== undefined) {
      const { data: existing } = await supabase
        .from("user_profiles")
        .select("gallery_defaults")
        .eq("user_id", user!.id)
        .single();

      const currentDefaults = (existing?.gallery_defaults ?? {}) as Record<string, unknown>;
      updates.gallery_defaults = { ...currentDefaults, ...body.galleryDefaults };
    }

    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: "No fields to update" }, { status: 400 });
    }

    updates.updated_at = new Date().toISOString();

    const { data, error } = await supabase
      .from("user_profiles")
      .update(updates)
      .eq("user_id", user!.id)
      .select()
      .single();

    // The alert address's CHECK (migration 111) is the backstop for the
    // shape rule above; if it ever refuses, say what is wrong, not a 500.
    if (error?.code === "23514" && String(error.message).includes("alert_email")) {
      return NextResponse.json({ error: "That alert email doesn't look like an email address." }, { status: 400 });
    }
    if (error) throw error;

    return NextResponse.json({ profile: data });
  } catch (error) {
    console.error("Update account error:", error);
    return NextResponse.json(
      { error: "Failed to update account" },
      { status: 500 }
    );
  }
}
