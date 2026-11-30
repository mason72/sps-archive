import { NextRequest, NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";
import { syncSitePublication } from "@/lib/site/membership";
import { ownedImageIds } from "@/lib/auth/ownership";

/**
 * GET /api/sections/[sectionId]/images?list=true
 * List image IDs belonging to a section.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ sectionId: string }> }
) {
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;

    const { sectionId } = await params;

    // Verify section ownership through event chain
    const { data: section } = await supabase
      .from("sections")
      .select("id, event_id")
      .eq("id", sectionId)
      .single();

    if (!section) {
      return NextResponse.json({ error: "Section not found" }, { status: 404 });
    }

    const { data: event } = await supabase
      .from("events")
      .select("id")
      .eq("id", section.event_id)
      .eq("user_id", user!.id)
      .single();

    if (!event) {
      // Same answer as a missing section: a different one told a caller
      // which section ids exist in other accounts (pilot sweep, 2026-11-29).
      return NextResponse.json({ error: "Section not found" }, { status: 404 });
    }

    const { data: rows, error } = await supabase
      .from("section_images")
      .select("image_id")
      .eq("section_id", sectionId)
      .order("sort_order", { ascending: true });

    if (error) throw error;

    return NextResponse.json({
      imageIds: (rows || []).map((r) => r.image_id),
    });
  } catch (error) {
    console.error("List section images error:", error);
    return NextResponse.json(
      { error: "Failed to list section images" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/sections/[sectionId]/images
 * Add images to a section.
 * Body: { imageIds: string[] }
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ sectionId: string }> }
) {
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;

    const { sectionId } = await params;
    const body = await request.json();
    const { imageIds } = body as { imageIds: string[] };

    if (!Array.isArray(imageIds) || !imageIds.length) {
      return NextResponse.json(
        { error: "imageIds is required" },
        { status: 400 }
      );
    }

    // Verify section ownership through event chain
    const { data: section } = await supabase
      .from("sections")
      .select("id, event_id, name, site_scene_key, locked")
      .eq("id", sectionId)
      .single();

    if (!section) {
      return NextResponse.json({ error: "Section not found" }, { status: 404 });
    }

    const { data: event } = await supabase
      .from("events")
      .select("id")
      .eq("id", section.event_id)
      .eq("user_id", user!.id)
      .single();

    if (!event) {
      // Same answer as a missing section: a different one told a caller
      // which section ids exist in other accounts (pilot sweep, 2026-11-29).
      return NextResponse.json({ error: "Section not found" }, { status: 404 });
    }

    if (section.locked) {
      return NextResponse.json(
        { error: `"${section.name}" is locked — unlock it to add images.` },
        { status: 423 }
      );
    }

    // Only the caller's OWN photos may be linked. Owning the section is not
    // enough: the editor, mosaic covers and the recap read a section's members
    // by id, so a foreign id linked here was served back as the caller's own
    // (pilot audit, 2026-11-14). Same-owner photos from other events still
    // link; that is how the TDP Website and Work galleries are built.
    const owned = await ownedImageIds(supabase, user!.id, imageIds);
    const linkIds = [...new Set(imageIds)].filter((id) => owned.has(id));
    if (linkIds.length === 0) {
      return NextResponse.json({ error: "Images not found" }, { status: 404 });
    }

    // Get max sort_order in this section (maybeSingle — an empty section has
    // no rows, and .single() treats zero rows as an error)
    const { data: maxSort } = await supabase
      .from("section_images")
      .select("sort_order")
      .eq("section_id", sectionId)
      .order("sort_order", { ascending: false })
      .limit(1)
      .maybeSingle();

    let nextOrder = (maxSort?.sort_order ?? -1) + 1;

    // Insert image links (upsert to handle duplicates gracefully)
    const rows = linkIds.map((imageId) => ({
      section_id: sectionId,
      image_id: imageId,
      sort_order: nextOrder++,
    }));

    const { error } = await supabase
      .from("section_images")
      .upsert(rows, { onConflict: "section_id,image_id" });

    if (error) throw error;

    // Website sections publish by membership: mirror public variants now.
    if (section.site_scene_key) {
      await syncSitePublication(supabase, linkIds);
    }

    return NextResponse.json({
      added: linkIds.length,
      skipped: imageIds.length - linkIds.length,
    });
  } catch (error) {
    console.error("Add images to section error:", error);
    return NextResponse.json(
      { error: "Failed to add images to section" },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/sections/[sectionId]/images
 * Remove images from a section (does NOT delete images).
 * Body: { imageIds: string[] }
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ sectionId: string }> }
) {
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;

    const { sectionId } = await params;
    const body = await request.json();
    const { imageIds } = body as { imageIds: string[] };

    if (!imageIds?.length) {
      return NextResponse.json(
        { error: "imageIds is required" },
        { status: 400 }
      );
    }

    // Verify section ownership
    const { data: section } = await supabase
      .from("sections")
      .select("id, event_id, name, site_scene_key, locked")
      .eq("id", sectionId)
      .single();

    if (!section) {
      return NextResponse.json({ error: "Section not found" }, { status: 404 });
    }

    const { data: event } = await supabase
      .from("events")
      .select("id")
      .eq("id", section.event_id)
      .eq("user_id", user!.id)
      .single();

    if (!event) {
      // Same answer as a missing section: a different one told a caller
      // which section ids exist in other accounts (pilot sweep, 2026-11-29).
      return NextResponse.json({ error: "Section not found" }, { status: 404 });
    }

    if (section.locked) {
      return NextResponse.json(
        { error: `"${section.name}" is locked — unlock it to remove images.` },
        { status: 423 }
      );
    }

    const { error } = await supabase
      .from("section_images")
      .delete()
      .eq("section_id", sectionId)
      .in("image_id", imageIds);

    if (error) throw error;

    // Leaving a website section may unpublish (sync checks for remaining
    // membership in OTHER website sections before deleting public copies).
    // Only the caller's own photos: the sync copies and deletes public files
    // and fills in focal points, so a foreign id must never reach it (every
    // other caller already filters; pilot sweep, 2026-11-29).
    if (section.site_scene_key) {
      const owned = await ownedImageIds(supabase, user!.id, imageIds);
      const mine = imageIds.filter((id) => owned.has(id));
      if (mine.length > 0) await syncSitePublication(supabase, mine);
    }

    return NextResponse.json({ removed: imageIds.length });
  } catch (error) {
    console.error("Remove images from section error:", error);
    return NextResponse.json(
      { error: "Failed to remove images from section" },
      { status: 500 }
    );
  }
}
