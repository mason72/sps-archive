import { NextRequest, NextResponse } from "next/server";
import { galleryAuthCookieName, isGalleryUnlocked } from "@/lib/gallery/password-cookie";
import { after } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { getPresignedDownloadUrl, getCachedThumbnailUrl, getDisplayKey, getWithheldDisplayKey, getCachedDownloadUrl } from "@/lib/r2/client";
import { verifyPassword } from "@/lib/shares/hash";
import { DEFAULT_BRANDING } from "@/types/user-profile";
import type { GalleryBranding, GallerySettings } from "@/types/gallery";
import {
  DEFAULT_EVENT_SETTINGS,
  normalizeCoverSettings,
  guestSharingEnabled,
} from "@/types/event-settings";
import { coverGalleryFields } from "@/lib/cover/payload";
import { selfieSearchAvailable } from "@/lib/faces/selfie-availability";
import { isBooksGuestShare } from "@/lib/books-integration/marker";
import { logActivity } from "@/lib/analytics/log";
import { getOptionalUserId } from "@/lib/auth/helpers";
import { detectStackable } from "@/lib/gallery/stackable";
import { loadSectionLinks } from "@/lib/sections/gallery-members";
import { readGalleryImageRows } from "@/lib/gallery/image-rows";
import { liveOverlay } from "@/lib/overlay/state";
import { guestPhotoKeys, overlayNeedsRender, overlayServeFor } from "@/lib/overlay/serve";
import { requestOverlayRender } from "@/lib/overlay/request";
import { firstScreenImageIds } from "@/lib/gallery/first-screen";
import {
  resolveShareImageScope,
  shareScopeIsCurated,
} from "@/lib/gallery/share-scope";

/**
 * GET /api/gallery/[slug]
 *
 * Public endpoint — resolves a share slug to gallery data.
 * Uses service client (bypasses RLS) since this is a public route.
 *
 * If share is password-protected and no valid auth cookie exists,
 * returns { requiresAuth: true } without images.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await params;
    const supabase = createServiceClient();

    // 1. Resolve slug → share
    const { data: share, error: shareError } = await supabase
      .from("shares")
      .select("*")
      .eq("slug", slug)
      .eq("is_active", true)
      .single();

    if (shareError || !share) {
      return NextResponse.json({ error: "Gallery not found" }, { status: 404 });
    }

    // Check expiration
    if (share.expires_at && new Date(share.expires_at) < new Date()) {
      return NextResponse.json({ error: "This gallery link has expired" }, { status: 410 });
    }

    // What this share is allowed to show, resolved once for every query below.
    // A type nothing here knows how to narrow serves nothing (see share-scope).
    const scope = resolveShareImageScope(share);
    if (scope.kind === "none") {
      return NextResponse.json({ error: "Gallery not found" }, { status: 404 });
    }

    // 2. Check password protection
    if (share.password_hash) {
      const authCookie = request.cookies.get(galleryAuthCookieName(slug))?.value;
      if (!isGalleryUnlocked(authCookie, share)) {
        // Return minimal data — client needs to authenticate
        // Include branding so the password gate looks branded
        const { data: authEvent } = await supabase
          .from("events")
          .select("name, user_id, settings")
          .eq("id", share.event_id)
          .single();

        // Backdrop for the gate. NOTHING here is image data:
        //  - `palette` is per-image dominant_color, a single averaged hex —
        //    it renders as an abstract color field, not a recoverable photo.
        //  - `hasCover` only says whether /api/gallery/[slug]/cover will
        //    resolve. That route is public by design (it's the hero of an
        //    email the photographer chose to send), so blurring it client-side
        //    is styling, not a security control, and leaks nothing new.
        // Real grid thumbnails are deliberately NOT sent: a CSS blur is one
        // devtools toggle away from being no protection at all.
        const authCover = normalizeCoverSettings(
          ((authEvent?.settings ?? {}) as Record<string, unknown>).cover
        );
        let paletteQuery = supabase
          .from("images")
          .select("dominant_color")
          .eq("event_id", share.event_id)
          .eq("thumbnail_generated", true)
          .not("dominant_color", "is", null)
          .limit(32);
        // Selection shares expose only their hand-picked images — even their
        // colors must not describe frames the curation excluded.
        if (scope.kind === "images") {
          paletteQuery = paletteQuery.in("id", scope.imageIds);
        }
        const { data: paletteRows } = await paletteQuery;
        const palette = (paletteRows ?? [])
          .map((row) => row.dominant_color as string)
          .filter((hex) => /^#[0-9a-fA-F]{6}$/.test(hex));

        let authBranding: GalleryBranding | null = null;
        if (authEvent?.user_id) {
          const { data: authProfile } = await supabase
            .from("user_profiles")
            .select("business_name, logo_url, website, branding")
            .eq("user_id", authEvent.user_id)
            .single();

          if (authProfile) {
            const ab = (authProfile.branding ?? {}) as Record<string, unknown>;
            // Presign logo URL if it's an R2 key
            const presignedLogoUrl = authProfile.logo_url
              ? authProfile.logo_url.startsWith(`branding/${authEvent.user_id}/`)
                ? await getPresignedDownloadUrl(authProfile.logo_url, 86400)
                : authProfile.logo_url.startsWith("branding/") ? null : authProfile.logo_url
              : null;
            authBranding = {
              businessName: authProfile.business_name,
              logoUrl: presignedLogoUrl,
              website: authProfile.website,
              primaryColor: (ab.primaryColor as string) || DEFAULT_BRANDING.primaryColor,
              secondaryColor: (ab.secondaryColor as string) || DEFAULT_BRANDING.secondaryColor,
              accentColor: (ab.accentColor as string) || DEFAULT_BRANDING.accentColor,
              backgroundColor: (ab.backgroundColor as string) || DEFAULT_BRANDING.backgroundColor,
              logoPlacement: (ab.logoPlacement as "left" | "center") || DEFAULT_BRANDING.logoPlacement,
              fontFamily: (ab.fontFamily as string) || DEFAULT_BRANDING.fontFamily,
            };
          }
        }

        return NextResponse.json({
          requiresAuth: true,
          eventName: authEvent?.name || "Gallery",
          customMessage: share.custom_message,
          branding: authBranding,
          hasCover: authCover.enabled,
          palette,
        });
      }
    }

    // 3. Fetch event + owner for branding + settings
    const { data: event, error: eventError } = await supabase
      .from("events")
      .select("name, event_date, user_id, settings")
      .eq("id", share.event_id)
      .single();

    if (eventError || !event) {
      return NextResponse.json({ error: "Event not found" }, { status: 404 });
    }

    // 4. Fetch photographer branding
    let branding: GalleryBranding | null = null;
    const { data: profile } = event.user_id
      ? await supabase
          .from("user_profiles")
          .select("display_name, business_name, logo_url, website, branding")
          .eq("user_id", event.user_id)
          .single()
      : { data: null };

    if (profile) {
      const b = (profile.branding ?? {}) as Record<string, unknown>;
      // Presign logo URL if it's an R2 key
      const presignedLogoUrl = profile.logo_url
        ? profile.logo_url.startsWith(`branding/${event.user_id}/`)
          ? await getPresignedDownloadUrl(profile.logo_url, 86400)
          : profile.logo_url.startsWith("branding/") ? null : profile.logo_url
        : null;
      branding = {
        businessName: profile.business_name,
        logoUrl: presignedLogoUrl,
        website: profile.website,
        primaryColor: (b.primaryColor as string) || DEFAULT_BRANDING.primaryColor,
        secondaryColor: (b.secondaryColor as string) || DEFAULT_BRANDING.secondaryColor,
        accentColor: (b.accentColor as string) || DEFAULT_BRANDING.accentColor,
        backgroundColor: (b.backgroundColor as string) || DEFAULT_BRANDING.backgroundColor,
        logoPlacement: (b.logoPlacement as "left" | "center") || DEFAULT_BRANDING.logoPlacement,
        fontFamily: (b.fontFamily as string) || DEFAULT_BRANDING.fontFamily,
      };
    }

    // 5. Photos and sections, read together. Photos through the shared reader
    // (parallel pages, throws on a failed one; image-rows.ts). Sections
    // through loadSectionLinks, which pages in manual order and THROWS on a
    // failed page; the old inline loop stopped at the first error, so a
    // timeout quietly dropped photos out of their sections.
    const gridSort = (((event.settings as Record<string, unknown>)?.grid ?? {}) as Record<string, unknown>).sortBy as string | undefined;
    const readSections = async () => {
      const { data, error } = await supabase
        .from("sections")
        .select("id, name, description, sort_mode, sort_seed")
        .eq("event_id", share.event_id)
        .order("sort_order", { ascending: true });
      if (error) throw error;
      const rows = data ?? [];
      return { rows, links: await loadSectionLinks(supabase, rows.map((s) => s.id)) };
    };

    const [imageRows, sectionRead] = await Promise.all([
      readGalleryImageRows(supabase, {
        eventId: share.event_id,
        gridSort,
        imageIds: scope.kind === "images" ? scope.imageIds : undefined,
      }),
      readSections(),
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let rawImages: any[] = imageRows;
    const rawSections = sectionRead.rows;
    const sectionImageRows = sectionRead.links;

    // 5a. Save cover image data before excluding from gallery grid.
    // Exclude ONLY while the image is actively serving as the photo cover —
    // a stale imageId left over from switching to mosaic/solid must not
    // silently hide a photo from the grid.
    const cover = normalizeCoverSettings(
      ((event.settings ?? {}) as Record<string, unknown>).cover
    );
    const coverImageId =
      cover.enabled && cover.type === "image" ? cover.imageId : undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const coverImageRow = coverImageId ? rawImages.find((img: any) => img.id === coverImageId) : null;
    if (coverImageId) {
      rawImages = rawImages.filter((img) => img.id !== coverImageId);
    }
    // A cover upload (a client logo, marked is_cover_upload) is never a gallery
    // photo, whatever the cover type is now. The exclusion above covers only
    // the CURRENT photo cover; a mosaic cover's logo and every replaced cover
    // used to reach the "All" tab, search and the mosaic tiles (lesson 184).
    // Filtered AFTER coverImageRow is captured, because a logo can BE the cover.
    rawImages = rawImages.filter((img) => !img.is_cover_upload);

    // 5b. Photo overlay (a holiday frame, a band, a logo). While it is live a
    // guest sees each photo's BRANDED copy, and a photo whose copy is not
    // rendered yet is held back rather than shown clean (src/lib/overlay/serve.ts).
    // Filtered before sections are built, so a held-back photo is simply absent.
    const overlay = liveOverlay(share.event_id, event.settings);
    if (overlay) {
      if (overlayNeedsRender(overlay, rawImages)) requestOverlayRender(share.event_id);
      rawImages = rawImages.filter((img) => overlayServeFor(overlay, img).kind !== "withheld");
    }

    // 6. Build gallery settings from event settings
    //
    // A SELECTION share is a handful of photos the photographer picked — not a
    // small version of the gallery. The event's cover and its section structure
    // both describe the WHOLE event, so neither belongs here: a mosaic cover of
    // 800 photos fronting 20, and a "Highlights" section that happens to hold 1
    // of those 20, which is what a guest then lands on (share Sg3o4kBF5H opened
    // showing a single photo of the 20 it contained).
    const isSelectionShare = scope.kind === "images";
    const eventSettings = (event.settings ?? {}) as Record<string, unknown>;
    const typography = (eventSettings.typography ?? DEFAULT_EVENT_SETTINGS.typography) as { headingFont: string; bodyFont: string };
    const color = (eventSettings.color ?? DEFAULT_EVENT_SETTINGS.color) as { primary: string; secondary: string; accent: string; background: string };
    const grid = (eventSettings.grid ?? DEFAULT_EVENT_SETTINGS.grid) as { columns: number; gap: string; style: string; smartStacks?: boolean };

    const gallerySettings: GallerySettings = {
      ...(await coverGalleryFields(cover, share.event_id)),
      // A subset opens straight into the photos.
      ...(isSelectionShare ? { coverEnabled: false } : {}),
      headingFont: typography.headingFont,
      bodyFont: typography.bodyFont,
      colorPrimary: color.primary,
      colorSecondary: color.secondary,
      colorAccent: color.accent,
      colorBackground: color.background,
      gridStyle: grid.style as "masonry" | "uniform",
      gridColumns: grid.columns,
      gridGap: grid.gap as "tight" | "normal" | "loose",
      // The admin's sort choice — the client seeds its sort dropdown from this
      // (the image ordering above only affects the payload order, which manual
      // section order would otherwise override).
      gridSort: (["manual", "upload", "filename", "date-taken"].includes(gridSort ?? "")
        ? gridSort
        : "manual") as GallerySettings["gridSort"],
      // Detected from the filenames when the photographer hasn't chosen, so a
      // headshot day stacks and a wedding or photo booth doesn't. Resolved with
      // the SAME function the editor uses, so guest and admin can never disagree.
      smartStacks:
        grid.smartStacks ??
        detectStackable(
          (rawImages ?? []).map((r) => ({
            parsedName: (r as { parsed_name: string | null }).parsed_name,
            originalFilename:
              (r as { original_filename: string }).original_filename,
          }))
        ).stackable,
      favoriteMilestones:
        ((eventSettings.sharing ?? {}) as { favoriteMilestones?: boolean })
          .favoriteMilestones !== false,
      guestSearch:
        ((eventSettings.sharing ?? {}) as { guestSearch?: boolean })
          .guestSearch !== false,
      // The toggle AND "this gallery has faces": one resolver, shared with
      // the search and warm-up routes so the button and its endpoint agree.
      // Never on a link Books mailed to one guest (or one minted from it):
      // the search routes answer 403 there, so the button must not show.
      selfieSearch:
        !(await isBooksGuestShare(supabase, { slug, parent_share_id: share.parent_share_id })) &&
        (await selfieSearchAvailable(
          supabase,
          share.event_id,
          (eventSettings.sharing ?? {}) as { selfieSearch?: boolean }
        )),
      // Opt-in (default off): an "All" tab across sections in the guest nav.
      showAllPhotos:
        ((eventSettings.sharing ?? {}) as { showAllPhotos?: boolean })
          .showAllPhotos === true,
      // Same resolver the mint route uses, so the button a guest sees and the
      // endpoint that answers it cannot disagree.
      guestShare: guestSharingEnabled(
        (eventSettings.sharing ?? {}) as { guestShare?: boolean }
      ),
    };

    // 7. Group the section links read in 5 into each section's imageIds.
    const imageIdSet = new Set((rawImages || []).map((img) => img.id));

    // Group image IDs by section, filtering to images in this gallery
    const sectionImageMap = new Map<string, string[]>();
    for (const row of sectionImageRows) {
      if (!imageIdSet.has(row.image_id)) continue;
      const arr = sectionImageMap.get(row.section_id) || [];
      arr.push(row.image_id);
      sectionImageMap.set(row.section_id, arr);
    }

    const sections = (rawSections || [])
      .map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        // Per-section order the photographer arranged (null = event default).
        sortMode: s.sort_mode ?? null,
        sortSeed: s.sort_seed ?? null,
        imageIds: sectionImageMap.get(s.id) || [],
      }))
      .filter((s) => s.imageIds.length > 0);

    // 7b. Which photos go out in this response. A guest's page asks for
    // `?part=first` and then `?part=rest`: the first part is this same
    // payload with only the photos the first screen reads (the landing
    // section and the cover's candidates), so it draws before the whole
    // gallery is signed and sent. Null = one part, everything goes now.
    // The rule and why the first screen cannot change later: first-screen.ts.
    const part = request.nextUrl.searchParams.get("part");
    const firstIds =
      part === "first" && !isSelectionShare
        ? firstScreenImageIds({
            images: rawImages.map((img) => ({
              id: img.id as string,
              parsedName: img.parsed_name as string | null,
              originalFilename: img.original_filename as string,
              mediaType: (img.media_type ?? "image") as string,
            })),
            sections: sections.length > 0 ? sections : undefined,
            settings: gallerySettings,
          })
        : null;
    const sentRows = firstIds
      ? rawImages.filter((img) => firstIds.has(img.id))
      : rawImages;

    // 8. Sign the photos going out (grid thumbnails at 400px + 800px for
    // srcset, original for lightbox). Thumbnails use the presign memo so
    // repeat visits within a session keep cache-friendly, stable URLs.
    //
    // Two separate questions, deliberately NOT one flag:
    //
    //  - May the guest SAVE an original? NO DOWNLOAD URL IS EVER IN THIS
    //    PAYLOAD (2026-11-02, lesson 199). A guest's Download button asks
    //    POST /api/gallery/[slug]/image-download at the click, which applies
    //    allow_download, the password cookie and the per-image PIN through
    //    authorizeShareDownload. That route was built for PIN-gated shares
    //    (the PIN used to be enforced in the browser alone, so every original
    //    sat presigned in this JSON, pre-alpha audit 2026-08-10); now every
    //    share uses it, because signing a download URL for every photo was a
    //    quarter of this payload's signing for a button most guests never
    //    press. The client already fetched on click whenever the URL was
    //    missing, so no screen changed.
    //  - May the guest VIEW at full resolution? Only the PIN forces a step
    //    down here. It has to: for a JPEG the display key IS the original key,
    //    so a full-res lightbox would serve the very bytes the PIN withholds,
    //    through a field that isn't named "download". A plain no-download
    //    share keeps its full-res lightbox exactly as before — dropping every
    //    proofing gallery to 800px is a visible quality regression, and the
    //    presign is the real gate regardless.
    const displayWithheld = share.require_pin_individual ?? false;

    const images = await Promise.all(
      sentRows.map(async (img) => {
        // Branded copies when the overlay is live, the photo's own files
        // otherwise (withheld photos were filtered out in 5b). display null =
        // no withheld-safe rendition exists (video), so the asset is omitted
        // rather than leaked. See getWithheldDisplayKey.
        const serve = overlayServeFor(overlay, img);
        const keys = guestPhotoKeys(
          share.event_id,
          img,
          serve.kind === "withheld" ? { kind: "plain" } : serve,
          displayWithheld
        );

        const urls = await Promise.all([
          getCachedThumbnailUrl(keys.md),
          getCachedThumbnailUrl(keys.lg),
          // Lightbox/full view: web-viewable original, or the 800px JPEG for
          // non-renderable formats (TIFF) and for withheld originals.
          keys.display
            ? getCachedDownloadUrl(keys.display, 14400)
            : Promise.resolve(null),
        ]);

        const result: Record<string, unknown> = {
          id: img.id,
          thumbnailUrl: urls[0],
          thumbnailLgUrl: urls[1],
          ...(urls[2] ? { originalUrl: urls[2] } : {}),
          originalFilename: img.original_filename,
          parsedName: img.parsed_name,
          width: img.width,
          height: img.height,
          dominantColor: img.dominant_color ?? null,
          takenAt: img.taken_at,
          mediaType: img.media_type ?? "image",
          focalX: img.focal_x ?? null,
          focalY: img.focal_y ?? null,
        };

        return result;
      })
    );

    // Generate presigned URL for cover image if cover is enabled. The hero is
    // an event photo like any other, so a PIN-gated share must not hand out
    // its full original either. (The public /cover route, which fronts emails
    // and OG cards, has always served the 800px rendition.)
    const coverKey =
      cover.enabled && cover.imageId && coverImageRow
        ? displayWithheld
          ? getWithheldDisplayKey(coverImageRow.r2_key)
          : getDisplayKey(coverImageRow.r2_key)
        : null;
    if (coverImageRow && coverKey) {
      gallerySettings.coverImageUrl = await getPresignedDownloadUrl(
        coverKey,
        14400
      );
      // No manual crop anchor on the cover → fall back to the image's own
      // focal point (face-derived or picked in the editor) so faces survive
      // the hero crop by default.
      if (!cover.focalPoint && coverImageRow.focal_x != null && coverImageRow.focal_y != null) {
        gallerySettings.coverFocalPoint = {
          x: coverImageRow.focal_x / 100,
          y: coverImageRow.focal_y / 100,
        };
      }
      // Photo-cover fit (scale-to-fit for logos) + breathing room.
      gallerySettings.coverImageFit = cover.image?.fit ?? "cover";
      gallerySettings.coverImagePadding = cover.image?.padding;
    }

    /**
     * 9. Increment view count + log activity (deferred until after response)
     *
     * THE OWNER'S OWN VISIT IS NOT A VIEW. Views are what
     * `src/lib/events/status.ts` reads as delivery evidence — a gallery counts
     * as "opened" because someone looked at it, not because an email was sent.
     * So the photographer opening their own live gallery to check it would mark
     * it as seen by the client, and there is no way to tell the two apart
     * afterwards.
     *
     * This became load-bearing when the event page grew a "View" button
     * pointing at the real share (Mason, 2026-08-15: "there's no other way to
     * click through to the actual public gallery"). Before that, the owner
     * route was the only way in and the question never arose.
     *
     * ONE VISIT IS ONE VIEW. The page asks for `?part=first` and then
     * `?part=rest` (7b); only the first is counted.
     */
    const viewerId = await getOptionalUserId();
    const isOwnerViewing = !!event.user_id && viewerId === event.user_id;

    if (!isOwnerViewing && part !== "rest") {
      after(async () => {
        const svc = createServiceClient();
        await svc.rpc("increment_share_views", { p_share_id: share.id });
        // activity_log.user_id is NOT NULL — an ownerless event has nothing to
        // attribute the view to, so skip the log rather than fail the insert.
        if (!event.user_id) return;
        logActivity({
          userId: event.user_id,
          action: "share_view",
          eventId: share.event_id,
          shareId: share.id,
        });
      });
    }

    return NextResponse.json({
      eventName: event.name,
      eventDate: event.event_date,
      customMessage: share.custom_message,
      allowDownload: share.allow_download,
      allowFavorites: share.allow_favorites,
      requirePinBulk: share.require_pin_bulk ?? false,
      requirePinIndividual: share.require_pin_individual ?? false,
      images,
      sections:
        !isSelectionShare && sections.length > 0 ? sections : undefined,
      shareId: share.id,
      branding,
      settings: gallerySettings,
      // Read from the SAME scope resolver that decides what this share exposes,
      // so "is this curated" can never disagree with "what do you get".
      curated: shareScopeIsCurated(scope),
      // Present only on a first part that holds fewer than every photo: the
      // page then asks for `?part=rest` and swaps it in.
      ...(firstIds ? { partial: { imageCount: rawImages.length } } : {}),
    });
  } catch (error) {
    console.error("Gallery error:", error);
    return NextResponse.json({ error: "Failed to load gallery" }, { status: 500 });
  }
}
