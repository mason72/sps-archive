import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { verifyPassword } from "@/lib/shares/hash";
import {
  checkAuthRateLimit,
  resetAuthRateLimit,
  clientIp,
} from "@/lib/security/rate-limit";
import { reportSystemError } from "@/lib/monitoring/report";
import {
  GALLERY_AUTH_MAX_AGE,
  galleryAuthCookieName,
  mintGalleryAuthToken,
} from "@/lib/gallery/password-cookie";

/**
 * POST /api/gallery/[slug]/verify
 *
 * Public endpoint — verifies password for a protected gallery.
 * Sets an auth cookie on success. Rate-limited per slug + IP.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await params;
    const { password } = (await request.json()) as { password: string };

    if (!password) {
      return NextResponse.json({ error: "Password is required" }, { status: 400 });
    }

    const supabase = createServiceClient();

    if (!(await checkAuthRateLimit(supabase, "password", slug, clientIp(request)))) {
      return NextResponse.json(
        { error: "Too many attempts — try again in a few minutes" },
        { status: 429 }
      );
    }

    const { data: share, error } = await supabase
      .from("shares")
      .select("id, password_hash")
      .eq("slug", slug)
      .eq("is_active", true)
      .single();

    if (error || !share || !share.password_hash) {
      return NextResponse.json({ error: "Gallery not found" }, { status: 404 });
    }

    const isValid = await verifyPassword(password, share.password_hash);

    if (!isValid) {
      return NextResponse.json({ error: "Incorrect password" }, { status: 401 });
    }

    // Success clears the counter — only failures accumulate.
    void resetAuthRateLimit(supabase, "password", slug, clientIp(request));

    // The cookie is a signed, opaque token bound to the CURRENT password hash
    // (password-cookie.ts), never the share id: a password change locks out
    // every earlier cookie, and nobody can write one from a share id.
    const token = mintGalleryAuthToken(share);
    if (!token) {
      await reportSystemError(
        "gallery.verify",
        "GALLERY_SESSION_SECRET unset — cannot sign the gallery password cookie"
      );
      return NextResponse.json({ error: "Verification failed" }, { status: 503 });
    }
    const response = NextResponse.json({ success: true });
    response.cookies.set(galleryAuthCookieName(slug), token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: GALLERY_AUTH_MAX_AGE,
      path: "/",
    });

    return response;
  } catch (error) {
    console.error("Gallery verify error:", error);
    void reportSystemError("gallery.verify", error);
    return NextResponse.json({ error: "Verification failed" }, { status: 500 });
  }
}
