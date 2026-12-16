/**
 * The 400 px guest thumbnail key for a handful of photos, by the overlay of
 * the gallery each photo LIVES in (a selection share can hold photos from
 * another of the owner's galleries). For guest pages that sign a few photos
 * outside the gallery payload: the recap page's lead frames and AI looks.
 *
 * Fails closed, as serve.ts does: a photo held back by its gallery's overlay
 * maps to null (the caller drops it), and a failed read THROWS instead of
 * reading as "no overlay", which would hand out the clean photo.
 */
import { getThumbnailKey } from "@/lib/r2/client";
import { createServiceClient } from "@/lib/supabase/server";
import { guestPhotoKeys, overlayServeFor } from "./serve";
import { liveOverlay } from "./state";

type Db = ReturnType<typeof createServiceClient>;

export async function guestThumbKeys(
  db: Db,
  photos: { id: string; r2_key: string }[]
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (photos.length === 0) return out;

  // In chunks of 100: an `in()` list is a GET URL, and ~500 uuids fail.
  const rows: { id: string; event_id: string; media_type: string | null; overlay_hash: string | null }[] = [];
  for (let i = 0; i < photos.length; i += 100) {
    const ids = photos.slice(i, i + 100).map((p) => p.id);
    const { data, error } = await db
      .from("images")
      .select("id, event_id, media_type, overlay_hash")
      .in("id", ids);
    if (error) throw new Error(`guestThumbKeys: image read failed: ${error.message}`);
    rows.push(...(data ?? []));
  }
  const byId = new Map(rows.map((r) => [r.id, r]));

  const eventIds = [...new Set(rows.map((r) => r.event_id))];
  const { data: events, error: evErr } = await db
    .from("events")
    .select("id, settings")
    .in("id", eventIds);
  if (evErr) throw new Error(`guestThumbKeys: event read failed: ${evErr.message}`);
  const liveByEvent = new Map((events ?? []).map((e) => [e.id, liveOverlay(e.id, e.settings)]));

  for (const p of photos) {
    const row = byId.get(p.id);
    // Gone since the caller read it, or its gallery could not be read: hold it back.
    if (!row || !liveByEvent.has(row.event_id)) {
      out.set(p.id, null);
      continue;
    }
    const serve = overlayServeFor(liveByEvent.get(row.event_id) ?? null, row);
    out.set(
      p.id,
      serve.kind === "withheld"
        ? null
        : serve.kind === "branded"
          ? guestPhotoKeys(row.event_id, { id: p.id, r2_key: p.r2_key }, serve, false).md
          : getThumbnailKey(p.r2_key, "thumb-md")
    );
  }
  return out;
}
