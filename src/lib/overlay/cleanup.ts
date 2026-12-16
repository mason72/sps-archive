/**
 * Remove an event's branded copies that no photo uses any more: the previous
 * look after a settings change, copies of photos moved to another gallery or
 * deleted, and copies of a look that failed half-way.
 *
 * Run by the Inngest `overlay-cleanup` function, debounced an hour after the
 * last render, so a guest with the gallery open on the old look keeps working.
 * Rules that make it safe:
 *   1. A copy is kept when its photo's row (in THIS event) names its hash.
 *   2. Copies of the CURRENT look are never deleted for a photo still in the
 *      gallery: the render job uploads a copy BEFORE it writes the row.
 *   3. A copy written in the last hour is kept whatever the rows say.
 *   4. It never runs at the same time as a render (one Inngest lane), so the
 *      rows it reads cannot be half-way through a render.
 *   5. A failed read throws, and nothing is deleted.
 */
import { createServiceClient } from "@/lib/supabase/server";
import { deleteR2Keys, listObjectsPage } from "@/lib/r2/client";
import { readAllRows } from "@/lib/supabase/paged";
import { liveOverlay } from "./state";

const KEY_RE = /^events\/([0-9a-f-]{36})\/branded\/([0-9a-f]{16})\/(full|lg|md)\/([0-9a-f-]{36})\.jpg$/i;
export const CLEANUP_MIN_AGE_MS = 60 * 60 * 1000;

/** Which listed copies to delete. Pure, so the rules above are tested directly. */
export function staleBrandedKeys(
  eventId: string,
  objects: { key: string; lastModified: Date | undefined }[],
  rowHashById: Map<string, string | null>,
  now: number,
  liveHash: string | null
): string[] {
  const out: string[] = [];
  for (const o of objects) {
    const m = KEY_RE.exec(o.key);
    // Anything not shaped like a branded copy of THIS event is left alone.
    if (!m || m[1].toLowerCase() !== eventId.toLowerCase()) continue;
    const [, , hash, , imageId] = m;
    const id = imageId.toLowerCase();
    // The look in force is kept for every photo still in this gallery; a
    // photo that left (moved, deleted) has no use for any copy here.
    if (hash === liveHash && rowHashById.has(id)) continue;
    if (!o.lastModified || now - o.lastModified.getTime() < CLEANUP_MIN_AGE_MS) continue;
    if (rowHashById.get(id) === hash) continue;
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

  // Read AFTER the rows: the look in force now is never deleted, even if it
  // changed (back) while this ran.
  const { data: ev, error: evErr } = await db.from("events").select("settings").eq("id", eventId).maybeSingle();
  if (evErr) throw evErr;
  const liveHash = ev ? (liveOverlay(eventId, ev.settings)?.hash ?? null) : null;

  const stale = staleBrandedKeys(eventId, objects, rowHashById, Date.now(), liveHash);
  const { deleted, failedKeys } = await deleteR2Keys(stale);
  return { listed: objects.length, deleted, failed: failedKeys.length };
}
