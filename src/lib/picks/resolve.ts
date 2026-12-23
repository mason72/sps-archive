import { createHash } from "node:crypto";
import type { createServiceClient } from "@/lib/supabase/server";
import { idChunks } from "@/lib/supabase/paged";
import { liveOverlay, type LiveOverlay } from "@/lib/overlay/state";
import { guestPhotoKeys, overlayServeFor } from "@/lib/overlay/serve";

type DB = ReturnType<typeof createServiceClient>;

/**
 * Picks: one link to hand-picked photos from any of the owner's galleries.
 *
 * This module is the ONLY answer to "may this photo appear on a picks link",
 * asked when a link is made and again on every view, because the answer can
 * change after the link is sent: a gallery gets a password, a photo is deleted.
 * A photo that stops qualifying disappears; it never becomes an error page.
 *
 * A picks page is a guest surface, so the guest rules apply (lib/overlay/serve):
 * a gallery with a live overlay gives its branded copies and holds back photos
 * that have none, and one with a per-photo download PIN gives nothing over 800 px.
 */

export const MAX_PICKS = 200;
export const MAX_TITLE = 120;
export const MAX_NOTE = 600;

export interface PickPhoto {
  id: string;
  eventId: string;
  /** What the owner sees while picking. */
  r2Key: string;
  /** What a visitor gets: 400 px, 800 px, and the file full screen is drawn from (null = stop at 800). */
  md: string;
  lg: string;
  full: string | null;
  width: number | null;
  height: number | null;
  dominantColor: string | null;
  mediaType: "image" | "video";
}

export interface EventFacts {
  name: string;
  /** Behind a password: its photos never leave through a picks link. */
  locked: boolean;
  /** Guests need a PIN to save a photo: a picks link stops at 800 px. */
  pinned: boolean;
  overlay: LiveOverlay | null;
}

/**
 * The name and lock state of the owner's events. An event that is missing from
 * the map is not theirs. A gallery counts as locked when EITHER place a
 * password lives says so: the event's sharing settings, or a live full share.
 * Throws on a failed read; "could not check" must never read as "not locked".
 */
export async function eventFacts(
  supabase: DB,
  userId: string,
  eventIds: readonly string[]
): Promise<Map<string, EventFacts>> {
  const facts = new Map<string, EventFacts>();
  await Promise.all(
    idChunks([...new Set(eventIds)]).map(async (chunk) => {
      const [events, shares] = await Promise.all([
        supabase.from("events").select("id, name, settings").eq("user_id", userId).in("id", chunk),
        supabase
          .from("shares")
          .select("event_id, password_hash, require_pin_individual")
          .in("event_id", chunk)
          .eq("share_type", "full")
          .eq("is_active", true),
      ]);
      if (events.error) throw events.error;
      if (shares.error) throw shares.error;
      const lockedByShare = new Set<string>();
      const pinned = new Set<string>();
      for (const s of shares.data ?? []) {
        if (s.password_hash) lockedByShare.add(s.event_id);
        if (s.require_pin_individual) pinned.add(s.event_id);
      }
      for (const e of events.data ?? []) {
        const sharing = ((e.settings ?? {}) as { sharing?: { password?: unknown } }).sharing;
        facts.set(e.id, {
          name: e.name,
          locked: !!sharing?.password || lockedByShare.has(e.id),
          pinned: pinned.has(e.id),
          overlay: liveOverlay(e.id, e.settings),
        });
      }
    })
  );
  return facts;
}

/**
 * The photos of a picks link, in the owner's order: theirs, displayable, not a
 * cover upload (a client's logo), and not from a password-protected gallery.
 */
export async function loadPickPhotos(
  supabase: DB,
  userId: string,
  imageIds: readonly string[]
): Promise<PickPhoto[]> {
  const ordered = [...new Set(imageIds)];
  const pages = await Promise.all(
    idChunks(ordered).map(async (chunk) => {
      const { data, error } = await supabase
        .from("images")
        .select("id, event_id, r2_key, width, height, dominant_color, media_type, overlay_hash, overlay_failed_hash")
        .in("id", chunk)
        .eq("thumbnail_generated", true)
        .eq("is_cover_upload", false);
      if (error) throw error;
      return data ?? [];
    })
  );
  const rows = pages.flat();
  const facts = await eventFacts(supabase, userId, rows.map((r) => r.event_id));

  const byId = new Map<string, PickPhoto>();
  for (const r of rows) {
    const event = facts.get(r.event_id);
    if (!event || event.locked) continue;
    const serve = overlayServeFor(event.overlay, r);
    if (serve.kind === "withheld") continue;
    const keys = guestPhotoKeys(r.event_id, r, serve, event.pinned);
    byId.set(r.id, {
      id: r.id,
      eventId: r.event_id,
      r2Key: r.r2_key,
      md: keys.md,
      lg: keys.lg,
      full: event.pinned || r.media_type === "video" ? null : keys.display,
      width: r.width,
      height: r.height,
      dominantColor: /^#[0-9a-fA-F]{6}$/.test(r.dominant_color ?? "") ? r.dominant_color : null,
      mediaType: r.media_type === "video" ? "video" : "image",
    });
  }
  return ordered.flatMap((id) => byId.get(id) ?? []);
}

/**
 * How a shared page names a photo. Never the image id, the R2 key or the
 * filename: keys end in names like "Jane Doe_26-04-29_Client_1.jpg", which tell
 * a stranger who the guest and the client were. Salted with the link's own id,
 * so the same photo on two links cannot be matched up either.
 */
export function photoRef(picksId: string, imageId: string): string {
  return createHash("sha256").update(`${picksId}:${imageId}`).digest("hex").slice(0, 20);
}

export interface PicksInput {
  title?: string;
  note?: string | null;
  imageIds?: string[];
  isActive?: boolean;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validate a create or edit body. Only the fields present are returned. */
export function parsePicksInput(body: unknown): { ok: true; value: PicksInput } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Invalid request" };
  const b = body as Record<string, unknown>;
  const value: PicksInput = {};
  if (b.title !== undefined) {
    const title = typeof b.title === "string" ? b.title.trim() : "";
    if (!title) return { ok: false, error: "Give the link a title" };
    if (title.length > MAX_TITLE) return { ok: false, error: `Keep the title under ${MAX_TITLE} characters` };
    value.title = title;
  }
  if (b.note !== undefined) {
    if (b.note !== null && typeof b.note !== "string") return { ok: false, error: "Invalid note" };
    const note = (b.note ?? "").trim();
    if (note.length > MAX_NOTE) return { ok: false, error: `Keep the note under ${MAX_NOTE} characters` };
    value.note = note || null;
  }
  if (b.imageIds !== undefined) {
    if (!Array.isArray(b.imageIds) || !b.imageIds.every((id) => typeof id === "string" && UUID.test(id))) {
      return { ok: false, error: "Invalid photos" };
    }
    const ids = [...new Set((b.imageIds as string[]).map((id) => id.toLowerCase()))];
    if (!ids.length) return { ok: false, error: "Pick at least one photo" };
    if (ids.length > MAX_PICKS) return { ok: false, error: `A link holds up to ${MAX_PICKS} photos` };
    value.imageIds = ids;
  }
  if (b.isActive !== undefined) {
    if (typeof b.isActive !== "boolean") return { ok: false, error: "Invalid request" };
    value.isActive = b.isActive;
  }
  return { ok: true, value };
}
