/**
 * The event's download PIN, written through to its live links.
 *
 * Three kinds of link, three answers, decided here and nowhere else:
 *
 *  - A share the OWNER made gets the PIN and both flags as given.
 *  - A link a GUEST minted from one gets `derivedSharePins`: nothing under a
 *    bulk-only posture, the full gate under require-PIN-for-every-download
 *    (lesson 103: a subset link must not carry the gallery-wide download
 *    secret unless every download is gated anyway).
 *  - A link TDP Books mailed to one guest (slug mark, books-integration/
 *    marker.ts), and any link minted from it, gets NO PIN, ever (Mason,
 *    2026-12-07: "download all for custom galleries like that should not
 *    require a pin, even if the whole gallery does"). The Books mint writes
 *    none; without the two exclusions below, the next PIN change on the event
 *    would put one back.
 *
 * Only active shares are written, as before. Every failed read or write
 * throws: a PIN that reached some links and not others must not look saved.
 */
import type { createServiceClient } from "@/lib/supabase/server";
import { derivedSharePins } from "@/types/event-settings";
import { BOOKS_GUEST_SLUG_LIKE } from "@/lib/books-integration/marker";

type Db = Pick<ReturnType<typeof createServiceClient>, "from">;

const PAGE = 1000;
const IN_CHUNK = 100;

export interface ResolvedPins {
  downloadPin: string | null;
  requirePinBulk: boolean;
  requirePinIndividual: boolean;
}

/** Returns how many shares were written. */
export async function writePinThroughToShares(db: Db, eventId: string, pins: ResolvedPins): Promise<number> {
  // Store the PIN as NULL rather than "" when there is none:
  // `authorizeShareDownload` fails closed on a gate with no secret behind it.
  const { data: updated, error: shareError } = await db
    .from("shares")
    .update({
      download_pin: pins.downloadPin || null,
      require_pin_bulk: pins.requirePinBulk,
      require_pin_individual: pins.requirePinIndividual,
    })
    .eq("event_id", eventId)
    .eq("is_active", true)
    .is("parent_share_id", null)
    .not("slug", "like", BOOKS_GUEST_SLUG_LIKE)
    .select("id");
  if (shareError) throw shareError;

  const childPins = derivedSharePins({
    downloadPin: pins.downloadPin || null,
    requirePinBulk: pins.requirePinBulk,
    requirePinIndividual: pins.requirePinIndividual,
  });
  const childPatch = {
    download_pin: childPins.downloadPin,
    require_pin_bulk: childPins.requirePinBulk,
    require_pin_individual: childPins.requirePinIndividual,
  };

  // The event's Books guest shares, active or not: a link minted from a
  // switched-off one is still a Books link.
  const booksIds = new Set<string>();
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db
      .from("shares")
      .select("id")
      .eq("event_id", eventId)
      .like("slug", BOOKS_GUEST_SLUG_LIKE)
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw error;
    for (const row of data ?? []) booksIds.add(row.id);
    if ((data ?? []).length < PAGE) break;
  }

  // No Books shares on this event (every event but the studio's): one write.
  if (booksIds.size === 0) {
    const { data: childUpdated, error: childError } = await db
      .from("shares")
      .update(childPatch)
      .eq("event_id", eventId)
      .eq("is_active", true)
      .not("parent_share_id", "is", null)
      .select("id");
    if (childError) throw childError;
    return (updated?.length ?? 0) + (childUpdated?.length ?? 0);
  }

  // Otherwise name the children to write: an update cannot filter on the
  // parent's slug, and a NOT IN of every Books share id would not fit a URL.
  const targets: string[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db
      .from("shares")
      .select("id, parent_share_id")
      .eq("event_id", eventId)
      .eq("is_active", true)
      .not("parent_share_id", "is", null)
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw error;
    for (const row of data ?? []) {
      if (row.parent_share_id && !booksIds.has(row.parent_share_id)) targets.push(row.id);
    }
    if ((data ?? []).length < PAGE) break;
  }
  let childCount = 0;
  for (let i = 0; i < targets.length; i += IN_CHUNK) {
    const { data, error } = await db
      .from("shares")
      .update(childPatch)
      .in("id", targets.slice(i, i + IN_CHUNK))
      .eq("is_active", true)
      .select("id");
    if (error) throw error;
    childCount += data?.length ?? 0;
  }
  return (updated?.length ?? 0) + childCount;
}
