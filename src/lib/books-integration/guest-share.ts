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
 *    DERIVED: an HMAC of the event id and Books' opaque guest key under a
 *    secret of its own (`BOOKS_GUEST_SLUG_SECRET`, not the auth key, so the
 *    auth key can be rotated without orphaning every link). The same guest
 *    asking twice computes the same slug, so the lookup is one indexed read
 *    and the unique index on `shares.slug` settles a race. The guest key
 *    itself is never stored, and without the secret a slug cannot be computed
 *    from one. The slug's `bk-` prefix is also how the rest of the app knows
 *    a Books share (`marker.ts`).
 *  - THE EVENT'S POSTURE APPLIES, as it does to a selection share the owner
 *    makes from the share dialog: password, allow-download, allow-favorites
 *    and expiry all come from `settings.sharing`, at the mint AND on every
 *    later request for the same guest. The password is hashed here and never
 *    returned.
 *  - NO DOWNLOAD PIN, EVER (Mason, 2026-12-07: "download all for custom
 *    galleries like that should not require a pin, even if the whole gallery
 *    does"). A guest's own handful of photos is not the gallery, and the PIN
 *    is the gallery-wide download secret (lesson 103). The mint writes none,
 *    every later request clears one that got there, and the event's download-PIN
 *    write-through skips these links (`shares/pin-write-through.ts`).
 *  - A SWITCHED-OFF LINK AND A CLOSED EVENT ARE ANSWERED FIRST, before "no
 *    photos matched": that answer carries the event's main gallery link.
 *  - A SHARE THE OWNER SWITCHED OFF STAYS OFF, and so does one past its own
 *    expiry. Nothing is minted in its place: the answer is `link_disabled`
 *    (HTTP 409) until a person switches the share back on.
 *  - PHOTOS TAKEN OUT OF A GUEST'S SET LEAVE THE LINKS MINTED FROM IT TOO.
 *  - A READ ERROR THROWS. It is never reported as "no photos". A failed WRITE
 *    throws its code and message only: the row holds a password hash and PIN.
 */
import { createHmac } from "node:crypto";
import type { createServiceClient } from "@/lib/supabase/server";
import { hashPassword, verifyPassword } from "@/lib/shares/hash";
import { DEFAULT_SHARING_SETTINGS, type SharingSettings } from "@/types/event-settings";
import { readSpsEventId } from "@/lib/sps-integration/event-link";
import { WEBSITE_EVENT_SLUG } from "@/lib/site/gallery";
import { BOOKS_GUEST_SLUG_PREFIX } from "./marker";

export type BooksDb = ReturnType<typeof createServiceClient>;

/** A failure with a status Books should see (anything else is a plain 500). */
export class BooksIntegrationError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "BooksIntegrationError";
  }
}

// ── input ──────────────────────────────────────────────────────────────────

/**
 * The gallery readers put a selection share's whole id list into one `.in()`
 * URL (about 37 characters an id), so the set has to stay small.
 */
export const MAX_GUEST_SHARE_IMAGES = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Hash-shaped: hex, base64 or base64url, with an optional "sha256:" style prefix. No "@", no spaces. */
export const GUEST_KEY = /^[A-Za-z0-9_\-+/=.:]{16,128}$/;
export const LABEL_MAX = 80;

export interface GuestShareInput {
  spsEventId: string;
  /** De-duplicated, lower-cased, in the order Books sent them. */
  spsImageIds: string[];
  guestKey: string;
  label: string | null;
}

export type ParsedGuestShare =
  | { ok: true; value: GuestShareInput }
  | { ok: false; error: string; code: "invalid_body" | "too_many_photos" };

/** Pure: the request body, or the reason it is refused (the route answers 400). */
export function parseGuestShareBody(raw: unknown): ParsedGuestShare {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Body must be a JSON object.", code: "invalid_body" };
  }
  const b = raw as Record<string, unknown>;
  if (typeof b.spsEventId !== "string" || !UUID.test(b.spsEventId)) {
    return { ok: false, error: "spsEventId must be a uuid.", code: "invalid_body" };
  }
  if (!Array.isArray(b.spsImageIds)) {
    return { ok: false, error: "spsImageIds must be an array of uuids.", code: "invalid_body" };
  }
  if (b.spsImageIds.length > MAX_GUEST_SHARE_IMAGES) {
    return {
      ok: false,
      error: `spsImageIds holds at most ${MAX_GUEST_SHARE_IMAGES} ids.`,
      code: "too_many_photos",
    };
  }
  if (!b.spsImageIds.every((v) => typeof v === "string" && UUID.test(v))) {
    return { ok: false, error: "spsImageIds must be an array of uuids.", code: "invalid_body" };
  }
  if (typeof b.guestKey !== "string" || !GUEST_KEY.test(b.guestKey)) {
    return {
      ok: false,
      error: "guestKey must be an opaque hash of 16 to 128 characters (never an email address).",
      code: "invalid_body",
    };
  }
  let label: string | null = null;
  if (b.label !== undefined && b.label !== null) {
    if (typeof b.label !== "string" || b.label.length > LABEL_MAX) {
      return { ok: false, error: `label must be a string of at most ${LABEL_MAX} characters.`, code: "invalid_body" };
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
 * Where gallery links point. These links are emailed to guests by another
 * system, so a production build answers with the production address or not at
 * all: `NEXT_PUBLIC_APP_URL` unset means production, and any other value
 * (a preview host, http, localhost) is a refusal, never a mailed link.
 * Outside a production build the configured address is used as it is.
 */
export function booksPublicBaseUrl(
  env: { NEXT_PUBLIC_APP_URL?: string; NODE_ENV?: string } = process.env
): string {
  const raw = (env.NEXT_PUBLIC_APP_URL ?? "").trim().replace(/\/+$/, "");
  if (!raw) return PRODUCTION_APP_URL;
  if (env.NODE_ENV !== "production") return raw;
  let origin: string | null = null;
  try {
    origin = new URL(raw).origin;
  } catch {
    origin = null;
  }
  if (origin !== PRODUCTION_APP_URL) {
    throw new BooksIntegrationError(
      "NEXT_PUBLIC_APP_URL is not the production address, so no guest link can be made on this server.",
      503
    );
  }
  return PRODUCTION_APP_URL;
}

/**
 * The slug for one guest at one event: `bk-` plus 96 bits of an HMAC, in the
 * alphabet nanoid slugs already use. Longer than an owner's 10-character slug,
 * and not computable without the server's slug secret. One slug per (event,
 * guest), for good: there is no second "generation" (the trailing `|0` is the
 * fixed generation the first version of this derivation carried).
 */
export function guestShareSlug(secret: string, eventId: string, guestKey: string): string {
  if (!secret) throw new Error("guestShareSlug needs the slug secret");
  return (
    BOOKS_GUEST_SLUG_PREFIX +
    createHmac("sha256", secret)
      .update(`books-guest-share:v1|${eventId}|${guestKey}|0`)
      .digest("base64url")
      .slice(0, 16)
  );
}

// ── the work ───────────────────────────────────────────────────────────────

export type GuestShareStatus =
  | "ok"
  | "event_not_on_pixeltrunk"
  | "no_photos_matched"
  /** The event's own share expiry has passed, so no link is made or handed out. */
  | "sharing_expired"
  /**
   * This guest's share exists and is switched off, or is past its own expiry.
   * Nothing is minted in its place. The route answers 409.
   */
  | "link_disabled";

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
  /** `BOOKS_GUEST_SLUG_SECRET`: the key the slugs are derived under. */
  slugSecret: string;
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
  "id, slug, event_id, share_type, image_ids, password_hash, expires_at, is_active, " +
  "allow_download, allow_favorites, download_pin, require_pin_bulk, require_pin_individual";

/**
 * A failed write to `shares`, carrying the database's code and message and
 * NOTHING else. PostgREST's `details` for a rejected row is the row itself
 * ("Failing row contains (...)"), which here includes the password hash and
 * the download PIN, and the error alarm stores and emails whatever it is given.
 */
export class BooksShareWriteError extends Error {
  readonly code: string | null;
  constructor(op: "insert" | "update", error: { code?: unknown; message?: unknown } | null) {
    const code = typeof error?.code === "string" && error.code ? error.code : null;
    const message = typeof error?.message === "string" && error.message ? error.message : "no message";
    super(`Books guest share ${op} failed: ${message}${code ? ` (code ${code})` : ""}`);
    this.name = "BooksShareWriteError";
    this.code = code;
  }
}

interface ShareRow {
  id: string;
  slug: string;
  event_id: string;
  share_type: string;
  image_ids: string[] | null;
  password_hash: string | null;
  expires_at: string | null;
  is_active: boolean;
  allow_download: boolean | null;
  allow_favorites: boolean | null;
  download_pin: string | null;
  require_pin_bulk: boolean | null;
  require_pin_individual: boolean | null;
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

export const isPast = (iso: string | null | undefined, now: Date) =>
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

  const sharing = eventSharing(event.settings);
  const eventOut = { id: event.id, name: event.name, eventDate: event.event_date ?? null };

  // ── 2. SPS photo ids → Pixeltrunk image ids, inside this event only ──
  // The same read says which of them the gallery would show today: a photo is
  // displayable once its thumbnail exists, and a cover upload (a client logo)
  // never is (`readGalleryImageRows` and the gallery route's own filter).
  const bySpsId = new Map<string, string>();
  const displayable = new Set<string>();
  for (let i = 0; i < input.spsImageIds.length; i += IN_CHUNK) {
    const { data, error } = await db
      .from("images")
      .select("id, sps_image_id, thumbnail_generated, is_cover_upload")
      .eq("event_id", event.id)
      .in("sps_image_id", input.spsImageIds.slice(i, i + IN_CHUNK));
    if (error) throw error;
    for (const row of data ?? []) {
      if (!row.sps_image_id) continue;
      bySpsId.set(String(row.sps_image_id).toLowerCase(), row.id);
      if (row.thumbnail_generated === true && !row.is_cover_upload) displayable.add(row.id);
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

  // ── 3. one selection share per (event, guest): the shared rules ──
  // ── 4. the event's main gallery, when one is already open (never created),
  //       read before any write and only once the share and event are open ──
  let gallery: GuestShareResponse["gallery"] = null;
  const result = await upsertGuestSelectionShare(
    db,
    {
      eventId: event.id,
      sharing,
      imageIds,
      // What the guest will see when they open the link, not what the share holds.
      shownCount: imageIds.filter((id) => displayable.has(id)).length,
      guestKey: input.guestKey,
    },
    {
      slugSecret: opts.slugSecret,
      baseUrl: opts.baseUrl,
      now,
      beforeWrite: async () => {
        gallery = await findOpenGallery(db, event.id, sharing, opts, now);
      },
    }
  );
  audit.shareId = result.shareId;
  audit.created = result.created;
  audit.updated = result.updated;

  // Switched off, expired or gone: nothing about the event goes back either.
  if (result.status === "link_disabled") return { body: { status: "link_disabled" }, audit };
  if (result.status === "too_many_photos") {
    // Not reachable: the body holds at most MAX_GUEST_SHARE_IMAGES ids.
    throw new Error("Books guest share: more photos than a guest share holds");
  }

  // Null for an event whose sharing the owner closed (never read).
  return {
    body: { status: result.status, event: eventOut, share: result.share, gallery, unmatchedCount: audit.unmatched },
    audit,
  };
}

/** The event's sharing posture: `settings.sharing` over the defaults. */
export function eventSharing(settings: unknown): SharingSettings {
  return {
    ...DEFAULT_SHARING_SETTINGS,
    ...(((settings ?? {}) as { sharing?: Partial<SharingSettings> }).sharing ?? {}),
  };
}

// ── the guest's selection share (shared by guest-share and guest-find) ──────

export interface GuestSelectionInput {
  /** A studio event the caller has already scoped to the owner. */
  eventId: string;
  /** The event's posture (`eventSharing`). */
  sharing: SharingSettings;
  /** Pixeltrunk image ids inside `eventId`, in the order wanted, each once. */
  imageIds: string[];
  /** How many of `imageIds` the gallery shows today (thumbnail made, not a cover upload). */
  shownCount: number;
  /** Books' opaque guest key. Never stored: only the slug derived from it is. */
  guestKey: string;
}

export interface GuestSelectionResult {
  status: "ok" | "no_photos_matched" | "sharing_expired" | "link_disabled" | "too_many_photos";
  /** Set only when `status` is "ok". */
  share: NonNullable<GuestShareResponse["share"]> | null;
  shareId: string | null;
  created: boolean;
  updated: boolean;
}

/**
 * Make, or bring up to date, THE selection share for one guest at one event,
 * from Pixeltrunk image ids. Every rule in this file's header that is about
 * the share itself lives here, so both Books routes mint the same way.
 *
 * Answers, in this order: `link_disabled` (this guest's share is switched off
 * or past its own expiry: nothing is written), `sharing_expired` (the event's
 * own expiry has passed: nothing is written, an existing share is left as it
 * is), `no_photos_matched` (no ids: nothing is written), `too_many_photos`
 * (more than MAX_GUEST_SHARE_IMAGES ids: nothing is written), then `ok`.
 */
export async function upsertGuestSelectionShare(
  db: BooksDb,
  input: GuestSelectionInput,
  opts: Pick<GuestShareOptions, "slugSecret" | "baseUrl" | "now"> & {
    /**
     * Reads the caller needs for its answer, run once the share is known to
     * be usable and the event open, BEFORE anything is written: a failed read
     * then leaves no share behind whose `share_created` activity is lost.
     */
    beforeWrite?: () => Promise<void>;
  }
): Promise<GuestSelectionResult> {
  const now = opts.now ?? new Date();
  const { eventId, sharing, imageIds } = input;
  let shareId: string | null = null;
  let created = false;
  let updated = false;
  const result = (
    status: GuestSelectionResult["status"],
    share: GuestSelectionResult["share"] = null
  ): GuestSelectionResult => ({ status, share, shareId, created, updated });

  const shareOut = (row: Pick<ShareRow, "slug" | "password_hash" | "expires_at">) => ({
    url: `${opts.baseUrl}/gallery/${row.slug}`,
    imageCount: input.shownCount,
    passwordProtected: !!row.password_hash,
    expiresAt: toIso(row.expires_at),
  });

  const posture = {
    allow_download: sharing.allowDownload,
    allow_favorites: sharing.allowFavorites,
    expires_at: sharing.expiresAt || null,
    // Never the event's download PIN, whatever its settings say: see the header.
    download_pin: null,
    require_pin_bulk: false,
    require_pin_individual: false,
  };

  /** Is this row the guest's share, and is it still on? True when it may be used. */
  const usable = (row: ShareRow): boolean => {
    if (row.event_id !== eventId || row.share_type !== "selection") {
      // Not reachable by construction (the event id is inside the HMAC). If it
      // ever happens, never hand this guest a link to something else.
      throw new Error("Books guest share: derived slug belongs to a different share");
    }
    shareId = row.id;
    // Switched off by the owner, or past its own expiry: it stays that way, and
    // nothing is minted beside it. Checked before anything is written.
    return row.is_active && !isPast(row.expires_at, now);
  };

  const slug = guestShareSlug(opts.slugSecret, eventId, input.guestKey);
  let existing = await readShare(db, slug);

  // These two answers come BEFORE "no photos matched", which carries the
  // event's main gallery link: a guest whose link the owner switched off, or
  // an event the owner has closed, must not get that instead.
  if (existing && !usable(existing)) return result("link_disabled");
  // The event's own expiry has passed: the owner closed sharing. A link minted
  // now would be dead on arrival; an existing one is not handed out again and
  // is left exactly as it is (no write), like every other share of an event
  // whose expiry moved.
  if (isPast(sharing.expiresAt, now)) return result("sharing_expired");

  await opts.beforeWrite?.();

  if (imageIds.length === 0) return result("no_photos_matched");
  // The gallery readers put a selection's whole id list into one URL.
  if (imageIds.length > MAX_GUEST_SHARE_IMAGES) return result("too_many_photos");

  if (!existing) {
    const { data: minted, error: mintErr } = await db
      .from("shares")
      .insert({
        event_id: eventId,
        slug,
        share_type: "selection",
        image_ids: imageIds,
        password_hash: sharing.password ? await hashPassword(sharing.password) : null,
        ...posture,
        // Not the event's greeting: that was written for the whole gallery's
        // audience, not for one person's photos (same call as guest-minted links).
        custom_message: null,
        is_active: true,
      })
      .select(SHARE_COLUMNS)
      .single();
    if (!mintErr) {
      const row = minted as unknown as ShareRow;
      shareId = row.id;
      created = true;
      return result("ok", shareOut(row));
    }
    // A concurrent request for the same guest won the slug: use its row.
    if (!isUniqueViolation(mintErr)) throw new BooksShareWriteError("insert", mintErr);
    existing = await readShare(db, slug);
    if (!existing) throw new BooksShareWriteError("insert", mintErr);
    if (!usable(existing)) return result("link_disabled");
  }

  // Bring the share to the event's posture as it is NOW, the way the mint
  // would compute it (and clear a download PIN that got onto it). Only what
  // differs is written.
  const patch: Record<string, unknown> = {};
  if (!sameSet(existing.image_ids ?? [], imageIds)) patch.image_ids = imageIds;
  if (!sharing.password) {
    if (existing.password_hash) patch.password_hash = null;
  } else if (
    !existing.password_hash ||
    !(await verifyPassword(sharing.password, existing.password_hash))
  ) {
    patch.password_hash = await hashPassword(sharing.password);
  }
  if (toIso(existing.expires_at) !== toIso(posture.expires_at)) patch.expires_at = posture.expires_at;
  if ((existing.allow_download ?? true) !== posture.allow_download) patch.allow_download = posture.allow_download;
  if ((existing.allow_favorites ?? true) !== posture.allow_favorites) patch.allow_favorites = posture.allow_favorites;
  if ((existing.download_pin ?? null) !== posture.download_pin) patch.download_pin = posture.download_pin;
  if ((existing.require_pin_bulk ?? false) !== posture.require_pin_bulk) patch.require_pin_bulk = posture.require_pin_bulk;
  if ((existing.require_pin_individual ?? false) !== posture.require_pin_individual) {
    patch.require_pin_individual = posture.require_pin_individual;
  }

  let current: Pick<ShareRow, "slug" | "password_hash" | "expires_at"> = existing;
  if (Object.keys(patch).length > 0) {
    // Conditional on the share still being on: an owner's switch-off that
    // lands between the read above and this write wins, and matches no row.
    const { data: written, error: upErr } = await db
      .from("shares")
      .update(patch)
      .eq("id", existing.id)
      .eq("is_active", true)
      .select("id");
    if (upErr) throw new BooksShareWriteError("update", upErr);
    if (!written || written.length === 0) return result("link_disabled");
    updated = true;
    current = {
      slug: existing.slug,
      password_hash:
        "password_hash" in patch ? (patch.password_hash as string | null) : existing.password_hash,
      expires_at: "expires_at" in patch ? (patch.expires_at as string | null) : existing.expires_at,
    };
  }

  // Links a guest minted from this one must not keep a photo it no longer
  // holds. Read on every request, not only when this request removed ids, so
  // a narrowing that failed half way is finished by the next call.
  await narrowChildShares(db, existing.id, imageIds);

  return result("ok", shareOut(current));
}

/**
 * Every share minted from `parentId` (migration 072; depth is one) is cut down
 * to the photos the parent still holds. A child left with none is switched off.
 * Switched-off children are narrowed too, so turning one back on cannot bring
 * a removed photo back.
 */
async function narrowChildShares(db: BooksDb, parentId: string, allowedIds: string[]): Promise<void> {
  const allowed = new Set(allowedIds);
  const { data: children, error } = await db
    .from("shares")
    .select("id, image_ids, is_active")
    .eq("parent_share_id", parentId)
    .order("id", { ascending: true })
    .limit(1000);
  if (error) throw error;
  for (const child of children ?? []) {
    const had = ((child.image_ids ?? []) as string[]).filter(Boolean);
    const kept = had.filter((id) => allowed.has(id));
    if (kept.length === had.length && (kept.length > 0 || !child.is_active)) continue;
    const { error: upErr } = await db
      .from("shares")
      .update(kept.length > 0 ? { image_ids: kept } : { image_ids: [], is_active: false })
      .eq("id", child.id);
    if (upErr) throw new BooksShareWriteError("update", upErr);
  }
}

/**
 * The link the app already treats as the event's gallery: its newest active
 * `full` share (the pick the share and recap screens make), skipping expired
 * ones. Null when there is none; this never creates a share.
 */
export async function findOpenGallery(
  db: BooksDb,
  eventId: string,
  sharing: SharingSettings,
  opts: Pick<GuestShareOptions, "baseUrl" | "selfieSearch">,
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
