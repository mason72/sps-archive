import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
// Name + lifetime only: the signing lives in impersonation.ts. This file ran
// on the edge runtime until Next 16 (where it was src/middleware.ts) and could
// not load node's crypto; the proxy runs on Node now, but keeping it to the
// leaf module keeps the one home for the two constants.
import { ACT_AS_COOKIE, ACT_AS_MAX_AGE } from "@/lib/auth/act-as-cookie";
import { hasAppAccess } from "@/lib/auth/app-access";

/** 400 days in seconds — max persistent cookie lifetime per RFC 6265bis */
const PERSISTENT_MAX_AGE = 60 * 60 * 24 * 400;

/**
 * Proxy (Next 16's name for middleware; was src/middleware.ts until the Next 16
 * upgrade, 2026-11-04) — Subdomain routing + Route protection + Supabase
 * session management. Runs on the Node.js runtime (proxy cannot run on edge).
 * The behavior below is unchanged from the middleware it replaces.
 *
 * Domain routing:
 *   pixeltrunk.com (marketing domain) → rewrites to /m/... routes
 *   app.pixeltrunk.com (app domain)   → serves app routes directly
 *   localhost:3002 (dev)              → serves app routes (visit /m for marketing in dev)
 *
 * Public app routes (no auth required):
 *   /, /login, /signup, /signup/confirm, /forgot-password, /reset-password,
 *   /auth/callback, /gallery/*, /api/gallery/*, /picks/*, /recap/*, /api/recap/*, /api/inngest,
 *   /api/stripe/webhook, /api/webhooks/resend (Svix-signed), /api/site/*,
 *   /api/waitlist, /api/guest-list/* (token-authenticated), /dev/*,
 *   /api/integrations/scout/* (X-Scout-Key-authenticated),
 *   /api/integrations/books/* (X-Books-Key-authenticated)
 *   — note /api/sps/* is NOT public; see the isPublic block below.
 *
 * Protected app routes (redirect to /login if unauthenticated):
 *   /events/*, /api/events/*, /api/upload/*, /api/search/*,
 *   /api/images/*, /api/stacks/*, /api/shares/*, /api/account/*
 */
export async function proxy(request: NextRequest) {
  const hostname = request.headers.get("host") || "";
  const { pathname } = request.nextUrl;

  // ─── Marketing domain detection ───
  // pixeltrunk.com or www.pixeltrunk.com → rewrite to /m/... (marketing routes)
  const isMarketingDomain =
    hostname === "pixeltrunk.com" ||
    hostname === "www.pixeltrunk.com";

  if (isMarketingDomain) {
    // Let API routes pass through on marketing domain (Inngest, Stripe webhooks, etc.)
    if (pathname.startsWith("/api/")) {
      return NextResponse.next({ request });
    }
    // Marketing routes are all public — no auth needed
    // Rewrite / → /m, /pricing → /m/pricing, etc.
    const marketingPath = pathname === "/" ? "/m" : `/m${pathname}`;
    const url = request.nextUrl.clone();
    url.pathname = marketingPath;
    return NextResponse.rewrite(url);
  }

  // ─── /m routes accessible directly in dev (localhost:3002/m/...) ───
  // Exactly /m and /m/..., never any path that merely starts with "m":
  // `startsWith("/m")` also waved /mockups (and any future /me, /media,
  // /manage) past the session check (pilot audit, 2026-11-14).
  if (pathname === "/m" || pathname.startsWith("/m/")) {
    // Allow direct access to marketing routes (for dev + internal linking)
    return NextResponse.next({ request });
  }

  // ─── App domain: Supabase auth + route protection ───
  let supabaseResponse = NextResponse.next({ request });

  // Read "remember me" preference — defaults to persistent sessions
  const rememberCookie = request.cookies.get("pt-remember-me");
  const remember = rememberCookie?.value !== "0";

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet: { name: string; value: string; options?: Record<string, unknown> }[]) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, {
              ...options,
              // Override maxAge based on remember-me preference
              ...(remember ? { maxAge: PERSISTENT_MAX_AGE } : {}),
            })
          );
        },
      },
    }
  );

  // Validate session with Supabase auth server
  const {
    data: { user },
  } = await supabase.auth.getUser();

  // ─── Ops domain: ops.pixeltrunk.com → /ops/... ───
  // Placed AFTER the session check on purpose: an early-return rewrite would
  // skip auth, and with streaming SSR the ops page's data renders in parallel
  // with its layout — a layout-level redirect does NOT keep that data out of
  // the raw response stream (leak caught by curl 2026-08-10). Unauthenticated
  // ops traffic bounces to the app login here; is_admin is then enforced in
  // the /ops page itself (assertAdminPage) and per /api/ops route.
  if (hostname === "ops.pixeltrunk.com" && !pathname.startsWith("/api/")) {
    if (!user || !hasAppAccess(user)) {
      const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://app.pixeltrunk.com";
      return NextResponse.redirect(`${appUrl}/login?redirect=/ops`);
    }
    const url = request.nextUrl.clone();
    url.pathname = pathname === "/" ? "/ops" : `/ops${pathname}`;
    return NextResponse.rewrite(url);
  }

  /**
   * A local `next dev` and nothing else.
   *
   * Deliberately NOT `VERCEL_ENV !== "production"`: that reads as the same
   * thing and fails OPEN, because an unset VERCEL_ENV — any runtime that is not
   * Vercel — satisfies it. NODE_ENV is "production" in every built deployment
   * and "development" only under `next dev`, so an unset or unexpected value
   * leaves the playground hidden.
   *
   * Preview deploys are excluded too. Their URLs are public, and there is
   * nothing on /dev worth the surface.
   */
  const isDevEnv = process.env.NODE_ENV === "development";

  // Define public routes
  const isPublic =
    pathname === "/" ||
    pathname === "/login" ||
    pathname === "/signup" ||
    // The emailed confirmation link (invited signup); the page verifies the
    // one-time token itself, so it must load without a session.
    pathname === "/signup/confirm" ||
    pathname === "/forgot-password" ||
    pathname === "/reset-password" ||
    pathname.startsWith("/auth/callback") ||
    pathname.startsWith("/api/auth/") ||
    // Public waitlist application (marketing site) — its own rate limit.
    pathname === "/api/waitlist" ||
    pathname.startsWith("/gallery") ||
    pathname.startsWith("/api/gallery") ||
    // The delivery recap and its PNG cards: share-gated like the gallery
    // (the slug is the credential, the password cookie is checked in the
    // route), so the session gate here would only lock the client out.
    pathname.startsWith("/recap/") ||
    pathname.startsWith("/api/recap/") ||
    // A picks link and its photos (src/lib/picks): the slug is the credential.
    // Only the page. /api/picks is the owner's side and needs the session.
    pathname.startsWith("/picks/") ||
    pathname.startsWith("/api/inngest") ||
    pathname.startsWith("/api/stripe/webhook") ||
    // Resend delivery events; the Svix signature is checked in the route.
    pathname === "/api/webhooks/resend" ||
    // NOTHING under /api/sps is public any more.
    //
    // It used to be all of it, for the push-import lane. Then just the
    // enhancements callback, which SPS called server-side with no cookie. Both
    // are deleted (2026-08-11): the import is a PULL, and the integration is a
    // one-way door with no return leg. Every remaining /api/sps route is
    // photographer-facing — the connection screen and the pull lane — so the
    // session is the right gate, and there is no exception to carve out.
    //
    // If a session-less SPS callback is ever needed again, add THAT path
    // explicitly. Never re-add the prefix: a blanket rule silently exempts
    // every route someone adds later.
    // Site-facing scene API enforces its own X-SPS-Key shared-secret auth
    // (like /api/sps) — the login redirect must not intercept it.
    pathname.startsWith("/api/site") ||
    // The guest-list download is authenticated BY ITS TOKEN, not by a session:
    // the recipient is a client who has no Pixeltrunk account. Behind the login
    // redirect the emailed link 307s to /login and is simply broken for the one
    // person it exists for. The route itself rate-limits, verifies the hashed
    // token, and requires a live share.
    pathname.startsWith("/api/guest-list/") ||
    // Scout (the TDP crew app) calls these server-to-server with no session.
    // Every handler checks X-Scout-Key against SCOUT_INTEGRATION_KEY first
    // (src/lib/scout-integration/auth.ts): 503 when the server has no key, 401
    // on a missing or wrong one. Exactly this prefix, with its trailing slash,
    // never "/api/integrations" as a whole.
    pathname.startsWith("/api/integrations/scout/") ||
    // TDP Books calls this prefix server-to-server with no session. Every
    // handler checks X-Books-Key against BOOKS_INTEGRATION_KEY first
    // (src/lib/books-integration/auth.ts): 503 when the server has no key, 401
    // on a missing or wrong one. Its own prefix and its own key, so a Scout
    // key opens nothing here.
    pathname.startsWith("/api/integrations/books/") ||
    // Design playgrounds and rendering probes. PUBLIC ONLY OFF PRODUCTION.
    //
    // This was an unconditional allowlist, so app.pixeltrunk.com/dev/* answered
    // 200 to anyone (verified 2026-08-13). The pages there today are harmless —
    // a button playground, an email-HTML probe — but the surface is not: every
    // future /dev page inherits "reachable by the whole internet", and a
    // playground is exactly where someone renders real data to look at it.
    //
    // Gated on the ENVIRONMENT, never on the absence of a session, so the
    // condition cannot be quietly true in production.
    (isDevEnv && pathname.startsWith("/dev"));

  // Redirect unauthenticated users to login
  if (!user && !isPublic) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("redirect", pathname);
    return NextResponse.redirect(url);
  }

  // An invited signup that has not finished (or whose invite was withdrawn) is
  // signed in but has NO access (src/lib/auth/app-access.ts): its pages go to
  // the confirm page, which can finish joining while the invite stands, and
  // its API calls are refused here and again in getAuthUser.
  // "/" is public (the archive home for a member, the marketing redirect for
  // everyone else), so it is named here or a gated session that signs in
  // would be bounced to the marketing site with no way to finish.
  if (user && !hasAppAccess(user) && (!isPublic || pathname === "/")) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        { error: "Finish signing up first", code: "signup_incomplete" },
        { status: 403 }
      );
    }
    const url = request.nextUrl.clone();
    url.pathname = "/signup/confirm";
    url.search = "";
    return NextResponse.redirect(url);
  }

  // Redirect authenticated users away from auth pages
  if (user && hasAppAccess(user) && (pathname === "/login" || pathname === "/signup")) {
    return NextResponse.redirect(new URL("/", request.url));
  }

  // Keep an ACTIVE act-as alive. The cookie was 12 hours from the moment it
  // was issued, so it lapsed mid-session and the next reload silently served
  // Mason his own empty admin account instead of the team archive he was
  // working in. Every authenticated app request now slides it forward; it
  // still lapses after 12 hours of not using the app, and extending it grants
  // nothing on its own — getAuthUser re-checks is_admin on the REAL session
  // for every request.
  const actAs = request.cookies.get(ACT_AS_COOKIE)?.value;
  if (user && actAs) {
    supabaseResponse.cookies.set(ACT_AS_COOKIE, actAs, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: ACT_AS_MAX_AGE,
    });
  }

  return supabaseResponse;
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - Static assets (svg, png, jpg, etc.)
     */
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
