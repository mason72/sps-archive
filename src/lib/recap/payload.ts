import { guestThumbKeys } from "@/lib/overlay/guest-thumbs";
import { createServiceClient } from "@/lib/supabase/server";
import { isGalleryUnlocked } from "@/lib/gallery/password-cookie";
import { getPresignedDownloadUrl } from "@/lib/r2/client";
import { DEFAULT_BRANDING } from "@/types/user-profile";
import { resolveShareImageScope, shareScopeIdFilter } from "@/lib/gallery/share-scope";
import { isBooksGuestShare } from "@/lib/books-integration/marker";
import { fetchMosaicPool, poolLeads, type TileRow } from "@/lib/cover/pool";
import { normalizeRecap } from "./normalize";
import { countDistinctPhotos, idChunks, readPhotoCountRows, type PhotoCount } from "./photo-count";

/** How long the page waits for the archive photo count before calling it unknown. */
const COUNT_DEADLINE_MS = 6000;
import type { SpsRecap } from "./types";

/**
 * Everything the recap page and the paste-ready cards show, resolved once for
 * a share slug. The slug IS the credential, as for the gallery: an inactive
 * or expired share resolves to nothing, and a password-protected share stays
 * locked until the same `gallery_auth_<slug>` cookie the gallery sets is
 * present. Owner views are not counted anywhere here; the recap page writes
 * nothing.
 *
 * Lead frames come through the share's scope and the same stack-deduped pool
 * the cover draws from, so a selection share never shows a frame outside its
 * picks, and a person with 14 frames appears once.
 */

export interface RecapLeadFrame {
  id: string;
  url: string;
  width: number | null;
  height: number | null;
  /** 0–100, where the subject is; null means center. */
  focalX: number | null;
  focalY: number | null;
}

export interface RecapBrand {
  businessName: string | null;
  logoUrl: string | null;
  website: string | null;
  accentColor: string;
}

export interface RecapPayload {
  slug: string;
  eventName: string;
  eventDate: string | null;
  /** The client's own logo, when they have added one; null shows the slot. */
  clientLogoUrl: string | null;
  clientName: string | null;
  photographer: RecapBrand;
  recap: SpsRecap | null;
  recapFetchedAt: string | null;
  archive: {
    /**
     * Distinct photos in this share's scope (versions of one frame count
     * once). Null when the read failed or was skipped: unknown, never 0.
     */
    photos: number | null;
    /** Of those, carrying the person's name (searchable by name). Null as above. */
    named: number | null;
    sections: number;
    /** AI renders in scope. */
    aiRenders: number;
  };
  leads: RecapLeadFrame[];
  /**
   * AI renders (SPS makes them on the spot from the guest's own frame; the
   * archive marks them by `sps_source_image_id`), spread across the event so
   * eight tiles are eight different looks. Empty when the event had none.
   */
  aiLeads: RecapLeadFrame[];
  galleryUrl: string;
}

export type RecapResolution =
  | { kind: "ok"; payload: RecapPayload }
  | { kind: "locked"; eventName: string; customMessage: string | null; photographer: RecapBrand }
  | { kind: "gone"; status: 404 | 410 };

export const CLIENT_LOGO_KEY_PREFIX = "recap/";

export interface RecapSettings {
  clientLogoKey?: string;
  clientName?: string;
}

/**
 * `events.settings.recap`, tolerated when absent or malformed.
 *
 * The logo key is honored only inside THIS event's folder. The settings merge
 * accepts any `recap` object, and a bare `recap/` prefix let one account point
 * its logo at another event's file, which the logo routes then presigned and
 * DELETED (pilot audit, 2026-11-14). Same pinning as `pinnedCoverLogoKey`.
 */
export function readRecapSettings(settings: unknown, eventId: string): RecapSettings {
  const s = ((settings ?? {}) as Record<string, unknown>).recap;
  if (!s || typeof s !== "object") return {};
  const r = s as Record<string, unknown>;
  return {
    clientLogoKey:
      typeof r.clientLogoKey === "string" && r.clientLogoKey.startsWith(`${CLIENT_LOGO_KEY_PREFIX}${eventId}/`) &&
        !r.clientLogoKey.includes("..")
        ? r.clientLogoKey
        : undefined,
    clientName: typeof r.clientName === "string" && r.clientName.trim() ? r.clientName.trim() : undefined,
  };
}

async function photographerBrand(userId: string | null): Promise<RecapBrand> {
  const supabase = createServiceClient();
  if (!userId) return { businessName: null, logoUrl: null, website: null, accentColor: DEFAULT_BRANDING.accentColor };
  const { data: profile } = await supabase
    .from("user_profiles")
    .select("business_name, logo_url, website, branding")
    .eq("user_id", userId)
    .maybeSingle();
  if (!profile) return { businessName: null, logoUrl: null, website: null, accentColor: DEFAULT_BRANDING.accentColor };
  const b = (profile.branding ?? {}) as Record<string, unknown>;
  const logoUrl = profile.logo_url
    ? profile.logo_url.startsWith(`branding/${userId}/`)
      ? await getPresignedDownloadUrl(profile.logo_url, 86400)
      : profile.logo_url.startsWith("branding/") ? null : profile.logo_url
    : null;
  return {
    businessName: profile.business_name,
    logoUrl,
    website: profile.website,
    accentColor: (b.accentColor as string) || DEFAULT_BRANDING.accentColor,
  };
}

export async function resolveRecap(
  slug: string,
  authCookie: string | undefined,
  appOrigin: string,
  leadCount = 12,
  /** The paste-ready card shows no archive counts, so it skips the read. */
  countPhotos = true
): Promise<RecapResolution> {
  const supabase = createServiceClient();

  const { data: share } = await supabase
    .from("shares")
    .select("id, event_id, expires_at, share_type, image_ids, section_id, password_hash, custom_message, parent_share_id")
    .eq("slug", slug)
    .eq("is_active", true)
    .maybeSingle();
  if (!share) return { kind: "gone", status: 404 };
  if (share.expires_at && new Date(share.expires_at) < new Date()) return { kind: "gone", status: 410 };
  // A link Books mailed to ONE guest (or one minted from it) is for that
  // guest's photos. The recap is the whole event's delivery report, so for
  // these links it does not exist. Before the password gate: a locked answer
  // would already name the event and the studio.
  if (await isBooksGuestShare(supabase, { slug, parent_share_id: share.parent_share_id })) {
    return { kind: "gone", status: 404 };
  }

  const scope = resolveShareImageScope(share);
  if (scope.kind === "none") return { kind: "gone", status: 404 };

  const { data: event } = await supabase
    .from("events")
    .select("id, name, event_date, user_id, settings, recap, recap_fetched_at")
    .eq("id", share.event_id)
    .maybeSingle();
  if (!event) return { kind: "gone", status: 404 };

  const photographer = await photographerBrand(event.user_id);

  if (!isGalleryUnlocked(authCookie, share)) {
    return { kind: "locked", eventName: event.name, customMessage: share.custom_message, photographer };
  }

  const selected = shareScopeIdFilter(scope);
  const recapSettings = readRecapSettings(event.settings, event.id);
  const clientLogoUrl = recapSettings.clientLogoKey
    ? await getPresignedDownloadUrl(recapSettings.clientLogoKey, 86400)
    : null;

  // Archive facts, in scope. Photos, not rows: one frame kept as two versions
  // (F1's framed export beside its clean print) is one photo (photo-count.ts).
  // Started here and awaited last, so it runs beside the lead and AI reads. A
  // failed read is logged and shown as unknown, never as 0 and never as a dead
  // page: the delivery numbers above it come from the snapshot and still hold.
  const countPromise: Promise<PhotoCount | null> = countPhotos
    ? readPhotoCountRows((ids) => {
        let q = supabase
          .from("images")
          .select("id, original_filename, parsed_name")
          .eq("event_id", event.id)
          .eq("thumbnail_generated", true)
          // Never a cover upload (a client logo; lesson 184).
          .eq("is_cover_upload", false)
          // A crew BTS copy (Scout) is not one of the client's photos.
          .eq("is_crew_bts", false);
        if (ids) q = q.in("id", ids);
        return q;
      }, selected)
        .then(countDistinctPhotos)
        .catch((err: unknown) => {
          // The event id, never the slug: the slug is the share's credential.
          // PostgREST throws a plain {message, …} object, not an Error.
          const message = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
          console.error("Recap photo count failed for event", event.id, message);
          return null;
        })
    : Promise.resolve(null);
  // A read that hangs must not hold the page until the function times out:
  // past the deadline the count is unknown, like a failed read.
  const countOrDeadline = Promise.race([
    countPromise,
    new Promise<null>((resolve) => {
      const t = setTimeout(() => {
        console.error("Recap photo count timed out for event", event.id);
        resolve(null);
      }, COUNT_DEADLINE_MS);
      void countPromise.finally(() => clearTimeout(t));
    }),
  ]);
  const sectionsPromise = supabase
    .from("sections")
    .select("id", { count: "exact", head: true })
    .eq("event_id", event.id);

  // Lead frames: the share's own pool, stack-deduped, first N, presigned. A
  // selection share's pool IS its picks (the section pool may hold none of
  // them, which showed a recap with no faces on Oktane's curated share).
  let pool: TileRow[];
  if (selected) {
    const picked: (TileRow & { media_type: string | null })[] = [];
    for (const chunk of idChunks([...selected])) {
      // Owner-scoped: a selection's ids were once stored unchecked, so a share
      // could list another account's photos and this public page served them
      // (pilot audit, 2026-11-14). Owner, not event: a TDP Website selection
      // legitimately holds TDP Work photos.
      const { data, error } = await supabase
        .from("images")
        .select("id, r2_key, parsed_name, original_filename, width, height, media_type, focal_x, focal_y, events!event_id!inner(user_id)")
        .in("id", chunk)
        .eq("events.user_id", event.user_id)
        .eq("thumbnail_generated", true);
      // A failed chunk leaves fewer lead frames, not a dead page; say so in the log.
      if (error) console.error("Recap lead read failed for event", event.id, error.message);
      picked.push(...((data ?? []) as (TileRow & { media_type: string | null })[]));
    }
    pool = picked.filter((t) => t.media_type !== "video");
  } else {
    pool = await fetchMosaicPool(event.id, share.section_id ?? undefined);
  }
  // Guest page: each frame is what that photo's gallery shows guests (its
  // overlay copy when one is live; held back when it has none yet). Look up
  // a few spares, THEN cut, so held-back photos do not shrink the strip.
  // Bounded at 3x the strip (36 ids), well inside one PostgREST URL.
  const candidates = poolLeads(pool).slice(0, leadCount * 3);
  const leadKeys = await guestThumbKeys(supabase, candidates);
  const leadRows = candidates.filter((t) => leadKeys.get(t.id)).slice(0, leadCount);
  const leads: RecapLeadFrame[] = await Promise.all(
    leadRows
      .map(async (t) => ({
        id: t.id,
        url: await getPresignedDownloadUrl(leadKeys.get(t.id)!, 3600),
        width: t.width,
        height: t.height,
        focalX: t.focal_x,
        focalY: t.focal_y,
      }))
  );

  // AI renders, in scope, spread evenly so the strip shows eight different looks.
  // A hand-picked set is read in id chunks and re-sorted, so the order and the
  // 1,000 cap are the same as one query over the whole set would give.
  type AiRow = { id: string; r2_key: string; width: number | null; height: number | null; focal_x: number | null; focal_y: number | null; created_at: string };
  const readAi = async (ids: string[] | null): Promise<AiRow[]> => {
    let q = supabase
      .from("images")
      .select("id, r2_key, width, height, focal_x, focal_y, created_at")
      .eq("event_id", event.id)
      .eq("thumbnail_generated", true)
      .not("sps_source_image_id", "is", null)
      .neq("media_type", "video");
    if (ids) q = q.in("id", ids);
    const { data, error } = await q
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(1000);
    if (error) console.error("Recap AI read failed for event", event.id, error.message);
    return (data ?? []) as AiRow[];
  };
  let aiAll: AiRow[];
  if (selected) {
    aiAll = [];
    for (const chunk of idChunks([...selected])) aiAll.push(...(await readAi(chunk)));
    aiAll.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    aiAll = aiAll.slice(0, 1000);
  } else {
    aiAll = await readAi(null);
  }
  // Spread a few spares across the set, drop what guests may not see, THEN
  // take eight evenly from what is left, so held-back renders do not shrink
  // the strip (24 ids at most: one PostgREST read).
  const spareWant = Math.min(24, aiAll.length);
  const spareStep = spareWant ? Math.max(1, Math.floor(aiAll.length / spareWant)) : 1;
  const spares = Array.from({ length: spareWant }, (_, i) => aiAll[i * spareStep]).filter(Boolean);
  const aiKeys = await guestThumbKeys(supabase, spares);
  const visible = spares.filter((t) => aiKeys.get(t.id));
  const aiWant = Math.min(8, visible.length);
  const aiStep = aiWant ? Math.max(1, Math.floor(visible.length / aiWant)) : 1;
  const aiPicked = Array.from({ length: aiWant }, (_, i) => visible[i * aiStep]).filter(Boolean);
  const aiLeads: RecapLeadFrame[] = await Promise.all(
    aiPicked.map(async (t) => ({
      id: t.id,
      url: await getPresignedDownloadUrl(aiKeys.get(t.id)!, 3600),
      width: t.width,
      height: t.height,
      focalX: t.focal_x,
      focalY: t.focal_y,
    }))
  );

  const [counted, { count: sections }] = await Promise.all([countOrDeadline, sectionsPromise]);

  return {
    kind: "ok",
    payload: {
      slug,
      eventName: event.name,
      eventDate: event.event_date,
      clientLogoUrl,
      clientName: recapSettings.clientName ?? null,
      photographer,
      recap: normalizeRecap(event.recap),
      recapFetchedAt: event.recap_fetched_at,
      archive: { photos: counted?.photos ?? null, named: counted?.named ?? null, sections: sections ?? 0, aiRenders: aiAll.length },
      leads,
      aiLeads,
      galleryUrl: `${appOrigin.replace(/\/$/, "")}/gallery/${slug}`,
    },
  };
}
