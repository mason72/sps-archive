import { NextRequest, NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";
import { recordUsage } from "@/lib/usage/record";
import { renderEmailShell } from "@/lib/email/shell";
import { reportSystemError } from "@/lib/monitoring/report";
import { resolveShareCoverUrl } from "@/lib/cover/resolve-share-cover";
import { waitForCoverRaster } from "@/lib/cover/pool";
import { normalizeCoverSettings, coverNeedsRaster } from "@/types/event-settings";
import { resolveShareImageScope } from "@/lib/gallery/share-scope";
import { hashToken, readGuestList } from "@/lib/guest-list/store";
import { normalizeRecap, shouldMailRecap } from "@/lib/recap/normalize";
import type { SpsRecap } from "@/lib/recap/types";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { DELIVERY_TAG } from "@/lib/email/deliveries";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ceiling on addresses per gallery email (see the check in POST). */
const MAX_RECIPIENTS = 25;

// Room for waitForCoverRaster (45 s, every R2 read capped at 5 s) plus the send itself.
export const maxDuration = 90;

// node:crypto + Buffer below. This is the default, but the guest-list token
// comparison makes it a requirement rather than an accident.
export const runtime = "nodejs";


/** Hex digests are fixed-width, but never let a length mismatch throw. */
function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * POST /api/emails/send
 * Send an email using a template or custom content.
 *
 * Body:
 *  - recipients: string[] (email addresses)
 *  - subject: string
 *  - bodyHtml: string (rendered HTML)
 *  - eventId?: string
 *  - templateId?: string
 *  - includePassword?, includePin?, includeRecap?: boolean (requests only;
 *    every value printed is read server-side from the owner's own rows)
 *  - guestListToken?, guestListMessage?: string
 *
 * Currently logs the send and records it in email_sends.
 * Actual delivery via Resend/SendGrid can be added by configuring
 * RESEND_API_KEY in .env.local.
 */
export async function POST(request: NextRequest) {
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;

    const body = await request.json();

    const { recipients, subject, bodyHtml, eventId, templateId, galleryUrl } = body;
    // Copy the photographer on their own send (default on; UI can opt out).
    const sendCopy = body.sendCopy !== false;
    // Opt-IN: printing a password into an email is a decision, not a default.
    // Note this is only the *request* — the password itself is read server-side
    // below; a client-supplied string is never printed.
    const includePassword = body.includePassword === true;
    // The download PIN is INDEPENDENT of the gallery password. Riding it on
    // includePassword meant a gallery with a PIN but no password silently
    // dropped it — the toggle never rendered, so the flag was never true, and
    // the client got a link that asks for a PIN nobody sent them
    // (Mason, 2026-08-11). Defaults ON: a PIN the guest will be ASKED for is
    // useless to withhold.
    const includePin = body.includePin !== false;
    // The guest-list link. Opt-IN and, unlike the credentials above, the value
    // CANNOT be re-read server-side: only the token's SHA-256 is stored, by
    // design. So the composer presents the token it was handed at upload and
    // we verify it against that hash — we can't mint the link, but we can
    // prove the one offered is the live one, which is the same guarantee.
    const guestListToken =
      typeof body.guestListToken === "string" ? body.guestListToken.trim() : "";
    const guestListMessage =
      typeof body.guestListMessage === "string"
        ? body.guestListMessage.slice(0, 300)
        : null;
    // The delivery recap card. Like the credentials this is only the REQUEST:
    // the numbers are read below from the owner's own event row
    // (`events.recap`, the archive's snapshot of SPS), never from the
    // composer's payload, so a compromised composer cannot mail a client
    // invented statistics styled as the studio's own. Kept raw: true, false
    // and "not said" mean different things to `shouldMailRecap`.
    const includeRecap: unknown = body.includeRecap;

    if (!recipients || !Array.isArray(recipients) || recipients.length === 0) {
      return NextResponse.json(
        { error: "At least one recipient is required" },
        { status: 400 }
      );
    }
    // A gallery email goes to a client, not a list. The hourly brake counts
    // SENDS, so without a ceiling one send could carry any number of
    // addresses from Pixeltrunk's domain (pilot audit, 2026-11-14). Measured
    // before choosing: the most recipients any real send has had is 4.
    if (recipients.length > MAX_RECIPIENTS) {
      return NextResponse.json(
        { error: `At most ${MAX_RECIPIENTS} recipients per email` },
        { status: 400 }
      );
    }

    if (!subject) {
      return NextResponse.json(
        { error: "Subject is required" },
        { status: 400 }
      );
    }

    // Basic abuse brake: a photographer sends a handful of gallery emails a
    // day; a compromised account blasting spam sends hundreds. 30/hour.
    // NB: the timestamp column is `sent_at` — email_sends has no `created_at`.
    // Filtering on the wrong name doesn't throw and doesn't fail typecheck
    // (generated types check the table and the Row shape, never the columns a
    // filter names): PostgREST 400s, supabase-js returns it as `error`, and
    // destructuring only `count` turned that into `null >= 30` — the brake
    // never engaged from the day it was written.
    const hourAgo = new Date(Date.now() - 3600 * 1000).toISOString();
    const { count: recentSends, error: recentErr } = await supabase
      .from("email_sends")
      .select("id", { count: "exact", head: true })
      .eq("user_id", user!.id)
      .gte("sent_at", hourAgo);
    if (recentErr) {
      // Fail closed: an unreadable send history is not permission to blast.
      await reportSystemError("emails/send:rate-check", recentErr);
      return NextResponse.json(
        { error: "Couldn't verify your recent sends — try again shortly" },
        { status: 503 }
      );
    }
    if ((recentSends ?? 0) >= 30) {
      return NextResponse.json(
        { error: "Sending limit reached — try again in an hour" },
        { status: 429 }
      );
    }

    // The template id is stored on the send record, so it must be one of the
    // caller's own templates: the service client would happily write another
    // account's id (pilot LOW, closed 2026-11-29). Checked before anything is
    // sent, and refused rather than dropped, like the event id below.
    let ownedTemplateId: string | null = null;
    if (templateId !== undefined && templateId !== null && templateId !== "") {
      if (typeof templateId !== "string" || !UUID_RE.test(templateId)) {
        return NextResponse.json({ error: "Template not found" }, { status: 404 });
      }
      const { data: template, error: templateError } = await supabase
        .from("email_templates")
        .select("id")
        .eq("id", templateId)
        .eq("user_id", user!.id)
        .maybeSingle();
      if (templateError) {
        return NextResponse.json({ error: "Could not load the template; try again" }, { status: 503 });
      }
      if (!template) {
        return NextResponse.json({ error: "Template not found" }, { status: 404 });
      }
      ownedTemplateId = template.id;
    }

    // The gallery link is NOT trusted from the client (a compromised account
    // could embed an arbitrary phishing URL in a branded email). The client
    // sends its gallery URL, but we only keep the slug — verify it's a real
    // share on one of THIS user's events and rebuild the canonical URL.
    let verifiedGalleryUrl: string | null = null;
    let verifiedSlug: string | null = null;
    let shareIsProtected = false;
    let shareDownloadPin: string | null = null;
    let verifiedShare: {
      event_id: string;
      share_type: string;
      image_ids: string[] | null;
    } | null = null;
    if (typeof galleryUrl === "string" && galleryUrl) {
      const slugMatch = (() => {
        try {
          return new URL(galleryUrl).pathname.match(/^\/gallery\/([^/]+)$/);
        } catch {
          return null;
        }
      })();
      const candidateSlug = slugMatch?.[1];
      if (candidateSlug) {
        const { data: shareRow } = await supabase
          .from("shares")
          .select(
            "slug, password_hash, event_id, share_type, image_ids, require_pin_bulk, require_pin_individual, download_pin, events!inner(user_id)"
          )
          .eq("slug", candidateSlug)
          .eq("events.user_id", user!.id)
          .maybeSingle();
        if (shareRow) {
          verifiedSlug = shareRow.slug;
          shareIsProtected = !!shareRow.password_hash;
          // A PIN the guest will be ASKED for travels with the link, same
          // rule as the password (Justin, 2026-08-10). Read from the verified
          // share row — never from the composer's payload.
          shareDownloadPin =
            (shareRow.require_pin_bulk || shareRow.require_pin_individual) &&
            typeof shareRow.download_pin === "string" &&
            shareRow.download_pin.trim()
              ? shareRow.download_pin.trim()
              : null;
          verifiedShare = {
            event_id: shareRow.event_id,
            share_type: shareRow.share_type,
            image_ids: shareRow.image_ids,
          };
          const appUrl =
            process.env.NEXT_PUBLIC_APP_URL || new URL(request.url).origin;
          verifiedGalleryUrl = `${appUrl.replace(/\/$/, "")}/gallery/${shareRow.slug}`;
        }
      }
      if (!verifiedGalleryUrl) {
        return NextResponse.json(
          { error: "Gallery link doesn't match one of your shares" },
          { status: 400 }
        );
      }
    }

    // Get user profile for from name
    const { data: profile } = await supabase
      .from("user_profiles")
      .select("display_name, business_name")
      .eq("user_id", user!.id)
      .single();

    const fromName =
      profile?.business_name || profile?.display_name || "Pixeltrunk Gallery";

    // Event cover → email hero. We link the durable /cover redirect (keyed to
    // the share slug in galleryUrl), never a presigned URL — emails are opened
    // days later, presigns die in hours.
    //
    // Whether a hero exists is NOT decided here. We ask the cover route's own
    // resolver and attach the <img> only if it resolves something; the URL we
    // embed is still the durable redirect, which re-resolves on every open.
    // Deciding locally is what broke this: the old test was `cover.imageId`,
    // which said yes for a selection share whose cover sits outside the
    // selection (route 404s → broken image in every recipient's inbox) and no
    // for a mosaic cover with no imageId at all (route serves the composed
    // raster happily → a plain email that didn't need to be).
    let coverImageUrl: string | null = null;
    let eventName: string | null = null;
    let emailPassword: string | null = null;
    let guestListUrl: string | null = null;
    let guestListFile: { filename: string; sizeBytes: number } | null = null;
    let emailRecap: { data: SpsRecap; url: string } | null = null;
    let ownedEventId: string | null = null;
    if (eventId) {
      const { data: event, error: eventReadError } = await supabase
        .from("events")
        .select("name, settings, recap")
        .eq("id", eventId)
        .eq("user_id", user!.id)
        .maybeSingle();
      // Refuse rather than send without the gallery: a failed read would send
      // an email the gallery's status never learns about, and a foreign id
      // used to mark someone else's gallery "emailed" (pilot audit, 2026-11-14).
      if (eventReadError) {
        return NextResponse.json({ error: "Could not load the gallery; try again" }, { status: 503 });
      }
      if (!event) {
        return NextResponse.json({ error: "Gallery not found" }, { status: 404 });
      }
      eventName = event.name ?? null;
      ownedEventId = eventId;
      if (verifiedGalleryUrl && verifiedSlug && verifiedShare) {
        // A composed cover that does not exist yet is waited for, because the
        // first open fixes the hero for good in Gmail (waitForCoverRaster).
        // Only full shares show the raster; a selection never waits on one.
        const cover = normalizeCoverSettings(
          ((event?.settings ?? {}) as Record<string, unknown>).cover
        );
        if (
          verifiedShare.event_id === eventId &&
          coverNeedsRaster(cover) &&
          resolveShareImageScope(verifiedShare).kind === "event"
        ) {
          const status = await waitForCoverRaster(verifiedShare.event_id, cover).catch(() => null);
          if (status === "missing" || status === "stale") {
            await reportSystemError(
              "emails/send:cover-not-ready",
              new Error(`Composed cover still ${status} after the wait; sent with what was there`),
              { eventId: verifiedShare.event_id }
            );
          }
        }
        const resolved = await resolveShareCoverUrl(verifiedShare, 600).catch(
          () => null
        );
        if (resolved) {
          // Versioned per send: mail proxies cache by URL, so a later resend
          // (after a cover change, or this fix) must not be served the old copy.
          // The route reads only the slug; the query is ignored there.
          coverImageUrl = `${new URL(verifiedGalleryUrl).origin}/api/gallery/${verifiedSlug}/cover?v=${Date.now().toString(36)}`;
        }
      }

      // The password is read HERE, from the owner's own event, and only when
      // the *verified* share actually carries a hash. Two things this buys:
      // a compromised composer can't inject arbitrary text styled as a
      // credential, and we never tell a client "here's your password" for a
      // link that isn't protected — which is how a photographer ends up
      // believing a gallery is locked when it isn't.
      if (includePassword && shareIsProtected) {
        const eventPassword = (
          ((event?.settings as Record<string, unknown>)?.sharing ?? {}) as {
            password?: string;
          }
        ).password;
        if (typeof eventPassword === "string" && eventPassword.trim()) {
          emailPassword = eventPassword.trim();
        }
      }

      // Same posture as the password: verified against the owner's own event,
      // and only alongside a verified share — the download route requires a
      // live share anyway, so a link sent without one is dead on arrival.
      if (guestListToken && verifiedGalleryUrl) {
        const meta = readGuestList((event as { settings?: unknown })?.settings, eventId ?? "");
        if (meta && constantTimeEquals(hashToken(guestListToken), meta.tokenHash)) {
          guestListUrl = `${new URL(verifiedGalleryUrl).origin}/api/guest-list/${encodeURIComponent(
            guestListToken
          )}`;
          guestListFile = { filename: meta.filename, sizeBytes: meta.sizeBytes };
        } else {
          // Refuse rather than quietly drop it. A photographer who ticked the
          // box and got an email with no sheet in it has been lied to, and
          // won't find out until the client asks where the list is.
          return NextResponse.json(
            {
              error:
                "That guest-list link is no longer valid — re-attach the spreadsheet and try again",
            },
            { status: 400 }
          );
        }
      }

      // The recap rides only with a verified share: its CTA is the recap
      // page keyed by that share's slug, and a card about a gallery the email
      // does not link to is a non sequitur. `shouldMailRecap` is the other
      // gate, shared with the composer's preview: a recap at or above the
      // floor (20 guests and 20 galleries) is mailed unless the photographer
      // said no; one below it only when they said yes, because "12 guests, 7
      // opened" should not lead a client email by default. Generated types
      // may lag migration 095, so the column is read off the row as unknown
      // and parsed by the one reader.
      if (verifiedGalleryUrl && verifiedSlug) {
        const recapData = normalizeRecap((event as { recap?: unknown } | null)?.recap);
        if (recapData && shouldMailRecap(recapData, includeRecap)) {
          emailRecap = {
            data: recapData,
            url: `${new URL(verifiedGalleryUrl).origin}/recap/${verifiedSlug}`,
          };
        }
      }
    }

    // Wrap the composer's message in the branded HTML shell. A paragraph that
    // is only the gallery link becomes the "View Gallery" button in place;
    // with none, the button is appended.
    const renderedHtml = renderEmailShell({
      body: bodyHtml || "",
      galleryUrl: verifiedGalleryUrl,
      fromName,
      coverImageUrl,
      eventName,
      downloadPin: includePin ? shareDownloadPin : null,
      password: emailPassword,
      guestList: guestListUrl
        ? { url: guestListUrl, message: guestListMessage, ...guestListFile }
        : null,
      recap: emailRecap,
    });

    // ── Send: one email per recipient (2026-12-11, migration 108) ──
    // Each recipient gets their own copy, so clients no longer see each
    // other's addresses, and each copy gets its own delivery status. The
    // rows are written BEFORE the send and the send tags each email with its
    // row id (DELIVERY_TAG), so the Resend webhook can find the row even when
    // its event arrives before Resend's answer does, or when that answer is
    // lost to a timeout. Resend's batch endpoint takes all of them in one call
    // and accepts all or none (strict validation, its default).
    const resendKey = process.env.RESEND_API_KEY;
    // Same address twice is one person; send once, spelled as first typed.
    const firstSpelling = new Map<string, string>();
    for (const r of (recipients as unknown[]).map((v) => String(v).trim()).filter(Boolean)) {
      if (!firstSpelling.has(r.toLowerCase())) firstSpelling.set(r.toLowerCase(), r);
    }
    const uniqueRecipients = [...firstSpelling.values()];
    if (uniqueRecipients.length === 0) {
      return NextResponse.json({ error: "At least one recipient is required" }, { status: 400 });
    }

    // The archived copy has the guest-list token stripped out. The whole
    // point of storing only its SHA-256 is that the database never holds a
    // working link to a client's PII; writing the rendered email verbatim
    // would put one right back, in a table nobody thinks of as sensitive.
    const archivedBody = guestListUrl
      ? renderedHtml.split(encodeURIComponent(guestListToken)).join("[redacted-token]")
      : renderedHtml;

    // "sending" is never read as sent: gallery status counts only "sent"
    // (events/status.ts). It stays "sending" when the outcome is unknown (a
    // timeout, or this function dying mid-send) until the webhook hears about
    // any of its emails and moves it to "sent".
    const { data: send, error: sendInsertError } = await supabase
      .from("email_sends")
      .insert({
        user_id: user!.id,
        event_id: ownedEventId,
        template_id: ownedTemplateId,
        recipients: JSON.stringify(uniqueRecipients),
        subject,
        body_html: archivedBody,
        status: resendKey ? "sending" : "preview",
      })
      .select("id")
      .single();
    if (sendInsertError || !send) throw sendInsertError ?? new Error("email_sends insert returned no row");

    // "unknown": the call timed out or dropped, so Resend may have sent it.
    let status: "sent" | "failed" | "preview" | "unknown" = "preview";
    if (resendKey) {
      const now = new Date().toISOString();
      const deliveries = uniqueRecipients.map((email) => ({
        id: randomUUID(),
        send_id: send.id,
        user_id: user!.id,
        email,
        status: "sending",
        status_at: now,
      }));
      const { error: deliveriesError } = await supabase.from("email_send_recipients").insert(deliveries);
      if (deliveriesError) {
        // Nothing has gone out yet. Refuse rather than send an email the
        // history cannot show.
        await supabase.from("email_sends").update({ status: "failed" }).eq("id", send.id).eq("user_id", user!.id);
        await reportSystemError("emails/send:deliveries-insert", deliveriesError, { userId: user!.id });
        return NextResponse.json(
          { error: "Couldn't record the send, so nothing was sent. Try again." },
          { status: 503 }
        );
      }

      const from = `${fromName} <${process.env.RESEND_FROM_EMAIL || "gallery@resend.dev"}>`;
      try {
        const res = await fetch("https://api.resend.com/emails/batch", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${resendKey}`,
            "Content-Type": "application/json",
            // Same send, same key: a retried call cannot mail clients twice.
            "Idempotency-Key": `gallery-send-${send.id}`,
          },
          body: JSON.stringify([
            ...deliveries.map((d) => ({
              from,
              to: [d.email],
              subject,
              html: renderedHtml,
              tags: [{ name: DELIVERY_TAG, value: d.id }],
            })),
            // The photographer's copy is its OWN email, LAST, and untagged.
            // As a BCC on a client's email it shared that client's tag, so the
            // owner's own bounce would have been reported as the client's
            // (review, 2026-12-11). Last keeps the answer's ids aligned with
            // `deliveries` by index.
            ...(sendCopy && user!.email ? [{ from, to: [user!.email], subject, html: renderedHtml }] : []),
          ]),
          // fetch has no timeout of its own. Past this the outcome is
          // unknown: the rows stay "sending" and the webhook settles them.
          signal: AbortSignal.timeout(30_000),
        });

        if (!res.ok) {
          // Strict batch: Resend refused the whole call, so nobody got it.
          const errBody = await res.text().catch(() => "");
          let detail = `Resend answered ${res.status}`;
          try {
            const parsed = JSON.parse(errBody) as { message?: unknown };
            if (typeof parsed.message === "string") detail = parsed.message.slice(0, 300);
          } catch {
            /* not JSON; keep the status line */
          }
          console.error("Resend API error:", res.status, errBody.slice(0, 500));
          void reportSystemError("emails.send", `${res.status} ${errBody.slice(0, 500)}`, {
            userId: user!.id,
            eventId: ownedEventId ?? undefined,
          });
          await supabase
            .from("email_send_recipients")
            .update({ status: "failed", status_at: new Date().toISOString(), detail })
            .eq("send_id", send.id)
            .eq("status", "sending");
          status = "failed";
        } else {
          const body = (await res.json().catch(() => null)) as { data?: { id?: unknown }[] } | null;
          const ids = Array.isArray(body?.data) ? body!.data : [];
          // The batch answer lists ids in the order sent. Each write is
          // conditional, so it never undoes a status the webhook already moved.
          await Promise.all(
            deliveries.map(async (d, i) => {
              const resendId = typeof ids[i]?.id === "string" ? (ids[i]!.id as string) : null;
              if (resendId) {
                await supabase.from("email_send_recipients").update({ resend_id: resendId }).eq("id", d.id);
              }
              await supabase
                .from("email_send_recipients")
                .update({ status: "sent", status_at: new Date().toISOString() })
                .eq("id", d.id)
                .eq("status", "sending");
            })
          );
          status = "sent";
          await recordUsage({
            userId: user!.id,
            eventId: ownedEventId,
            kind: "email_send",
            quantity: deliveries.length,
            unit: "emails",
            metadata: { purpose: "gallery_email" },
          });
        }
      } catch (err) {
        // A timeout or a dropped connection: Resend may or may not have sent.
        // Calling it "failed" invited a resend and a duplicate in every
        // client's inbox (review, 2026-12-11). The send and its rows stay
        // "sending"; the tagged webhook events settle them, and the composer
        // asks the photographer to check the Sent list before trying again.
        console.error("Resend send failed:", err);
        void reportSystemError("emails.send", err, { userId: user!.id, eventId: ownedEventId ?? undefined });
        status = "unknown";
      }

      if (status !== "unknown") {
        const { error: statusError } = await supabase
          .from("email_sends")
          .update({ status })
          .eq("id", send.id)
          .eq("user_id", user!.id)
          .eq("status", "sending");
        if (statusError) {
          // The emails went (or didn't) regardless; only the summary row is stale.
          void reportSystemError("emails/send:status-update", statusError, { userId: user!.id });
        }
      }
    }

    return NextResponse.json({
      send: {
        id: send.id,
        status,
        recipients: uniqueRecipients,
        subject,
      },
      message:
        status === "preview"
          ? "Email recorded (no email provider configured — add RESEND_API_KEY to .env.local to send)"
          : status === "sent"
            ? "Email sent successfully"
            : status === "unknown"
              ? "Couldn't confirm the send. Check the Sent list before sending again."
              : "Email send failed",
    });
  } catch (error) {
    console.error("Send email error:", error);
    return NextResponse.json(
      { error: "Failed to send email" },
      { status: 500 }
    );
  }
}
