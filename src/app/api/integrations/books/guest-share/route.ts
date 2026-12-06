import { NextResponse, after } from "next/server";
import { BOOKS_NO_STORE, requireBooksKey } from "@/lib/books-integration/auth";
import {
  BooksIntegrationError,
  booksPublicBaseUrl,
  parseGuestShareBody,
  resolveGuestShare,
} from "@/lib/books-integration/guest-share";
import { createServiceClient } from "@/lib/supabase/server";
import { deadlineFetch } from "@/lib/net/deadline-fetch";
import { selfieSearchAvailable } from "@/lib/faces/selfie-availability";
import { reportSystemError } from "@/lib/monitoring/report";
import { logActivity } from "@/lib/analytics/log";

/**
 * POST /api/integrations/books/guest-share
 *
 * TDP Books asks for a link to one guest's photos at an SPS event that
 * Pixeltrunk has pulled. Server to server: `X-Books-Key` is the only gate
 * (503 when this server has no key, 401 on a missing or wrong one). The
 * route also needs `BOOKS_GUEST_SLUG_SECRET`, the key guest slugs are derived
 * under (503 `not_configured` when it is unset or shorter than 16 characters).
 *
 * Body: { spsEventId: uuid, spsImageIds: uuid[] (0..200),
 *         guestKey: opaque hash (16..128 chars, never an email), label?: string (<= 80) }
 * A bad body is a 400 `{ error, code }`; more than 200 ids is code `too_many_photos`.
 *
 * 200: { status: "ok" | "no_photos_matched" | "sharing_expired",
 *        event: { id, name, eventDate },
 *        share: { url, imageCount, passwordProtected, expiresAt } | null,
 *        gallery: { url, passwordProtected, selfieSearch } | null,
 *        unmatchedCount }
 *      or { status: "event_not_on_pixeltrunk" }
 * 409: { status: "link_disabled" }: this guest's share was switched off, or
 *      is past its own expiry. Nothing is minted in its place.
 *
 * Idempotent per (event, guestKey): a repeat returns the same link, with its
 * photos and the event's sharing rules brought up to date. The rules live in
 * `src/lib/books-integration/guest-share.ts`. Never returns or logs a password.
 */
export const runtime = "nodejs";
export const maxDuration = 30;

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: BOOKS_NO_STORE });

/** Shorter than this is not a secret a slug should rest on. */
const MIN_SLUG_SECRET_LENGTH = 16;

export async function POST(request: Request) {
  const refused = requireBooksKey(request);
  if (refused) return refused;

  // Its own secret, not the auth key: rotating the key must not move the links.
  // After the key check, so an unauthenticated caller learns nothing from it.
  const slugSecret = process.env.BOOKS_GUEST_SLUG_SECRET ?? "";
  if (slugSecret.length < MIN_SLUG_SECRET_LENGTH) {
    return json(
      {
        error:
          "Books integration is not configured on this server (BOOKS_GUEST_SLUG_SECRET is unset or shorter than 16 characters).",
        code: "not_configured",
      },
      503
    );
  }

  const parsed = parseGuestShareBody(await request.json().catch(() => undefined));
  if (!parsed.ok) return json({ error: parsed.error, code: parsed.code }, 400);
  const input = parsed.value;

  try {
    // Service client (no session here); every call carries a deadline.
    const db = createServiceClient({
      global: { fetch: deadlineFetch(Number.POSITIVE_INFINITY, { perCallMs: 20_000 }) },
    });
    const { body, audit } = await resolveGuestShare(db, input, {
      slugSecret,
      // Throws (a reported 503) in a production build whose address is not production's.
      baseUrl: booksPublicBaseUrl(),
      selfieSearch: selfieSearchAvailable,
    });

    // Ids and counts only: no slug (it is the credential), no guest key, no label.
    console.info(
      `[books.guest-share] status=${body.status} event=${audit.eventId ?? "-"} share=${audit.shareId ?? "-"}` +
        ` matched=${audit.matched} unmatched=${audit.unmatched} created=${audit.created} updated=${audit.updated}`
    );
    if (audit.created && audit.eventId && audit.shareId) {
      // after(), not a bare un-awaited call: a serverless function can be
      // frozen the moment it answers, and the write would be dropped. The label
      // (a first name at most) is kept here so the owner can tell these links apart.
      const { ownerId, eventId, shareId, matched } = audit;
      after(() =>
        logActivity({
          userId: ownerId,
          action: "share_created",
          eventId,
          shareId,
          metadata: { via: "books", imageCount: matched, label: input.label },
        })
      );
    }
    return json(body, body.status === "link_disabled" ? 409 : 200);
  } catch (err) {
    if (err instanceof BooksIntegrationError) {
      if (err.status >= 500) {
        await reportSystemError("books.guest-share", err, { spsEventId: input.spsEventId });
      }
      return json({ error: err.message }, err.status);
    }
    await reportSystemError("books.guest-share", err, {
      spsEventId: input.spsEventId,
      imageCount: input.spsImageIds.length,
    });
    console.error("[books.guest-share] failed");
    return json({ error: "Books integration request failed." }, 500);
  }
}
