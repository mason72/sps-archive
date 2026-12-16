import type { OverlaySettings } from "@/lib/overlay/settings";

export type TitlePosition = "above" | "over" | "below";
export type TitleAlignment = "left" | "center" | "right";
export type TitleVertical = "top" | "center" | "bottom";

export interface TitlePlacement {
  vertical: TitleVertical;
  horizontal: TitleAlignment;
}

export type HeadingFont =
  | "playfair"
  | "inter"
  | "cormorant"
  | "dm-serif"
  | "space-grotesk";

export type BodyFont = "inter" | "source-serif" | "lora" | "dm-sans";

export type GridGap = "tight" | "normal" | "loose";
export type GridStyle = "masonry" | "uniform";

export interface SharingSettings {
  allowDownload: boolean;
  allowFavorites: boolean;
  /** "You've loved N moments" toasts — off for corporate-flavored galleries. */
  favoriteMilestones?: boolean;
  /** Guests can search the gallery by description (semantic). Default on. */
  guestSearch?: boolean;
  /**
   * Guests can find their own photos with a selfie. **Default ON** (changed
   * 2026-08-10) — the selfie is embedded in memory and never written to R2 or
   * the database, so there is nothing retained to be careful about, and the
   * feature is most of the reason a guest finds their own photos at all.
   * Read it through `selfieSearchEnabled()`, never `=== true`: absent means
   * on, and only an explicit `false` is an opt-out.
   */
  selfieSearch?: boolean;
  /**
   * Guests can mint a share link to one person's photos from inside the
   * gallery (built 2026-08-28 — a client asked to send someone "just their
   * images"). Default ON; read through `guestSharingEnabled()`, never
   * `=== true` — absent means on, only an explicit `false` opts out.
   */
  guestShare?: boolean;
  /**
   * Guest gallery shows an "All" tab across sections. OPT-IN (default off,
   * Justin's feedback 2026-08-10 — usually redundant next to real sections).
   * The owner preview mirrors this exactly; the editor's own All Images view
   * is unaffected.
   */
  showAllPhotos?: boolean;
  password: string;
  expiresAt: string;
  customMessage: string;
  requirePinBulk: boolean;
  /**
   * Escalation ON TOP of requirePinBulk, never a peer — see
   * normalizeDownloadPins. Both gates share the one `downloadPin`.
   */
  requirePinIndividual: boolean;
  downloadPin: string;
}

/**
 * The per-image PIN only means something when the bulk PIN is also on.
 *
 * Gating single downloads while "Download All" stays open buys nothing: the
 * guest just takes the whole ZIP instead. The two used to be independent
 * toggles, so that combination was one tap away and looked like a working
 * control. Individual is now an escalation of bulk, and this is the single
 * home for that rule — the share sidebar and POST /api/shares both call it,
 * so the UI can't offer a state the API would refuse (or worse, accept).
 */
export function normalizeDownloadPins<
  T extends {
    requirePinBulk?: boolean;
    requirePinIndividual?: boolean;
    downloadPin?: string;
  }
>(s: T): T & { requirePinBulk: boolean; requirePinIndividual: boolean } {
  const requirePinBulk = s.requirePinBulk ?? false;
  return {
    ...s,
    requirePinBulk,
    // Bulk off ⇒ individual off. Never the reverse: turning on the per-image
    // PIN must not silently start gating "Download All" too.
    requirePinIndividual: requirePinBulk && (s.requirePinIndividual ?? false),
    // A gate with no secret behind it refuses everyone (authorizeShareDownload
    // fails closed), so drop the flags rather than ship a dead gallery.
    ...(requirePinBulk && !s.downloadPin
      ? { requirePinBulk: false, requirePinIndividual: false }
      : {}),
  };
}

/**
 * What PIN a NEWLY CREATED share gets.
 *
 * A PIN on the event is a security POSTURE, not a preference — the same rule
 * the gallery password already follows. So it applies to every new share
 * whether or not the caller asked for event defaults, and only an explicit PIN
 * in the request body overrides it.
 *
 * That distinction is the whole bug this function exists to prevent: shares are
 * created from three places (the share sidebar, the email composer, a direct
 * API call) and only the first passes `useEventDefaults`. When inheritance was
 * gated on that flag, the share the email composer mints inherited nothing — so
 * a gallery the photographer had just gated went out ungated, in the very email
 * announcing it. One live share was created while its event already had
 * requirePinBulk on and still stored download_pin = null.
 *
 * The result is normalized, so a caller can never persist a gate with no secret
 * behind it (which fails closed and locks out everyone, including the owner).
 */
export function resolveSharePins(args: {
  useEventDefaults?: boolean;
  /** The event's own sharing settings. */
  event: Partial<SharingSettings>;
  /** PIN fields as supplied by the request body, if any. */
  body?: {
    downloadPin?: string;
    requirePinBulk?: boolean;
    requirePinIndividual?: boolean;
  };
}): { downloadPin: string; requirePinBulk: boolean; requirePinIndividual: boolean } {
  const { useEventDefaults, event, body = {} } = args;
  const resolved = normalizeDownloadPins(
    useEventDefaults
      ? {
          downloadPin: event.downloadPin ?? "",
          requirePinBulk: event.requirePinBulk ?? false,
          requirePinIndividual: event.requirePinIndividual ?? false,
        }
      : {
          downloadPin: body.downloadPin || event.downloadPin || "",
          requirePinBulk: body.requirePinBulk ?? event.requirePinBulk ?? false,
          requirePinIndividual:
            body.requirePinIndividual ?? event.requirePinIndividual ?? false,
        }
  );
  return {
    downloadPin: resolved.downloadPin ?? "",
    requirePinBulk: resolved.requirePinBulk,
    requirePinIndividual: resolved.requirePinIndividual,
  };
}

/** A 4-digit download PIN. The one generator — the sidebar's "Generate new
 *  PIN" and every new gallery's default both call it. */
export function generateDownloadPin(): string {
  const n = new Uint32Array(1);
  crypto.getRandomValues(n);
  return String(1000 + (n[0] % 9000));
}

/**
 * The download-PIN posture a NEWLY CREATED gallery starts with (Mason,
 * 2026-09-18): "Download All" gated behind a fresh PIN, single downloads open.
 *
 * Applied at CREATION only, never as a read-time default. The read-time
 * default (DEFAULT_SHARING_SETTINGS) stays off, because flipping it would wall
 * off "Download All" on every live gallery whose guests were never given a
 * PIN. It is also a real PIN, never just the flag: a gate with no secret
 * behind it fails closed and locks out everyone (normalizeDownloadPins).
 * Clients receive it because the delivery email prints the share's PIN by
 * default (`includePin`), and every new share inherits it (resolveSharePins).
 *
 * Callers merge it UNDER any sharing settings they were given, so an explicit
 * choice still wins.
 */
export function newGalleryPinDefaults(): Pick<
  SharingSettings,
  "requirePinBulk" | "requirePinIndividual" | "downloadPin"
> {
  return { requirePinBulk: true, requirePinIndividual: false, downloadPin: generateDownloadPin() };
}

/**
 * The cover a NEW gallery starts with (Mason, 2026-10-23: "this should be the
 * default"): a mosaic of the gallery's own photos with the client logo
 * inserted, the title below it on the left, and the title shown even once a
 * logo is added. Insert with no logo yet is a plain mosaic, so the cover is
 * there from the first photo and the logo is the one thing left to add.
 *
 * CREATION-TIME ONLY, like the PIN below. A read-time default would put a
 * cover on every one of the ~1,300 existing galleries that never chose one,
 * including shares already in clients' inboxes.
 */
export function newGalleryCoverDefaults(): CoverSettings {
  return {
    enabled: true,
    type: "mosaic",
    mosaic: {
      ...DEFAULT_MOSAIC_SETTINGS,
      logoMode: "insert",
      seed: Math.floor(Math.random() * 1e9),
    },
    hideTitle: false,
    titlePosition: "below",
    titleAlignment: "left",
  };
}

/** Merge the new-gallery posture (PIN, cover) under whatever settings a creator sent. */
export function withNewGalleryDefaults(settings: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const base = settings ?? {};
  const sharing = (base.sharing ?? {}) as Partial<SharingSettings>;
  return {
    ...base,
    sharing: { ...newGalleryPinDefaults(), ...sharing },
    cover: base.cover ?? newGalleryCoverDefaults(),
  };
}

export type CoverType = "image" | "mosaic" | "solid" | "crossfade";

/** Normalized crop anchor, 0–1 in both axes. {0.5, 0.5} = center. */
export interface FocalPoint {
  x: number;
  y: number;
}

export type MosaicLogoMode = "none" | "overlay" | "insert";

export interface MosaicCoverSettings {
  /** Source section for tiles. Undefined → the event's first section. */
  sectionId?: string;
  /** Tile density: the band height is fixed, rows set the tile size. */
  rows: 2 | 3 | 4;
  /** Deterministic arrangement; "Shuffle" in the editor rerolls this. */
  seed: number;
  logoMode: MosaicLogoMode;
  /** R2 key of the per-event client logo (distinct from photographer branding). */
  logoKey?: string;
  /**
   * Overlay mode: colour wash across all tiles, logo centered on top.
   * `colors` mirrors SolidCoverSettings — 1 colour is a flat wash, 2+ is a
   * linear gradient at `angle`. Legacy events stored a single `color`; the
   * normaliser migrates it, so nothing downstream reads that field.
   */
  overlay: {
    colors: string[];
    /** Gradient angle in degrees; ignored for a single colour. */
    angle: number;
    opacity: number;
    blur: boolean;
    /** Blur radius in px when `blur` is on. */
    blurAmount: number;
  };
  /** Insert mode: empty box in the mosaic's center holding the logo. */
  insert: { padding: number; fill: string };
  /**
   * Logo size, 0.25–1, as a fraction of the mode's natural size (insert: 60%
   * of the hole's height; overlay: 38% of the band). Added 2026-09-02 after a
   * wide wordmark (Sidecar Health, ~5:1) swallowed the band: the hole's WIDTH
   * follows the logo's height × aspect, so the only way to make a wide logo
   * smaller is to make it shorter. Applies to both logo modes.
   */
  logoScale: number;
}

export interface SolidCoverSettings {
  logoKey?: string;
  /** Whitespace around the logo, % of band height (0–45). */
  padding: number;
  /** 1 color = solid fill, 2+ = linear gradient (spsv2-style). */
  colors: string[];
  /** Gradient angle in degrees; ignored for a single color. */
  angle: number;
}

export interface CrossfadeCoverSettings {
  /** Source section for the rotation. Undefined → the event's first section. */
  sectionId?: string;
  /** How many images to cycle through. */
  count: number;
  /** Ms each image holds before the next fade begins. */
  intervalMs: number;
}

export interface CoverSettings {
  enabled: boolean;
  /** Legacy rows have no type — normalize to "image". */
  type: CoverType;
  imageId?: string;
  /**
   * Photo-type rendering. "cover" (default) fills the band with a focal
   * crop; "contain" scales the whole image to fit — for logos/icons that
   * must never crop (Justin, 2026-08-10). `padding` is the contain-mode
   * breathing room: % shrink per side (0–40), uniform on both axes
   * relative to the constraining side.
   */
  image?: { fit: "cover" | "contain"; padding: number };
  /** Crop anchor for image/crossfade covers (hero + OG crops). */
  focalPoint?: FocalPoint;
  mosaic?: MosaicCoverSettings;
  solid?: SolidCoverSettings;
  crossfade?: CrossfadeCoverSettings;
  titlePosition: TitlePosition;
  titleAlignment: TitleAlignment;
  titlePlacement?: TitlePlacement;
  /**
   * Suppress the event title on the cover. Unset = auto: hidden when a
   * client logo is shown (the logo IS the title), visible otherwise.
   */
  hideTitle?: boolean;
}

export interface EventSettings {
  cover: CoverSettings;
  typography: {
    headingFont: HeadingFont;
    bodyFont: BodyFont;
  };
  color: {
    primary: string;
    secondary: string;
    accent: string;
    background: string;
  };
  grid: {
    columns: number;
    gap: GridGap;
    style: GridStyle;
    showFilenames?: boolean;
    sortBy?: "upload" | "filename" | "date-taken" | "manual" | "random";
    /**
     * Group same-person photos (by filename) into stacks — ONE setting for the
     * editor and the guest gallery. There used to be a second, editor-only
     * `showStacks` defaulting ON while this defaulted OFF, so the admin showed
     * stacks the gallery never had. Unset means "decide from the filenames"
     * (see detectStackable): headshot days stack, weddings and photo booth
     * dumps don't.
     */
    smartStacks?: boolean;
  };
  sharing: SharingSettings;
  /** Photo overlay (frame, band or logo) on guest copies; src/lib/overlay/settings.ts. */
  overlay?: OverlaySettings;
}

export const DEFAULT_SHARING_SETTINGS: SharingSettings = {
  allowDownload: true,
  allowFavorites: true,
  favoriteMilestones: true,
  guestSearch: true,
  selfieSearch: true,
  showAllPhotos: false,
  password: "",
  expiresAt: "",
  customMessage: "",
  requirePinBulk: false,
  requirePinIndividual: false,
  downloadPin: "",
};

/**
 * The ONE place that decides whether a gallery offers selfie search.
 *
 * Default ON, so absence means enabled and only an explicit `false` turns it
 * off — every event created before 2026-08-10 stored no key at all, and a
 * `=== true` read would have left all fourteen of them dark forever. The guest
 * payload, the search route's own guard, and the editor toggle all ask here so
 * the button a guest sees and the endpoint that answers it can never disagree.
 */
export function selfieSearchEnabled(
  sharing: { selfieSearch?: boolean } | null | undefined
): boolean {
  return sharing?.selfieSearch !== false;
}

/**
 * What PIN posture a GUEST-MINTED subset share carries — the one home for the
 * rule, used by the mint route and by the download-pin write-through (which
 * would otherwise silently re-arm PINs the mint deliberately dropped).
 *
 * The PIN is a shared secret: it only stays a download control while it does
 * not circulate. Copying it onto a person-subset link either does nothing
 * (bulk-only posture — curated subsets classify as INDIVIDUAL downloads, so
 * the bulk gate never fires; the child just carries a live secret inertly) or
 * forces the sharer to hand the recipient the gallery-wide PIN (Mason,
 * 2026-08-28: "that would give the person the ability to then download the
 * whole gallery"). So:
 *
 *   - bulk-only parent → the child carries NO PIN at all. A person's subset
 *     is not "downloading everything", which is what that gate exists to stop.
 *   - requirePinIndividual parent → the child KEEPS the full posture. The
 *     owner demanded a PIN on every single download; dropping it here would
 *     let a guest mint a link to themselves and bypass the strictest gate.
 *     In that posture the secret circulating is inherent — anyone the owner
 *     gave the PIN to already has gallery-wide download power.
 */
export function derivedSharePins(parent: {
  downloadPin: string | null;
  requirePinBulk: boolean;
  requirePinIndividual: boolean;
}): { downloadPin: string | null; requirePinBulk: boolean; requirePinIndividual: boolean } {
  if (parent.requirePinIndividual && parent.downloadPin) {
    return {
      downloadPin: parent.downloadPin,
      requirePinBulk: parent.requirePinBulk,
      requirePinIndividual: true,
    };
  }
  return { downloadPin: null, requirePinBulk: false, requirePinIndividual: false };
}

/**
 * The ONE place that decides whether guests may mint person-share links.
 * Same contract as `selfieSearchEnabled`: absent means enabled, and only an
 * explicit `false` is an opt-out — every event predates the key. The gallery
 * payload's capability flag and the mint route's own guard both ask here so
 * the button a guest sees and the endpoint that answers it cannot disagree.
 */
export function guestSharingEnabled(
  sharing: { guestShare?: boolean } | null | undefined
): boolean {
  return sharing?.guestShare !== false;
}

export const DEFAULT_IMAGE_COVER_SETTINGS = {
  fit: "cover" as const,
  padding: 10,
};

export const DEFAULT_MOSAIC_SETTINGS: MosaicCoverSettings = {
  rows: 3,
  seed: 1,
  logoMode: "none",
  overlay: {
    colors: ["#1C1917"],
    angle: 135,
    opacity: 0.75,
    blur: false,
    blurAmount: 8,
  },
  insert: { padding: 15, fill: "#FFFFFF" },
  logoScale: 1,
};

export const DEFAULT_SOLID_SETTINGS: SolidCoverSettings = {
  padding: 25,
  colors: ["#1C1917"],
  angle: 135,
};

export const DEFAULT_CROSSFADE_SETTINGS: CrossfadeCoverSettings = {
  count: 5,
  intervalMs: 6000,
};

const clamp01 = (n: unknown, fallback: number) =>
  typeof n === "number" && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback;

/**
 * Colors flow into inline CSS, rgba() decomposition, AND raster SVG markup —
 * only strict #RRGGBB passes; everything else takes the fallback so the live
 * cover and the composed raster can never disagree on a malformed value.
 */
const hexOr = (v: unknown, fallback: string): string =>
  typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v.trim()) ? v.trim() : fallback;

/**
 * Single parse point for cover settings coming out of the events.settings
 * JSONB. Fills defaults, coerces legacy rows (no `type`) to "image", and
 * clamps user-controlled numbers. Every reader (gallery API, preview API,
 * OG image, email cover, raster job) must go through this — never poke at
 * the raw JSON shape.
 */
export function normalizeCoverSettings(raw: unknown): CoverSettings {
  const c = (raw ?? {}) as Record<string, unknown>;
  // Mosaic is the default style (Mason, 2026-09-02). Legacy rows that chose
  // a photo before `type` existed carry only `imageId`; those stay "image".
  const type: CoverType = ["image", "mosaic", "solid", "crossfade"].includes(
    c.type as string
  )
    ? (c.type as CoverType)
    : typeof c.imageId === "string"
      ? "image"
      : "mosaic";

  const rawMosaic = (c.mosaic ?? {}) as Record<string, unknown>;
  const rawOverlay = (rawMosaic.overlay ?? {}) as Record<string, unknown>;
  const rawInsert = (rawMosaic.insert ?? {}) as Record<string, unknown>;
  const rawSolid = (c.solid ?? {}) as Record<string, unknown>;
  const rawFade = (c.crossfade ?? {}) as Record<string, unknown>;
  const rawFocal = c.focalPoint as Record<string, unknown> | undefined;

  return {
    enabled: c.enabled === true,
    type,
    imageId: typeof c.imageId === "string" ? c.imageId : undefined,
    image: (() => {
      const raw = (c.image ?? {}) as Record<string, unknown>;
      return {
        fit: raw.fit === "contain" ? ("contain" as const) : ("cover" as const),
        padding:
          typeof raw.padding === "number" && Number.isFinite(raw.padding)
            ? Math.min(40, Math.max(0, raw.padding))
            : DEFAULT_IMAGE_COVER_SETTINGS.padding,
      };
    })(),
    focalPoint: rawFocal
      ? { x: clamp01(rawFocal.x, 0.5), y: clamp01(rawFocal.y, 0.5) }
      : undefined,
    mosaic: {
      sectionId:
        typeof rawMosaic.sectionId === "string" ? rawMosaic.sectionId : undefined,
      rows: [2, 3, 4].includes(rawMosaic.rows as number)
        ? (rawMosaic.rows as 2 | 3 | 4)
        : DEFAULT_MOSAIC_SETTINGS.rows,
      seed:
        typeof rawMosaic.seed === "number" && Number.isFinite(rawMosaic.seed)
          ? rawMosaic.seed
          : DEFAULT_MOSAIC_SETTINGS.seed,
      logoMode: ["none", "overlay", "insert"].includes(rawMosaic.logoMode as string)
        ? (rawMosaic.logoMode as MosaicLogoMode)
        : DEFAULT_MOSAIC_SETTINGS.logoMode,
      logoKey: typeof rawMosaic.logoKey === "string" ? rawMosaic.logoKey : undefined,
      overlay: {
        // Migration lives here and only here: events saved before the gradient
        // existed carry a single `color`. Read it once, hand back `colors`, and
        // no renderer ever has to know both shapes.
        colors: (() => {
          const valid = Array.isArray(rawOverlay.colors)
            ? (rawOverlay.colors as unknown[])
                .filter((x) => typeof x === "string" && /^#[0-9a-fA-F]{6}$/.test(x.trim()))
                .map((x) => (x as string).trim())
                .slice(0, 5)
            : [];
          if (valid.length > 0) return valid;
          const legacy = hexOr(rawOverlay.color, "");
          return legacy ? [legacy] : DEFAULT_MOSAIC_SETTINGS.overlay.colors;
        })(),
        angle:
          typeof rawOverlay.angle === "number" && Number.isFinite(rawOverlay.angle)
            ? ((rawOverlay.angle % 360) + 360) % 360
            : DEFAULT_MOSAIC_SETTINGS.overlay.angle,
        opacity: clamp01(rawOverlay.opacity, DEFAULT_MOSAIC_SETTINGS.overlay.opacity),
        blur: rawOverlay.blur === true,
        blurAmount:
          typeof rawOverlay.blurAmount === "number" &&
          Number.isFinite(rawOverlay.blurAmount)
            ? Math.min(40, Math.max(1, rawOverlay.blurAmount))
            : DEFAULT_MOSAIC_SETTINGS.overlay.blurAmount,
      },
      insert: {
        padding:
          typeof rawInsert.padding === "number" && Number.isFinite(rawInsert.padding)
            ? Math.min(45, Math.max(0, rawInsert.padding))
            : DEFAULT_MOSAIC_SETTINGS.insert.padding,
        fill: hexOr(rawInsert.fill, DEFAULT_MOSAIC_SETTINGS.insert.fill),
      },
      logoScale:
        typeof rawMosaic.logoScale === "number" && Number.isFinite(rawMosaic.logoScale)
          ? Math.min(1, Math.max(0.25, rawMosaic.logoScale))
          : DEFAULT_MOSAIC_SETTINGS.logoScale,
    },
    solid: {
      logoKey: typeof rawSolid.logoKey === "string" ? rawSolid.logoKey : undefined,
      padding:
        typeof rawSolid.padding === "number" && Number.isFinite(rawSolid.padding)
          ? Math.min(45, Math.max(0, rawSolid.padding))
          : DEFAULT_SOLID_SETTINGS.padding,
      colors: (() => {
        const valid = Array.isArray(rawSolid.colors)
          ? rawSolid.colors
              .filter((x) => typeof x === "string" && /^#[0-9a-fA-F]{6}$/.test(x.trim()))
              .map((x) => (x as string).trim())
              .slice(0, 5)
          : [];
        return valid.length > 0 ? valid : DEFAULT_SOLID_SETTINGS.colors;
      })(),
      angle:
        typeof rawSolid.angle === "number" && Number.isFinite(rawSolid.angle)
          ? ((rawSolid.angle % 360) + 360) % 360
          : DEFAULT_SOLID_SETTINGS.angle,
    },
    crossfade: {
      sectionId:
        typeof rawFade.sectionId === "string" ? rawFade.sectionId : undefined,
      count:
        typeof rawFade.count === "number" && Number.isFinite(rawFade.count)
          ? Math.min(10, Math.max(2, Math.round(rawFade.count)))
          : DEFAULT_CROSSFADE_SETTINGS.count,
      intervalMs:
        typeof rawFade.intervalMs === "number" && Number.isFinite(rawFade.intervalMs)
          ? Math.min(30000, Math.max(3000, rawFade.intervalMs))
          : DEFAULT_CROSSFADE_SETTINGS.intervalMs,
    },
    titlePosition: (["above", "over", "below"] as const).includes(
      c.titlePosition as TitlePosition
    )
      ? (c.titlePosition as TitlePosition)
      : "over",
    titleAlignment: (["left", "center", "right"] as const).includes(
      c.titleAlignment as TitleAlignment
    )
      ? (c.titleAlignment as TitleAlignment)
      : "center",
    titlePlacement: c.titlePlacement as TitlePlacement | undefined,
    hideTitle: typeof c.hideTitle === "boolean" ? c.hideTitle : undefined,
  };
}

/**
 * The image types a cover logo may be, and the extension each is stored
 * under. ONE list for both ways a logo arrives: the Design > Cover upload
 * (`/api/events/[eventId]/cover-logo`) and the SPS pull, which copies the
 * host's gallery-header logo across (`sps-integration/pull-logo.ts`).
 */
export const COVER_LOGO_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/webp": "webp",
  "image/jpeg": "jpg",
  "image/svg+xml": "svg",
};

/**
 * Where an event's cover logo lives in R2. `pinnedCoverLogoKey` below is the
 * read-side twin — the prefix it checks is this shape.
 *
 * The Design > Cover upload passes a `version` (2026-10-26), so every upload
 * is a NEW key. With one fixed key per extension, replacing a WebP with
 * another WebP left `logoKey` unchanged: nothing downstream could tell the
 * logo had changed — the editor preview kept the old one, and the email
 * raster's staleness hash (settings, not bytes) kept serving it. A superseded
 * logo is left in place (deleting it at presign time would break the live
 * gallery until the new settings save); `purgeEventOwnedFiles` removes the
 * whole branding folder when the event is deleted.
 */
export function coverLogoKey(eventId: string, ext: string, version?: string): string {
  return version
    ? `events/${eventId}/branding/cover-logo.${version}.${ext}`
    : `events/${eventId}/branding/cover-logo.${ext}`;
}

/**
 * The logo key a cover actually SHOWS, or undefined. One rule for the
 * gallery payload, the Design panel and the editor's live preview: a mosaic
 * shows its logo unless the mode is "none"; a solid always shows its logo.
 * Raw (unpinned) — anything that dereferences it pins it first.
 */
export function activeCoverLogoKey(cover: CoverSettings): string | undefined {
  if (cover.type === "mosaic") {
    return cover.mosaic?.logoMode !== "none" ? cover.mosaic?.logoKey : undefined;
  }
  return cover.type === "solid" ? cover.solid?.logoKey : undefined;
}

/**
 * The cover logo key is stored in owner-writable JSONB, so every sink that
 * dereferences it (presign for the gallery payload, R2 read in the raster
 * job) MUST pin it to this event's branding folder first — otherwise a
 * PATCHed settings blob becomes an arbitrary-bucket-read primitive (the
 * lessons #2/#14 IDOR class, arriving via JSONB instead of a query param).
 */
export function pinnedCoverLogoKey(
  eventId: string,
  key: string | undefined
): string | undefined {
  return key && key.startsWith(`events/${eventId}/branding/cover-logo.`)
    ? key
    : undefined;
}

/**
 * Cover settings with logo keys pinned to the event. The raster composer and
 * the serve-time staleness hash must BOTH run on this (not the raw
 * normalized settings) — if only one side sanitized, a bogus stored key
 * would make the hashes disagree forever and loop regeneration.
 */
export function sanitizeCoverForEvent(
  eventId: string,
  cover: CoverSettings
): CoverSettings {
  return {
    ...cover,
    mosaic: cover.mosaic
      ? { ...cover.mosaic, logoKey: pinnedCoverLogoKey(eventId, cover.mosaic.logoKey) }
      : undefined,
    solid: cover.solid
      ? { ...cover.solid, logoKey: pinnedCoverLogoKey(eventId, cover.solid.logoKey) }
      : undefined,
  };
}

/**
 * Does this cover type need a composed raster (email/OG serving)?
 * Pure predicate — lives here (not raster.ts) so request routes can ask
 * without pulling sharp into their bundle.
 */
export function coverNeedsRaster(cover: CoverSettings): boolean {
  return cover.enabled && (cover.type === "mosaic" || cover.type === "solid");
}

/**
 * The effective "should the event title render on this cover" answer.
 * Explicit hideTitle wins; otherwise auto-hide when a client logo is shown.
 */
export function coverShowsTitle(cover: CoverSettings): boolean {
  if (typeof cover.hideTitle === "boolean") return !cover.hideTitle;
  if (cover.type === "mosaic")
    return cover.mosaic?.logoMode === "none" || !cover.mosaic?.logoKey;
  if (cover.type === "solid") return !cover.solid?.logoKey;
  return true;
}

export const DEFAULT_EVENT_SETTINGS: EventSettings = {
  cover: { enabled: false, type: "image", titlePosition: "over", titleAlignment: "center" },
  typography: { headingFont: "playfair", bodyFont: "inter" },
  color: {
    primary: "#1C1917",
    secondary: "#78716C",
    accent: "#10B981",
    background: "#FFFFFF",
  },
  grid: { columns: 5, gap: "normal", style: "masonry" },
  sharing: DEFAULT_SHARING_SETTINGS,
};

export const HEADING_FONTS: { value: HeadingFont; label: string }[] = [
  { value: "playfair", label: "Playfair Display" },
  { value: "inter", label: "Inter" },
  { value: "cormorant", label: "Cormorant Garamond" },
  { value: "dm-serif", label: "DM Serif Display" },
  { value: "space-grotesk", label: "Space Grotesk" },
];

export const BODY_FONTS: { value: BodyFont; label: string }[] = [
  { value: "inter", label: "Inter" },
  { value: "source-serif", label: "Source Serif Pro" },
  { value: "lora", label: "Lora" },
  { value: "dm-sans", label: "DM Sans" },
];
