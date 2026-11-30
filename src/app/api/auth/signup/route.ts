import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { reportSystemError } from "@/lib/monitoring/report";
import { checkAuthRateLimit, clientIp } from "@/lib/security/rate-limit";
import { sendSignupConfirmEmail } from "@/lib/emails/confirm-signup";
import { findAuthUserByEmail, isInviteFlowAccount } from "@/lib/auth/invite-accounts";
import { hasAppAccess } from "@/lib/auth/app-access";

/**
 * POST /api/auth/signup { email, fullName? }
 *
 * Server-side signup gated by the allowed_signups table (managed from /ops).
 * Public Supabase signups are disabled at the project level, so the admin
 * call below is the ONLY way an account gets created, and the allowlist
 * check is the lock on that door. It fails closed: no allowlist row, no
 * account.
 *
 * PROOF OF EMAIL BEFORE ANY ACCESS (2026-11-29). This route used to create
 * the account confirmed (`email_confirm: true`) with the password typed on
 * the form, so an invited address belonged to whoever typed it first. Now it
 * takes no password at all. It creates (or re-issues) an UNCONFIRMED account
 * through `generateLink({ type: "invite" })`, which sends nothing itself and
 * hands back a one-time token, and mails that token to the address as our
 * own branded link. The account has no password and cannot sign in until the
 * link is opened, which only the invited inbox can do; the password is chosen
 * on /signup/confirm after the token verifies, and
 * /api/auth/signup/complete grants access only while the invite stands
 * (src/lib/auth/app-access.ts: an invite-made account has no access until
 * then, which is what keeps a revoked invite revoked). Measured against
 * production auth before shipping: a re-issue voids the earlier link, a used
 * link cannot be replayed, a confirmed address is refused (422 "already
 * registered"), and every account this creates carries `invited_at`.
 */
export async function POST(request: NextRequest) {
  try {
    const { email, fullName } = (await request.json()) as {
      email?: unknown;
      fullName?: unknown;
    };

    if (typeof email !== "string" || !email.trim()) {
      return NextResponse.json({ error: "Email is required" }, { status: 400 });
    }

    const trimmedEmail = email.trim().toLowerCase();
    const name = typeof fullName === "string" ? fullName.trim().slice(0, 120) : "";

    const supabase = createServiceClient();

    // Each request is a real email to the address AND voids the link sent
    // before it, so it is limited twice: per address and IP, and per address
    // alone (any IP), so rotating IPs cannot keep an invitee's inbox busy or
    // keep cancelling their link.
    const limited =
      !(await checkAuthRateLimit(supabase, "signup", trimmedEmail, clientIp(request))) ||
      !(await checkAuthRateLimit(supabase, "signup", trimmedEmail, "any-ip"));
    if (limited) {
      return NextResponse.json(
        { error: "Too many requests. Try again in a few minutes." },
        { status: 429 }
      );
    }

    // ─── Allowlist check (fails closed) ───
    const { data: invite, error: allowlistError } = await supabase
      .from("allowed_signups")
      .select("email")
      .eq("email", trimmedEmail)
      .maybeSingle();

    if (allowlistError) {
      await reportSystemError("auth.signup.allowlist", allowlistError, {
        email: trimmedEmail,
      });
      return NextResponse.json(
        { error: "Something went wrong. Please try again." },
        { status: 500 }
      );
    }

    if (!invite) {
      return NextResponse.json(
        {
          error:
            "Pixeltrunk is invitation-only right now. Request an invite at pixeltrunk.com",
        },
        { status: 403 }
      );
    }

    // The link must point at OUR production app, never at the request's
    // Origin (same rule as forgot-password: a forged Origin would wrap a real
    // token in someone else's link).
    const origin = process.env.NEXT_PUBLIC_APP_URL;
    if (!origin) {
      await reportSystemError(
        "auth.signup",
        "NEXT_PUBLIC_APP_URL is not set — refusing to build confirmation links"
      );
      return NextResponse.json(
        { error: "Something went wrong. Please try again." },
        { status: 500 }
      );
    }
    if (!process.env.RESEND_API_KEY && process.env.NODE_ENV !== "development") {
      // Without mail the account can never be confirmed, and the only other
      // place the link could go is a log line. Outside local development that
      // log is readable by more people than the invitee, so refuse instead.
      await reportSystemError("auth.signup", "RESEND_API_KEY unset outside development");
      return NextResponse.json(
        { error: "Something went wrong. Please try again." },
        { status: 500 }
      );
    }

    // ─── Unconfirmed account + one-time token (sends nothing by itself) ───
    let { data, error } = await supabase.auth.admin.generateLink({
      type: "invite",
      email: trimmedEmail,
      options: { data: name ? { full_name: name } : undefined },
    });
    let linkType: "invite" | "magiclink" = "invite";

    if (error && /already been registered/i.test(error.message)) {
      // Supabase answers 422 for a CONFIRMED account only (an unconfirmed one
      // is re-issued above, which voids its earlier link). A confirmed account
      // the invite flow made, whose invite stands and has not been joined, is
      // a signup that opened its link but never finished: it has no access
      // (app-access.ts), so it gets a sign-in link to finish with. Anything
      // else is a real account: sign in instead.
      const existing = await findAuthUserByEmail(supabase, trimmedEmail);
      const { data: row, error: rowError } = await supabase
        .from("allowed_signups")
        .select("joined_at")
        .eq("email", trimmedEmail)
        .maybeSingle();
      if (rowError) throw rowError;
      // A stamped invite whose grant failed (row joined, no claim) qualifies
      // too: /complete re-applies the claim, and the link only reaches the
      // address itself. A missing row means the invite is gone: no link.
      if (!isInviteFlowAccount(existing) || hasAppAccess(existing) || !row) {
        return NextResponse.json(
          { error: "An account with this email already exists. Sign in instead." },
          { status: 409 }
        );
      }
      ({ data, error } = await supabase.auth.admin.generateLink({
        type: "magiclink",
        email: trimmedEmail,
      }));
      linkType = "magiclink";
    }

    if (error) {
      await reportSystemError("auth.signup.generate-link", error, { email: trimmedEmail });
      return NextResponse.json(
        { error: "Something went wrong. Please try again." },
        { status: 500 }
      );
    }

    const tokenHash = data.properties?.hashed_token;
    if (!tokenHash) {
      await reportSystemError("auth.signup.generate-link", "no hashed_token returned", {
        email: trimmedEmail,
      });
      return NextResponse.json(
        { error: "Something went wrong. Please try again." },
        { status: 500 }
      );
    }

    // No re-check of the invite here: an account this creates has no access
    // until /complete finds a standing invite, so a revoke that races this
    // request costs one wasted email, not an account (app-access.ts).
    const confirmUrl = `${origin.replace(/\/$/, "")}/signup/confirm?token_hash=${encodeURIComponent(
      tokenHash
    )}&type=${linkType}`;
    const sent = await sendSignupConfirmEmail(trimmedEmail, confirmUrl);
    if (!sent && process.env.NODE_ENV !== "development") {
      return NextResponse.json(
        { error: "We couldn't send the confirmation email. Please try again." },
        { status: 502 }
      );
    }

    // Never the user object: this answer goes to whoever typed the address.
    return NextResponse.json({ ok: true });
  } catch (err) {
    await reportSystemError("auth.signup", err);
    return NextResponse.json(
      { error: "Something went wrong. Please try again." },
      { status: 500 }
    );
  }
}
