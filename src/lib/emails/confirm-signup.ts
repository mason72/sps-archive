import { renderEmailShell } from "@/lib/email/shell";
import { reportSystemError } from "@/lib/monitoring/report";

/**
 * The "confirm your email" message that finishes an invited signup. ONE home,
 * same shell as the alpha invite (`invite.ts`) so the two read as one flow.
 *
 * Why it exists: signup used to create the account with `email_confirm: true`
 * and the password typed on the form, so whoever typed an invited address
 * first owned that account (pilot audit, 2026-11-14). Now the account gets no
 * password and no access until someone opens this link, which only the
 * invited inbox receives. The link carries Supabase's one-time token HASH to
 * our own page, which verifies it in the browser on a click (so a mail
 * scanner that pre-fetches links cannot spend it), then asks for a password.
 *
 * Returns true when Resend accepted. `confirmUrl` must already be absolute
 * and production-pinned by the caller.
 */
export async function sendSignupConfirmEmail(to: string, confirmUrl: string): Promise<boolean> {
  const resendKey = process.env.RESEND_API_KEY;
  if (!resendKey) {
    // Local development only. The link is a live credential for the account,
    // so it is never written to a log anywhere else (the caller refuses first).
    if (process.env.NODE_ENV === "development") {
      console.log("[dev] Signup confirmation link:", confirmUrl);
    }
    return false;
  }

  const safeTo = to.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const body = `<p style="font-size:18px;font-weight:600;margin:0 0 12px;">One step left.</p>
<p>Confirm that <strong>${safeTo}</strong> is yours, then choose a password and you're in.</p>
{gallery_button}
<p style="color:#78716c;font-size:13px;">The link works once, for one hour. If it lapses, start again at the signup page. If you didn't ask for a Pixeltrunk account, ignore this email; nothing happens without it.</p>`;

  const html = renderEmailShell({
    body,
    galleryUrl: confirmUrl,
    buttonLabel: "Confirm and choose a password",
    fromName: "Pixeltrunk",
  });

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${resendKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: `Pixeltrunk <${process.env.RESEND_FROM_EMAIL || "gallery@resend.dev"}>`,
      to: [to],
      subject: "Confirm your Pixeltrunk account",
      html,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    void reportSystemError("auth.signup.confirm-email", await res.text(), { to });
    return false;
  }
  return true;
}
