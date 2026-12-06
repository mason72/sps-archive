import { NextResponse } from "next/server";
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
 * (503 when this server has no key, 401 on a missing or wrong one).
 *
 * Body: { spsEventId: uuid, spsImageIds: uuid[] (0..500),
 *         guestKey: opaque hash (16..128 chars, never an email), label?: string (<= 80) }
 *
 * 200: { status: "ok" | "no_photos_matched" | "sharing_expired",
 *        event: { id, name, eventDate },
 *        share: { url, imageCount, passwordProtected, expiresAt } | null,
 *        gallery: { url, passwordProtected, selfieSearch } | null,
 *        unmatchedCount }
 *      or { status: "event_not_on_pixeltrunk" }
 *
 * Idempotent per (event, guestKey): a repeat returns the same link, with its
 * photos brought up to date. The rules live in
 * `src/lib/books-integration/guest-share.ts`. Never returns or logs a password.
 */
export const runtime = "nodejs";
export const maxDuration = 30;

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: BOOKS_NO_STORE });

export async function POST(request: Request) {
  const refused = requireBooksKey(request);
  if (refused) return refused;

  const parsed = parseGuestShareBody(await request.json().catch(() => undefined));
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const input = parsed.value;

  try {
    // Service client (no session here); every call carries a deadline.
    const db = createServiceClient({
      global: { fetch: deadlineFetch(Number.POSITIVE_INFINITY, { perCallMs: 20_000 }) },
    });
    const { body, audit } = await resolveGuestShare(db, input, {
      // requireBooksKey has already proved this is set.
      secret: process.env.BOOKS_INTEGRATION_KEY!,
      baseUrl: booksPublicBaseUrl(),
      selfieSearch: selfieSearchAvailable,
    });

    // Ids and counts only: no slug (it is the credential), no guest key, no label.
    console.info(
      `[books.guest-share] status=${body.status} event=${audit.eventId ?? "-"} share=${audit.shareId ?? "-"}` +
        ` matched=${audit.matched} unmatched=${audit.unmatched} created=${audit.created} updated=${audit.updated}`
    );
    if (audit.created && audit.eventId && audit.shareId) {
      // Fire and forget, as for every other share. The label (a first name at
      // most) is kept here so the owner can tell these links apart later.
      void logActivity({
        userId: audit.ownerId,
        action: "share_created",
        eventId: audit.eventId,
        shareId: audit.shareId,
        metadata: { via: "books", imageCount: audit.matched, label: input.label },
      });
    }
    return json(body);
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
