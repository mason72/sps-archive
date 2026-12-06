/**
 * Which shares the Books integration made, told from the row itself.
 *
 * A Books guest share is a link mailed to ONE guest for their own photos. Some
 * guest surfaces describe the whole event (the delivery recap) or search it
 * (selfie search), and must stay shut for these links. There is no column for
 * "who made this share", and adding one would be a migration, so the mark is
 * the SLUG: the mint writes `bk-` plus 16 HMAC characters (19 in all), and
 * every other writer in the app writes `nanoid(10)`. The slug is unique,
 * chosen by the server and never rewritten by any route, so a share cannot
 * lose the mark and no owner or guest action can put it on another share.
 *
 * A link a guest mints FROM a Books share (`parent_share_id`, depth one, see
 * migration 072) gets an ordinary nanoid slug, so the check follows the parent.
 */
import type { createServiceClient } from "@/lib/supabase/server";

export const BOOKS_GUEST_SLUG_PREFIX = "bk-";
const BOOKS_GUEST_SLUG = /^bk-[A-Za-z0-9_-]{16}$/;
/**
 * The same mark as a SQL `LIKE` pattern, for a query that has to leave Books
 * shares out (`.not("slug", "like", BOOKS_GUEST_SLUG_LIKE)`): `bk-` and exactly
 * sixteen more characters. A `nanoid(10)` slug is ten long, so it can never match.
 */
export const BOOKS_GUEST_SLUG_LIKE = `${BOOKS_GUEST_SLUG_PREFIX}${"_".repeat(16)}`;

/** Pure: is this slug one the Books mint wrote? */
export function isBooksGuestSlug(slug: string | null | undefined): boolean {
  return typeof slug === "string" && BOOKS_GUEST_SLUG.test(slug);
}

/**
 * True for a Books guest share and for a link minted from one. A failed parent
 * read THROWS: "could not tell" must never be read as "not a Books share".
 */
export async function isBooksGuestShare(
  db: Pick<ReturnType<typeof createServiceClient>, "from">,
  share: { slug: string; parent_share_id?: string | null }
): Promise<boolean> {
  if (isBooksGuestSlug(share.slug)) return true;
  if (!share.parent_share_id) return false;
  const { data, error } = await db
    .from("shares")
    .select("slug")
    .eq("id", share.parent_share_id)
    .maybeSingle();
  if (error) throw error;
  return isBooksGuestSlug((data as { slug?: string } | null)?.slug);
}
