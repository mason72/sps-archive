import { NextResponse, after } from "next/server";
import { BOOKS_NO_STORE, requireBooksKey } from "@/lib/books-integration/auth";
import { BooksIntegrationError, booksPublicBaseUrl } from "@/lib/books-integration/guest-share";
import { parseGuestFindBody, resolveGuestFind } from "@/lib/books-integration/guest-find";
import { createServiceClient } from "@/lib/supabase/server";
import { deadlineFetch } from "@/lib/net/deadline-fetch";
import { selfieSearchAvailable } from "@/lib/faces/selfie-availability";
import { reportSystemError } from "@/lib/monitoring/report";
import { logActivity } from "@/lib/analytics/log";

/**
 * POST /api/integrations/books/guest-find
 *
 * TDP Books asks for one guest's photos by NAME, inside a narrow set of the
 * studio's events, after SimplePhotoShare has deleted the event's guest list.
 * Booth photos are named "First Last_YY-MM-DD_Client_NNN.jpg"; the photos
 * whose filename carries exactly the guest's name become that guest's share,
 * the same share guest-share makes. Same gate as guest-share: `X-Books-Key`
 * (503 unset, 401 missing or wrong), then `BOOKS_GUEST_SLUG_SECRET` (503
 * `not_configured`).
 *
 * Body: { name: string (2..120), spsEventId?: uuid, eventId?: uuid, query?: string (2..200),
 *         anywhere?: true, date?: "YYYY-MM-DD", guestKey: opaque hash (16..128),
 *         label?: string (<= 80) }
 * Exactly one of spsEventId / eventId / query / anywhere; date only narrows a query.
 * `eventId` is one studio event, for a person approving an `anywhere` guess.
 * `anywhere` searches every studio event for the name and holds each one
 * against the clues (query and/or date, at least one), sharing only from an
 * event that agrees. A bad body is a 400 `{ error, code: "bad_request" }`; a
 * query with no significant word, more than 12 candidate events, or an
 * `anywhere` with no clue or too short a name, is a 400 `{ error, code: "too_broad" }`.
 *
 * 200: { status: "ok" | "none" | "ambiguous" | "too_many_photos" | "sharing_expired" | "unconfirmed",
 *        events: [{ id, name, eventDate, spsEventId, photoCount, agrees? (anywhere only),
 *                   gallery: { url, passwordProtected, selfieSearch } | null }],
 *        share: { url, imageCount, passwordProtected, expiresAt } | null,
 *        sharedEventId: the event the share is from, or null }
 * 409: { status: "link_disabled" }, as guest-share.
 *
 * The rules live in `src/lib/books-integration/guest-find.ts`. Never returns
 * or logs a password, and never logs the name, the query, a slug or the guest key.
 */
export const runtime = "nodejs";
export const maxDuration = 30;

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: BOOKS_NO_STORE });

/** Shorter than this is not a secret a slug should rest on (as guest-share). */
const MIN_SLUG_SECRET_LENGTH = 16;

export async function POST(request: Request) {
  const refused = requireBooksKey(request);
  if (refused) return refused;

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

  const parsed = parseGuestFindBody(await request.json().catch(() => undefined));
  if (!parsed.ok) return json({ error: parsed.error, code: parsed.code }, 400);
  const input = parsed.value;
  // Shape only: the name and the query are a guest's own words.
  const detail = {
    by: input.spsEventId ? "spsEventId" : input.eventId ? "eventId" : input.anywhere ? "anywhere" : "query",
    spsEventId: input.spsEventId ?? undefined,
    nameWords: input.nameWords.length,
  };

  try {
    // Service client (no session here); every call carries a deadline.
    const db = createServiceClient({
      global: { fetch: deadlineFetch(Number.POSITIVE_INFINITY, { perCallMs: 20_000 }) },
    });
    const outcome = await resolveGuestFind(db, input, {
      slugSecret,
      // Throws (a reported 503) in a production build whose address is not production's.
      baseUrl: booksPublicBaseUrl(),
      selfieSearch: selfieSearchAvailable,
    });

    if (outcome.refused) {
      console.info("[books.guest-find] refused=too_broad");
      return json(outcome.refused, 400);
    }
    const { body, audit } = outcome;

    // Ids and counts only: no name, query, slug, guest key or label.
    console.info(
      `[books.guest-find] status=${body.status} candidates=${audit.candidates} withPhotos=${audit.withPhotos}` +
        ` event=${audit.eventId ?? "-"} share=${audit.shareId ?? "-"} matched=${audit.matched}` +
        ` created=${audit.created} updated=${audit.updated}`
    );
    if (audit.created && audit.eventId && audit.shareId) {
      // after(), as guest-share: the platform keeps the function alive for it.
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
      if (err.status >= 500) await reportSystemError("books.guest-find", err, detail);
      return json({ error: err.message }, err.status);
    }
    await reportSystemError("books.guest-find", err, detail);
    console.error("[books.guest-find] failed");
    return json({ error: "Books integration request failed." }, 500);
  }
}
