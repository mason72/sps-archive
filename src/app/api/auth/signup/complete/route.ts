import { NextResponse } from "next/server";
import { createServerSupabaseClient, createServiceClient } from "@/lib/supabase/server";
import { reportSystemError } from "@/lib/monitoring/report";
import { JOINED_CLAIM } from "@/lib/auth/app-access";

/**
 * POST /api/auth/signup/complete
 *
 * The step that grants an invited signup ACCESS (src/lib/auth/app-access.ts).
 * Called by /signup/confirm after the emailed token verified (which confirms
 * the email and creates the session) and before the password is set. It
 * trusts nothing from the body: the caller is the session, and access is
 * granted only to a session whose email is confirmed and whose invite still
 * stands. Order matters:
 *  1. stamp `allowed_signups.joined_at` (conditional, so two tabs record one
 *     join), which also makes the invite no longer revocable from /ops;
 *  2. then set `app_metadata.pt_joined`, the claim the gate reads.
 * A revoke can only delete an UNJOINED row, so once step 1 lands the invite
 * cannot vanish under step 2, and a revoke that lands first leaves no row and
 * this answers 403 with nothing granted. Idempotent: a joined invite re-asserts
 * the claim, so a failed step 2 is retried by calling again. Never deletes.
 */
export async function POST() {
  try {
    const authClient = await createServerSupabaseClient();
    const {
      data: { user },
      error: userError,
    } = await authClient.auth.getUser();
    if (userError || !user?.email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!user.email_confirmed_at) {
      return NextResponse.json({ error: "Email not confirmed" }, { status: 403 });
    }

    const email = user.email.toLowerCase();
    const supabase = createServiceClient();
    const { data: invite, error: readError } = await supabase
      .from("allowed_signups")
      .select("email, joined_at")
      .eq("email", email)
      .maybeSingle();
    if (readError) {
      await reportSystemError("auth.signup.complete", readError, { userId: user.id });
      return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
    }
    if (!invite) {
      // A withdrawn (or never-issued) invite: no access is granted, and the
      // gate keeps this session out of the app. Nothing to delete.
      return NextResponse.json({ error: "This invite is no longer active" }, { status: 403 });
    }

    let stampedNow = false;
    if (!invite.joined_at) {
      const { data: stamped, error: stampError } = await supabase
        .from("allowed_signups")
        .update({ joined_at: new Date().toISOString() })
        .eq("email", email)
        .is("joined_at", null)
        .select("email");
      if (stampError) {
        await reportSystemError("auth.signup.mark-joined", stampError, { userId: user.id });
        return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
      }
      if (stamped?.length) {
        stampedNow = true;
      } else {
        // Zero rows: another tab stamped it, or a revoke deleted it. Re-read.
        const { data: again, error: againError } = await supabase
          .from("allowed_signups")
          .select("joined_at")
          .eq("email", email)
          .maybeSingle();
        if (againError) {
          await reportSystemError("auth.signup.complete", againError, { userId: user.id });
          return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
        }
        if (!again?.joined_at) {
          return NextResponse.json({ error: "This invite is no longer active" }, { status: 403 });
        }
      }
    }

    if (user.app_metadata?.[JOINED_CLAIM] !== true) {
      const { error: claimError } = await supabase.auth.admin.updateUserById(user.id, {
        app_metadata: { ...(user.app_metadata ?? {}), [JOINED_CLAIM]: true },
      });
      if (claimError) {
        await reportSystemError("auth.signup.grant-access", claimError, { userId: user.id });
        return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
      }
    }

    if (!stampedNow) {
      return NextResponse.json({ ok: true, alreadyJoined: true });
    }

    // ─── Tell the admin inbox, as signup always has ───
    const resendKey = process.env.RESEND_API_KEY;
    const notifyEmail = process.env.RESEND_FROM_EMAIL || "info@simplephotoshare.com";
    if (resendKey) {
      // Escape user-supplied values before they reach the admin email's HTML.
      const esc = (s: string) =>
        s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
      const fullName =
        typeof user.user_metadata?.full_name === "string" ? user.user_metadata.full_name : "";
      try {
        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${resendKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from: `Pixeltrunk <${notifyEmail}>`,
            to: [notifyEmail],
            subject: `New signup: ${email}`,
            html: `<p>A new user just signed up for Pixeltrunk (email confirmed).</p>
<p><strong>Email:</strong> ${esc(email)}</p>
<p><strong>Name:</strong> ${esc(fullName.trim() || "(not provided)")}</p>
<p><strong>Time:</strong> ${new Date().toISOString()}</p>`,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          await reportSystemError("auth.signup.notify", await res.text(), { userId: user.id });
        }
      } catch (e) {
        await reportSystemError("auth.signup.notify", e, { userId: user.id });
      }
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    await reportSystemError("auth.signup.complete", err);
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
}
