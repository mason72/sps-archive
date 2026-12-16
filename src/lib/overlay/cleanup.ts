/**
 * Remove an event's branded copies that no photo uses any more: the previous
 * look after a settings change, copies of photos moved to another gallery or
 * deleted, and copies of a look that failed half-way.
 *
 * Run by the Inngest `overlay-cleanup` function, debounced an hour after the
 * last render, so a guest with the gallery open on the old look keeps working.
 * Three rules make it safe to run at any time:
 *   1. A copy is kept when its photo's row (in THIS event) names its hash.
 *   2. A copy written in the last hour is kept whatever the rows say: the
 *      render job uploads a copy BEFORE it writes the hash on the row.
 *   3. A failed read of the rows throws, and nothing is deleted.
 */
import { createServiceClient } from "@/lib/supabase/server";
import { deleteR2Keys, listObjectsPage } from "@/lib/r2/client";
import { readAllRows } from "@/lib/supabase/paged";

const KEY_RE = /^events\/([0-9a-f-]{36})\/branded\/([0-9a-f]{16})\/(full|lg|md)\/([0-9a-f-]{36})\.jpg$/i;
export const CLEANUP_MIN_AGE_MS = 60 * 60 * 1000;

/** Which listed copies to delete. Pure, so the rules above are tested directly. */
export function staleBrandedKeys(
  eventId: string,
  objects: { key: string; lastModified: Date | undefined }[],
  rowHashById: Map<string, string | null>,
  now: number
): string[] {
  const out: string[] = [];
  for (const o of objects) {
    const m = KEY_RE.exec(o.key);
    // Anything not shaped like a branded copy of THIS event is left alone.
    if (!m || m[1].toLowerCase() !== eventId.toLowerCase()) continue;
    const [, , hash, , imageId] = m;
    if (!o.lastModified || now - o.lastModified.getTime() < CLEANUP_MIN_AGE_MS) continue;
    if (rowHashById.get(imageId.toLowerCase()) === hash) continue;
    out.push(o.key);
  }
  return out;
}

export async function cleanupBrandedCopies(eventId: string): Promise<{ listed: number; deleted: number; failed: number }> {
  if (!/^[0-9a-f-]{36}$/i.test(eventId)) throw new Error("cleanupBrandedCopies: bad event id");
  const db = createServiceClient();
  const prefix = `events/${eventId}/branded/`;

  const objects: { key: string; lastModified: Date | undefined }[] = [];
  let startAfter: string | undefined;
  for (;;) {
    const page = await listObjectsPage(prefix, startAfter);
    for (const o of page.objects) if (o.Key) objects.push({ key: o.Key, lastModified: o.LastModified });
    if (!page.truncated || page.objects.length === 0) break;
    startAfter = page.objects[page.objects.length - 1].Key;
  }
  if (objects.length === 0) return { listed: 0, deleted: 0, failed: 0 };

  // Every row of this event, paged (an event can pass the 1,000-row cap).
  const rows = await readAllRows<{ id: string; overlay_hash: string | null }>(() =>
    db.from("images").select("id, overlay_hash").eq("event_id", eventId)
  );
  const rowHashById = new Map(rows.map((r) => [r.id.toLowerCase(), r.overlay_hash]));

  const stale = staleBrandedKeys(eventId, objects, rowHashById, Date.now());
  const { deleted, failedKeys } = await deleteR2Keys(stale);
  return { listed: objects.length, deleted, failed: failedKeys.length };
}
