/**
 * A guest's own photos, as a gallery link, for TDP Books.
 *
 * Books (the studio's proposal and inbox app) hears from a guest who wants the
 * photos taken of them at an event. It knows the SimplePhotoShare event and
 * which SPS photos are theirs; this turns that into an ordinary `selection`
 * share on the Pixeltrunk copy of the event, plus the event's main gallery
 * link when one is already open.
 *
 * Rules this file owns:
 *
 *  - OWNER-SCOPED. Only events of the studio account (whoever owns the
 *    `tdp-website` gallery, the same rule the Scout integration uses) are ever
 *    looked at. Another account's event with the same SPS id is "not here".
 *  - ONE SHARE PER (event, guest), with no new column. The share's slug is
 *    DERIVED: an HMAC of the event id and Books' opaque guest key under the
 *    server's integration secret. The same guest asking twice computes the
 *    same slug, so the lookup is one indexed read and the unique index on
 *    `shares.slug` settles a race. The guest key itself is never stored, and
 *    without the secret a slug cannot be computed from one.
 *  - THE EVENT'S POSTURE APPLIES, exactly as it does to a selection share the
 *    owner makes from the share dialog (`useEventDefaults`): password, download
 *    PIN, allow-download, allow-favorites and expiry all come from
 *    `settings.sharing`. The password is hashed here and never returned.
 *  - A SHARE THE OWNER SWITCHED OFF STAYS OFF. A later request mints the next
 *    "generation" of the slug instead of reviving the dead link.
 *  - A READ ERROR THROWS. It is never reported as "no photos".
 */
import { createHmac } from "node:crypto";
import type { createServiceClient } from "@/lib/supabase/server";
import { hashPassword } from "@/lib/shares/hash";
import {
  DEFAULT_SHARING_SETTINGS,
  resolveSharePins,
  type SharingSettings,
} from "@/types/event-settings";
import { readSpsEventId } from "@/lib/sps-integration/event-link";
import { WEBSITE_EVENT_SLUG } from "@/lib/site/gallery";

export type BooksDb = ReturnType<typeof createServiceClient>;

/** A failure with a status Books should see (anything else is a plain 500). */
export class BooksIntegrationError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "BooksIntegrationError";
  }
}

// ── input ──────────────────────────────────────────────────────────────────

export const MAX_GUEST_SHARE_IMAGES = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Hash-shaped: hex, base64 or base64url, with an optional "sha256:" style prefix. No "@", no spaces. */
const GUEST_KEY = /^[A-Za-z0-9_\-+/=.:]{16,128}$/;
const LABEL_MAX = 80;

export interface GuestShareInput {
  spsEventId: string;
  /** De-duplicated, lower-cased, in the order Books sent them. */
  spsImageIds: string[];
  guestKey: string;
  label: string | null;
}

export type ParsedGuestShare =
  | { ok: true; value: GuestShareInput }
  | { ok: false; error: string };

/** Pure: the request body, or the reason it is refused (the route answers 400). */
export function parseGuestShareBody(raw: unknown): ParsedGuestShare {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Body must be a JSON object." };
  }
  const b = raw as Record<string, unknown>;
  if (typeof b.spsEventId !== "string" || !UUID.test(b.spsEventId)) {
    return { ok: false, error: "spsEventId must be a uuid." };
  }
  if (!Array.isArray(b.spsImageIds)) {
    return { ok: false, error: "spsImageIds must be an array of uuids." };
  }
  if (b.spsImageIds.length > MAX_GUEST_SHARE_IMAGES) {
    return { ok: false, error: `spsImageIds holds at most ${MAX_GUEST_SHARE_IMAGES} ids.` };
  }
  if (!b.spsImageIds.every((v) => typeof v === "string" && UUID.test(v))) {
    return { ok: false, error: "spsImageIds must be an array of uuids." };
  }
  if (typeof b.guestKey !== "string" || !GUEST_KEY.test(b.guestKey)) {
    return {
      ok: false,
      error: "guestKey must be an opaque hash of 16 to 128 characters (never an email address).",
    };
  }
  let label: string | null = null;
  if (b.label !== undefined && b.label !== null) {
    if (typeof b.label !== "string" || b.label.length > LABEL_MAX) {
      return { ok: false, error: `label must be a string of at most ${LABEL_MAX} characters.` };
    }
    label = b.label.trim() || null;
  }
  return {
    ok: true,
    value: {
      spsEventId: b.spsEventId.toLowerCase(),
      spsImageIds: [...new Set((b.spsImageIds as string[]).map((id) => id.toLowerCase()))],
      guestKey: b.guestKey,
      label,
    },
  };
}

// ── links ──────────────────────────────────────────────────────────────────

const PRODUCTION_APP_URL = "https://app.pixeltrunk.com";

/**
 * Where gallery links point. `NEXT_PUBLIC_APP_URL` as everywhere else, with one
 * extra rule because these links are emailed to guests by another system: in a
 * production build, a value that is not https or that names this machine
 * (localhost, a loopback or private address, a .local name) is replaced by the
 * production address. A misconfigured deploy must not mail out localhost.
 */
export function booksPublicBaseUrl(
  env: { NEXT_PUBLIC_APP_URL?: string; NODE_ENV?: string } = process.env
): string {
  const raw = (env.NEXT_PUBLIC_APP_URL ?? "").trim().replace(/\/+$/, "");
  if (!raw) return PRODUCTION_APP_URL;
  if (env.NODE_ENV !== "production") return raw;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || isLocalHostname(u.hostname)) return PRODUCTION_APP_URL;
    return u.origin;
  } catch {
    return PRODUCTION_APP_URL;
  }
}

function isLocalHostname(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h === "::1" ||
    h === "0.0.0.0" ||
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

/** How many times a guest's link can be re-minted after the owner switches one off. */
export const MAX_SLUG_GENERATIONS = 8;

/**
 * The slug for one guest at one event: 96 bits of an HMAC, in the alphabet
 * nanoid slugs already use. Longer than an owner's 10-character slug, and not
 * computable without the server's secret.
 */
export function guestShareSlug(
  secret: string,
  eventId: string,
  guestKey: string,
  generation = 0
): string {
  if (!secret) throw new Error("guestShareSlug needs the integration secret");
  return createHmac("sha256", secret)
    .update(`books-guest-share:v1|${eventId}|${guestKey}|${generation}`)
    .digest("base64url")
    .slice(0, 16);
}

// ── the work ───────────────────────────────────────────────────────────────

export type GuestShareStatus =
  | "ok"
  | "event_not_on_pixeltrunk"
  | "no_photos_matched"
  /** The event's own share expiry has passed, so no new link is made for it. */
  | "sharing_expired";

export interface GuestShareResponse {
  status: GuestShareStatus;
  event?: { id: string; name: string; eventDate: string | null };
  share?: {
    url: string;
    imageCount: number;
    passwordProtected: boolean;
    expiresAt: string | null;
  } | null;
  gallery?: { url: string; passwordProtected: boolean; selfieSearch: boolean } | null;
  unmatchedCount?: number;
}

export interface GuestShareOutcome {
  body: GuestShareResponse;
  /** Ids and counts only, for the route's log line and the activity log. */
  audit: {
    ownerId: string;
    eventId: string | null;
    shareId: string | null;
    created: boolean;
    updated: boolean;
    matched: number;
    unmatched: number;
  };
}

export interface GuestShareOptions {
  /** `BOOKS_INTEGRATION_KEY`: also the key the slugs are derived under. */
  secret: string;
  baseUrl: string;
  /** "Find my photos" for an event: `selfieSearchAvailable` in the route. */
  selfieSearch: (
    db: BooksDb,
    eventId: string,
    sharing: { selfieSearch?: boolean } | null | undefined
  ) => Promise<boolean>;
  now?: Date;
}

const IN_CHUNK = 100;
const isUniqueViolation = (e: { code?: string } | null) => e?.code === "23505";
const SHARE_COLUMNS =
  "id, slug, event_id, share_type, image_ids, password_hash, expires_at, is_active";

interface ShareRow {
  id: string;
  slug: string;
  event_id: string;
  share_type: string;
  image_ids: string[] | null;
  password_hash: string | null;
  expires_at: string | null;
  is_active: boolean;
}

/** The studio account: whoever owns the `tdp-website` gallery (the Scout rule). */
export async function loadStudioOwnerId(db: BooksDb): Promise<string> {
  const { data, error } = await db
    .from("events")
    .select("user_id")
    .eq("slug", WEBSITE_EVENT_SLUG)
    .maybeSingle();
  if (error) throw error;
  if (!data?.user_id) {
    throw new BooksIntegrationError(
      `No "${WEBSITE_EVENT_SLUG}" gallery exists, so the Books integration has no owner account.`,
      503
    );
  }
  return data.user_id;
}

const isPast = (iso: string | null | undefined, now: Date) =>
  !!iso && new Date(iso).getTime() < now.getTime();

const toIso = (v: string | null | undefined): string | null => {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().join(",") === [...b].sort().join(",");

async function readShare(db: BooksDb, slug: string): Promise<ShareRow | null> {
  const { data, error } = await db
    .from("shares")
    .select(SHARE_COLUMNS)
    .eq("slug", slug)
    .maybeSingle();
  if (error) throw error;
  return (data as ShareRow | null) ?? null;
}

export async function resolveGuestShare(
  db: BooksDb,
  input: GuestShareInput,
  opts: GuestShareOptions
): Promise<GuestShareOutcome> {
  const now = opts.now ?? new Date();
  const ownerId = await loadStudioOwnerId(db);
  const audit: GuestShareOutcome["audit"] = {
    ownerId,
    eventId: null,
    shareId: null,
    created: false,
    updated: false,
    matched: 0,
    unmatched: input.spsImageIds.length,
  };

  // ── 1. the Pixeltrunk event linked to this SPS event, in the studio account ──
  // Filtered on the key itself (PostgREST caps an unfiltered read at 1,000
  // rows). The link route keeps it to one event per SPS id; if two ever
  // exist, the older one is the original pull.
  const { data: events, error: eventErr } = await db
    .from("events")
    .select("id, name, event_date, settings, created_at")
    .eq("user_id", ownerId)
    .eq("settings->>spsEventId", input.spsEventId)
    .order("created_at", { ascending: true })
    .limit(2);
  if (eventErr) throw eventErr;
  const event = (events ?? []).find(
    (e) => readSpsEventId(e.settings as Record<string, unknown>) === input.spsEventId
  );
  if (!event) return { body: { status: "event_not_on_pixeltrunk" }, audit };
  audit.eventId = event.id;

  const sharing: SharingSettings = {
    ...DEFAULT_SHARING_SETTINGS,
    ...(((event.settings ?? {}) as { sharing?: Partial<SharingSettings> }).sharing ?? {}),
  };
  const eventOut = { id: event.id, name: event.name, eventDate: event.event_date ?? null };

  // ── 2. SPS photo ids → Pixeltrunk image ids, inside this event only ──
  const bySpsId = new Map<string, string>();
  for (let i = 0; i < input.spsImageIds.length; i += IN_CHUNK) {
    const { data, error } = await db
      .from("images")
      .select("id, sps_image_id")
      .eq("event_id", event.id)
      .in("sps_image_id", input.spsImageIds.slice(i, i + IN_CHUNK));
    if (error) throw error;
    for (const row of data ?? []) {
      if (row.sps_image_id) bySpsId.set(String(row.sps_image_id).toLowerCase(), row.id);
    }
  }
  // Books' order, each photo once.
  const imageIds = [
    ...new Set(
      input.spsImageIds.map((id) => bySpsId.get(id)).filter((id): id is string => !!id)
    ),
  ];
  audit.matched = imageIds.length;
  audit.unmatched = input.spsImageIds.filter((id) => !bySpsId.has(id)).length;

  // ── 4. the event's main gallery, when one is already open (never created) ──
  const gallery = await findOpenGallery(db, event.id, sharing, opts, now);

  const done = (
    status: GuestShareStatus,
    share: GuestShareResponse["share"]
  ): GuestShareOutcome => ({
    body: { status, event: eventOut, share, gallery, unmatchedCount: audit.unmatched },
    audit,
  });

  if (imageIds.length === 0) return done("no_photos_matched", null);

  // ── 3. one selection share per (event, guest) ──
  const shareOut = (row: ShareRow, count: number) => ({
    url: `${opts.baseUrl}/gallery/${row.slug}`,
    imageCount: count,
    passwordProtected: !!row.password_hash,
    expiresAt: toIso(row.expires_at),
  });

  for (let generation = 0; generation < MAX_SLUG_GENERATIONS; generation++) {
    const slug = guestShareSlug(opts.secret, event.id, input.guestKey, generation);
    let existing = await readShare(db, slug);

    if (!existing) {
      // The event's own expiry has passed: the owner closed sharing, and a
      // link minted now would be dead on arrival.
      if (isPast(sharing.expiresAt, now)) return done("sharing_expired", null);

      const pins = resolveSharePins({ useEventDefaults: true, event: sharing });
      const { data: minted, error: mintErr } = await db
        .from("shares")
        .insert({
          event_id: event.id,
          slug,
          share_type: "selection",
          image_ids: imageIds,
          password_hash: sharing.password ? await hashPassword(sharing.password) : null,
          allow_download: sharing.allowDownload,
          allow_favorites: sharing.allowFavorites,
          expires_at: sharing.expiresAt || null,
          download_pin: pins.downloadPin || null,
          require_pin_bulk: pins.requirePinBulk,
          require_pin_individual: pins.requirePinIndividual,
          // Not the event's greeting: that was written for the whole gallery's
          // audience, not for one person's photos (same call as guest-minted links).
          custom_message: null,
          is_active: true,
        })
        .select(SHARE_COLUMNS)
        .single();
      if (!mintErr) {
        const row = minted as ShareRow;
        audit.shareId = row.id;
        audit.created = true;
        return done("ok", shareOut(row, imageIds.length));
      }
      // A concurrent request for the same guest won the slug: use its row.
      if (!isUniqueViolation(mintErr)) throw mintErr;
      existing = await readShare(db, slug);
      if (!existing) throw mintErr;
    }

    if (existing.event_id !== event.id || existing.share_type !== "selection") {
      // Not reachable by construction (the event id is inside the HMAC). If it
      // ever happens, never hand this guest a link to something else.
      throw new Error("Books guest share: derived slug belongs to a different share");
    }
    // Switched off by the owner, or expired: leave it, and try the next slug.
    if (!existing.is_active || isPast(existing.expires_at, now)) continue;

    audit.shareId = existing.id;
    if (!sameSet(existing.image_ids ?? [], imageIds)) {
      const { error: upErr } = await db
        .from("shares")
        .update({ image_ids: imageIds })
        .eq("id", existing.id);
      if (upErr) throw upErr;
      audit.updated = true;
    }
    return done("ok", shareOut(existing, imageIds.length));
  }

  throw new BooksIntegrationError(
    "This guest's link has been switched off too many times to make another.",
    409
  );
}

/**
 * The link the app already treats as the event's gallery: its newest active
 * `full` share (the pick the share and recap screens make), skipping expired
 * ones. Null when there is none; this never creates a share.
 */
async function findOpenGallery(
  db: BooksDb,
  eventId: string,
  sharing: SharingSettings,
  opts: GuestShareOptions,
  now: Date
): Promise<GuestShareResponse["gallery"]> {
  const { data, error } = await db
    .from("shares")
    .select("slug, password_hash, expires_at, created_at")
    .eq("event_id", eventId)
    .eq("share_type", "full")
    .eq("is_active", true)
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) throw error;
  const open = (data ?? []).find((s) => !isPast(s.expires_at, now));
  if (!open) return null;
  return {
    url: `${opts.baseUrl}/gallery/${open.slug}`,
    passwordProtected: !!open.password_hash,
    selfieSearch: await opts.selfieSearch(db, eventId, sharing),
  };
}
