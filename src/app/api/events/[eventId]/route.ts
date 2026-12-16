import { NextRequest, NextResponse, after } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";
import { invalidateDashboardStats } from "@/lib/dashboard/stats";
import { mergeClientSettings } from "@/lib/events/settings-guard";
import { getCachedThumbnailUrl, getThumbnailKey } from "@/lib/r2/client";
import { collectEventAssets, purgeEventAssets, purgeEventOwnedFiles } from "@/lib/events/purge-assets";
import { normalizeCoverSettings, coverNeedsRaster } from "@/types/event-settings";
import { inngest } from "@/lib/inngest/client";
import { liveOverlay } from "@/lib/overlay/state";
import { ensureWebsiteSections } from "@/lib/site/gallery";
import { scheduleSiteRevalidate } from "@/lib/site/revalidate";
import { reportSystemError } from "@/lib/monitoring/report";
import { loadSectionLinks } from "@/lib/sections/gallery-members";
import { fetchPagesInWaves } from "@/lib/supabase/paged";

// DELETE finishes its R2 cleanup in after(), which runs inside this budget. A
// 6,000-photo event is ~24,000 object deletes, about a minute at 32 at a time.
export const maxDuration = 300;

/**
 * GET /api/events/[eventId]
 *
 * Returns a single event with all related data:
 * - Event metadata
 * - Images (with presigned thumbnail URLs)
 * - Stacks (with nested images and person names)
 * - Sections (with image counts)
 */
/** The event half of the payload, shared by the full read and `?scope=event`. */
function eventPayload(event: {
  id: string; name: string; slug: string | null; event_type: string | null;
  event_date: string | null; description: string | null; settings: unknown;
  created_at: string; recap?: unknown;
}) {
  return {
    id: event.id,
    name: event.name,
    slug: event.slug,
    event_type: event.event_type,
    event_date: event.event_date,
    description: event.description,
    settings: event.settings || {},
    created_at: event.created_at,
    // The SPS delivery recap snapshot (migration 095), raw: the share
    // composer parses it through normalizeRecap(). Owner-only payload, so
    // handing over the aggregates is fine; they hold no guest data.
    recap: event.recap ?? null,
  };
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ eventId: string }> }
) {
  let eventIdForReport: string | undefined;
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;

    const { eventId } = await params;
    eventIdForReport = eventId;

    // 1. Fetch event — OWNERSHIP-SCOPED. getAuthUser's service client bypasses
    // RLS, so without the user_id filter this returned any tenant's full
    // gallery (images + presigned thumbs) to any logged-in user (lessons #2/#14).
    const { data: event, error: eventError } = await supabase
      .from("events")
      .select("*")
      .eq("id", eventId)
      .eq("user_id", user!.id)
      .single();

    if (eventError || !event) {
      return NextResponse.json(
        { error: "Event not found" },
        { status: 404 }
      );
    }

    // 1a. `?scope=event`: the event row alone, for screens that need its name,
    // settings and recap but none of its photos. The share composer used to
    // load the whole gallery (10,208 presigned thumbnails for WebexOne) to
    // show a compose form, and sat on "Loading…" for 30 s on the day of the
    // send (2026-10-09). Same ownership check as above; nothing else.
    if (new URL(request.url).searchParams.get("scope") === "event") {
      return NextResponse.json({ event: eventPayload(event) });
    }

    // 1b. The TDP Website gallery materializes newly registered scenes on
    // open (idempotent; one indexed read when complete). With the globe
    // picker retired, this is the path that keeps "adding a scene is a
    // one-line registry change" true.
    if ((event.settings as Record<string, unknown> | null)?.website === true) {
      try {
        await ensureWebsiteSections(supabase, event.id);
      } catch (err) {
        console.error("Website section scaffold failed:", err);
      }
    }

    // 2. Fetch ALL images for this event (paginated — Supabase defaults to 1000)
    // The source-event join (name/city) and service/featured feed the website
    // curation editor — the TDP Website gallery shows images that live in
    // other events, and captions are sourced from those events.
    const IMAGE_FIELDS =
      "id, r2_key, original_filename, aesthetic_score, sharpness_score, stack_id, stack_rank, parsed_name, processing_status, processing_error, width, height, created_at, taken_at, focal_x, focal_y, service, featured, media_type, duration_seconds, event_id, sps_source_image_id, is_cover_upload, events!event_id(name, city)";
    const PAGE_SIZE = 1000;

    // Count first, then fetch every page IN PARALLEL. The old sequential
    // while-loop cost one round-trip per 1,000 rows — six of them, ~1s, on a
    // 5,787-image event, with each page waiting on the one before it for no
    // reason. One count plus N concurrent ranges is the same data in roughly
    // the time of a single page.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const readImages = async (): Promise<any[]> => {
      const { count: imageCount, error: countError } = await supabase
        .from("images")
        .select("id", { count: "exact", head: true })
        .eq("event_id", eventId);
      if (countError) throw countError;

      const pageCount = Math.ceil((imageCount ?? 0) / PAGE_SIZE);
      const pages = await fetchPagesInWaves(
        (i) =>
          supabase
            .from("images")
            .select(IMAGE_FIELDS)
            .eq("event_id", eventId)
            // Show every image that exists. processing_status only reflects the
            // (now decoupled) thumbnail/AI step — an image with a successful R2
            // upload must appear in the grid regardless, falling back to the
            // original if no thumbnail yet. Filtering by status here is what hid
            // hundreds of perfectly-good uploads marked 'failed' by the old
            // pipeline.
            .order("created_at", { ascending: true })
            // created_at is not unique (Webex One has 8 pairs of photos that
            // share one, measured 2026-11-02), and offset paging over a
            // non-unique order can show one photo twice and drop another when
            // a pair straddles a page boundary (lesson 199).
            .order("id", { ascending: true })
            .range(i * PAGE_SIZE, i * PAGE_SIZE + PAGE_SIZE - 1),
        0,
        pageCount
      );
      return pages.flatMap((page) => {
        if (page.error) throw page.error;
        return page.data ?? [];
      });
    };

    // 2b. Section membership for ALL images, attached to each image's payload
    // as sectionIds. This lets the client filter by section purely in memory
    // (no per-section-switch round-trip), which removes the fetch-then-filter
    // race that showed "No images yet" on populated sections. Each section's
    // members also arrive in sort_order order (the manual arrangement) so the
    // client can render the "Manual" sort.
    //
    // Read by SECTION ID through loadSectionLinks, never by joining sections
    // and filtering on sections.event_id. PostgREST runs that join filter
    // against the whole 1.7M-row section_images table on every 1,000-row page:
    // 1.4 s a page, 12.7 s of a 16 s load on Webex One (8,248 photos), against
    // 0.8 s for the same rows by section id (2026-11-02, lesson 198). The same
    // SQL straight in Postgres takes 11 ms; the cost is the API's shape.
    const readSections = async () => {
      const { data, error } = await supabase
        .from("sections")
        .select("id, name, is_auto, sort_order, created_at, site_scene_key, locked, job_meta, sort_mode, sort_seed, highlights_auto_count, highlights_auto_filled_at")
        .eq("event_id", eventId)
        // created_at is a stable tiebreaker so equal sort_orders never shuffle
        // between reloads.
        .order("sort_order", { ascending: true })
        .order("created_at", { ascending: true });
      if (error) throw error;
      const rows = data ?? [];
      return { rows, links: await loadSectionLinks(supabase, rows.map((s) => s.id)) };
    };

    // The two reads share nothing, so neither waits on the other.
    const [imageRows, sectionRead] = await Promise.all([readImages(), readSections()]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let rawImages: any[] = imageRows;
    const rawSections = sectionRead.rows;

    // The cover image must never appear in the grid / sections, even if a
    // legacy cover still has a section link. Identify it from settings and skip
    // its membership rows below.
    const coverImageId =
      ((event.settings as Record<string, unknown> | null)?.cover as
        | Record<string, unknown>
        | undefined)?.imageId as string | undefined;

    const sectionIdsByImage = new Map<string, string[]>();
    const orderedImageIdsBySection = new Map<string, string[]>();
    for (const link of sectionRead.links) {
      // Drop any cover-image membership so it stays out of the gallery.
      if (coverImageId && link.image_id === coverImageId) continue;
      const arr = sectionIdsByImage.get(link.image_id);
      if (arr) arr.push(link.section_id);
      else sectionIdsByImage.set(link.image_id, [link.section_id]);

      const ordered = orderedImageIdsBySection.get(link.section_id);
      if (ordered) ordered.push(link.image_id);
      else orderedImageIdsBySection.set(link.section_id, [link.image_id]);
    }

    // 2b'. A cover upload (a client logo, is_cover_upload) is never a gallery
    // photo. The CURRENT cover stays in the payload for the Design tab's
    // preview (flagged isCover, so no view shows it); a replaced one is
    // dropped, or it sat in "All Images" where it could be selected, sorted
    // and zipped (lesson 184).
    rawImages = rawImages.filter(
      (img) => img.id === coverImageId || !img.is_cover_upload
    );

    // 2c. Sections may contain images from OTHER events — the TDP Website
    // gallery is built this way (its sections hold curated images that live in
    // their source events). Fetch any member images the event_id query above
    // missed so they render in the grid like local ones.
    //
    // OWNER-SCOPED: only photos from this account's own events. A section
    // once accepted any image id, and this read then signed another account's
    // thumbnails, filenames and gallery names into the caller's editor (pilot
    // audit, 2026-11-14). The link route now refuses foreign ids; this is the
    // second guard, so a link that got in by any other road is still not served.
    const EXTERNAL_FIELDS = IMAGE_FIELDS.replace(
      "events!event_id(name, city)",
      "events!event_id!inner(name, city, user_id)"
    );
    // Without `!inner` the user_id filter below only nulls the embed and the
    // rows still come back, so a silent no-op replace would reopen the hole.
    if (EXTERNAL_FIELDS === IMAGE_FIELDS) {
      throw new Error("EXTERNAL_FIELDS lost its !inner owner join; update the replace with IMAGE_FIELDS");
    }
    {
      const localIds = new Set(rawImages.map((img) => img.id as string));
      const externalIds = [...sectionIdsByImage.keys()].filter(
        (id) => !localIds.has(id)
      );
      // 100 ids per request: an `.in()` list rides in the URL, and around 500
      // uuids the request fails outright (platform gotcha, 2026-10-24). Up to
      // 8 requests at a time; the chunks share nothing.
      const ID_CHUNK = 100;
      const IN_FLIGHT = 8;
      for (let i = 0; i < externalIds.length; i += ID_CHUNK * IN_FLIGHT) {
        const wave = externalIds.slice(i, i + ID_CHUNK * IN_FLIGHT);
        const chunks = await Promise.all(
          Array.from({ length: Math.ceil(wave.length / ID_CHUNK) }, (_, j) =>
            supabase
              .from("images")
              .select(EXTERNAL_FIELDS)
              .in("id", wave.slice(j * ID_CHUNK, (j + 1) * ID_CHUNK))
              .eq("events.user_id", user!.id)
          )
        );
        for (const { data: externals, error: extError } of chunks) {
          if (extError) throw extError;
          rawImages = rawImages.concat(externals ?? []);
        }
      }
    }

    // 3. Sign ONLY grid thumbnails per image (400px + 800px so the client can
    // srcset-pick by tile width/DPR). The full-res original is signed lazily
    // by GET /api/images/[imageId] when the lightbox opens — that keeps
    // presigning and the payload small, and it stays fully private (no public
    // bucket). URLs come from the presign memo so repeat fetches (live
    // refresh during uploads) return byte-identical URLs and the browser
    // cache holds.
    const images = await Promise.all(
      (rawImages || []).map(async (img) => {
        const [thumbnailUrl, thumbnailLgUrl] = await Promise.all([
          getCachedThumbnailUrl(getThumbnailKey(img.r2_key)),
          getCachedThumbnailUrl(getThumbnailKey(img.r2_key, "thumb-lg")),
        ]);
        return {
          id: img.id,
          r2Key: img.r2_key,
          thumbnailUrl,
          thumbnailLgUrl,
          originalFilename: img.original_filename,
          aestheticScore: img.aesthetic_score,
          sharpnessScore: img.sharpness_score,
          stackId: img.stack_id,
          stackRank: img.stack_rank,
          parsedName: img.parsed_name,
          processingStatus: img.processing_status,
          processingError: img.processing_error ?? null,
          mediaType: img.media_type ?? "image",
          durationSeconds: img.duration_seconds ?? null,
          width: img.width,
          height: img.height,
          createdAt: img.created_at,
          takenAt: img.taken_at,
          focalX: img.focal_x,
          focalY: img.focal_y,
          service: img.service,
          featured: img.featured ?? false,
          eventId: img.event_id,
          eventName: img.events?.name ?? null,
          eventCity: img.events?.city ?? null,
          sectionIds: sectionIdsByImage.get(img.id) ?? [],
          isCover: coverImageId ? img.id === coverImageId : false,
          // An AI render SimplePhotoShare generated and the pull brought across
          // (migration 076). The ONE marker; the AI Looks button counts these.
          isAiRender: !!img.sps_source_image_id,
        };
      })
    );

    // 4. Fetch stacks with person names
    const { data: rawStacks, error: stacksError } = await supabase
      .from("stacks")
      .select("id, stack_type, cover_image_id, image_count, person_id")
      .eq("event_id", eventId);

    if (stacksError) throw stacksError;

    // Look up person names for face stacks
    const personIds = (rawStacks || [])
      .map((s) => s.person_id)
      .filter(Boolean) as string[];

    let personMap: Record<string, string | null> = {};
    if (personIds.length > 0) {
      const { data: persons } = await supabase
        .from("persons")
        .select("id, name")
        .in("id", personIds);

      personMap = (persons || []).reduce(
        (acc, p) => ({ ...acc, [p.id]: p.name }),
        {} as Record<string, string | null>
      );
    }

    // Nest images within their stacks
    const stacks = (rawStacks || []).map((stack) => ({
      id: stack.id,
      stackType: stack.stack_type,
      imageCount: stack.image_count,
      personName: stack.person_id ? personMap[stack.person_id] || null : null,
      images: images
        .filter((img) => img.stackId === stack.id)
        .sort((a, b) => (a.stackRank ?? 999) - (b.stackRank ?? 999)),
    }));

    // 5. Sections (read in step 2b) with image counts.
    // Image counts per section, computed from the membership we already loaded
    // (no per-section count query — replaces the old N+1).
    const sectionCounts = new Map<string, number>();
    for (const ids of sectionIdsByImage.values()) {
      for (const sid of ids) {
        sectionCounts.set(sid, (sectionCounts.get(sid) ?? 0) + 1);
      }
    }
    const sections = (rawSections || []).map((section) => ({
      id: section.id,
      name: section.name,
      isAuto: section.is_auto,
      sortOrder: section.sort_order,
      // Website scene this section feeds (TDP Website gallery), else null.
      siteSceneKey: section.site_scene_key ?? null,
      // Soft guard against inadvertent edits — see 021_section_locks.sql.
      locked: section.locked ?? false,
      // Job-sheet metadata (TDP Work gallery job sections), else null.
      jobMeta: section.job_meta ?? null,
      // Per-section photo order (null = inherit the event default).
      sortMode: section.sort_mode ?? null,
      sortSeed: section.sort_seed ?? null,
      // Highlights auto-fill state (migration 086).
      highlightsAutoCount: section.highlights_auto_count ?? null,
      highlightsAutoFilledAt: section.highlights_auto_filled_at ?? null,
      imageCount: sectionCounts.get(section.id) ?? 0,
      // Members in manual (sort_order) order — drives the "Manual" sort.
      imageIds: orderedImageIdsBySection.get(section.id) ?? [],
    }));

    return NextResponse.json({
      event: eventPayload(event),
      images,
      stacks,
      sections,
    });
  } catch (error) {
    // Reported, not just logged: on 2026-09-24 this page failed under database
    // load and left no trace anywhere but a screenshot (lesson 168).
    await reportSystemError("events.detail", error, { eventId: eventIdForReport });
    return NextResponse.json(
      { error: "Failed to load event" },
      { status: 500 }
    );
  }
}

/** PATCH /api/events/[eventId] — Update event settings */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ eventId: string }> }
) {
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;

    const { eventId } = await params;
    const body = await request.json();

    // Build update object
    const updates: Record<string, unknown> = {};

    if (body.name !== undefined) updates.name = body.name;
    if (body.description !== undefined) updates.description = body.description;
    if (body.eventDate !== undefined) updates.event_date = body.eventDate;
    if (body.eventType !== undefined) updates.event_type = body.eventType;
    // City feeds the website's "Event — City" captions via the site scene API.
    if (body.city !== undefined) updates.city = body.city || null;
    if (body.pinned !== undefined)
      updates.pinned_at = body.pinned ? new Date().toISOString() : null;

    // Settings: deep merge with existing (scope the read to the owner too —
    // the merged value is only written via the user-scoped update below, but
    // there's no reason to read another tenant's settings first).
    let previousCoverJson: string | null = null;
    let previousOverlayHash: string | null | undefined = undefined;
    if (body.settings !== undefined) {
      const { data: existing, error: existingError } = await supabase
        .from("events")
        .select("settings")
        .eq("id", eventId)
        .eq("user_id", user!.id)
        .maybeSingle();
      // Never merge onto {} after a failed read: the merge holds server-owned
      // keys at their STORED value, so an empty read would erase `work` /
      // `website` from the real TDP galleries (review of the pilot audit).
      if (existingError) {
        return NextResponse.json({ error: "Failed to read event settings" }, { status: 503 });
      }
      if (!existing) {
        return NextResponse.json({ error: "Event not found" }, { status: 404 });
      }

      const currentSettings =
        (existing.settings as Record<string, unknown>) || {};
      previousCoverJson = JSON.stringify(
        normalizeCoverSettings(currentSettings.cover)
      );
      previousOverlayHash = liveOverlay(eventId, currentSettings)?.hash ?? null;
      // Server-owned keys (work/website) keep their stored value; see settings-guard.
      updates.settings = mergeClientSettings(currentSettings, body.settings);
    }

    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: "No fields to update" }, { status: 400 });
    }

    const { data, error } = await supabase
      .from("events")
      .update(updates)
      .eq("id", eventId)
      .eq("user_id", user!.id)
      .select()
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    // Cover settings feed the email/OG raster — recompose when they change.
    // The client's debounced save always sends the WHOLE settings object, so
    // compare normalized cover before/after: font/grid/color tweaks must not
    // enqueue composites. (Fire-and-forget; the Inngest function debounces
    // per event, so slider drags collapse into one composite.)
    if (body.settings?.cover !== undefined && previousCoverJson !== null) {
      const cover = normalizeCoverSettings(body.settings.cover);
      if (cover.enabled && JSON.stringify(cover) !== previousCoverJson) {
        // Face-scan the cover's source images and fill missing focal points
        // (all cover types crop somewhere: hero, tiles, fade frames, OG).
        await inngest
          .send({ name: "cover/focal.suggest", data: { eventId } })
          .catch(() => {});
        if (coverNeedsRaster(cover)) {
          await inngest
            .send({ name: "cover/raster.generate", data: { eventId } })
            .catch(() => {});
        }
      }
    }

    // Overlay switched on or changed: render the branded copies. Debounced per
    // event in the job, so slider drags collapse into one run. Switching it
    // off needs no job (guests get the photos as they are at once).
    if (previousOverlayHash !== undefined) {
      const next = liveOverlay(eventId, updates.settings)?.hash ?? null;
      if (next && next !== previousOverlayHash) {
        await inngest
          .send({ name: "overlay/render", data: { eventId } })
          .catch(() => {});
      }
    }

    // Name/city feed the site's captions for this event's published images —
    // refresh the site cache iff any of its images are on the website.
    if ("name" in updates || "city" in updates) {
      const { data: published } = await supabase
        .from("images")
        .select("id")
        .eq("event_id", eventId)
        .not("site_published_at", "is", null)
        .limit(1);
      if (published?.length) scheduleSiteRevalidate();
    }

    return NextResponse.json({ event: data });
  } catch (error) {
    console.error("Update event error:", error);
    return NextResponse.json(
      { error: "Failed to update event" },
      { status: 500 }
    );
  }
}

/** DELETE /api/events/[eventId] — Delete an event and all its data */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ eventId: string }> }
) {
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;

    const { eventId } = await params;

    // Verify ownership
    const { data: event } = await supabase
      .from("events")
      .select("id, user_id")
      .eq("id", eventId)
      .eq("user_id", user!.id)
      .single();

    if (!event) {
      return NextResponse.json({ error: "Event not found" }, { status: 404 });
    }

    // Collect every image's R2 key BEFORE the DB cascade wipes the rows — the
    // cascade only deletes database rows, so without this the originals +
    // thumbnails live on in R2 forever (this was the main storage leak).
    // Throws on a read error, so a partial list never reaches the delete.
    const assets = await collectEventAssets(supabase, eventId);

    // Delete event (cascades to images, stacks, sections, shares, favorites)
    const { error } = await supabase
      .from("events")
      .delete()
      .eq("id", eventId)
      .eq("user_id", user!.id);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    // The archive's stats row counted this gallery; recount on the next load.
    await invalidateDashboardStats(supabase, user!.id);

    // Clean up R2 for every image (original + thumbnails + video rendition),
    // then the event's own logo, cover raster and guest list (PII), after the
    // response, inside after() so Vercel keeps the function alive
    // until it finishes. A bare `void Promise.all` could be frozen partway.
    // Two independent steps: a failure in the image purge must not strand
    // the guest list, which is the file that matters most to delete.
    after(async () => {
      const [images, owned] = await Promise.allSettled([
        purgeEventAssets(supabase, assets),
        purgeEventOwnedFiles(eventId),
      ]);
      for (const [step, r] of [["images", images], ["owned", owned]] as const) {
        if (r.status === "rejected") {
          await reportSystemError(`events.delete.r2-cleanup.${step}`, r.reason, { eventId, files: assets.size });
        } else if (r.value.failedKeys.length > 0) {
          await reportSystemError(
            `events.delete.r2-cleanup.${step}`,
            new Error(`${r.value.failedKeys.length} R2 objects failed to delete`),
            { eventId, deleted: r.value.deleted, failedCount: r.value.failedKeys.length, failedSample: r.value.failedKeys.slice(0, 20) }
          );
        }
      }
    });

    return NextResponse.json({ deleted: true });
  } catch (error) {
    await reportSystemError("events.delete", error);
    return NextResponse.json(
      { error: "Failed to delete event" },
      { status: 500 }
    );
  }
}
