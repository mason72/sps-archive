import { NextRequest, NextResponse } from "next/server";
import { nanoid } from "nanoid";
import { getAuthUser } from "@/lib/auth/helpers";
import { reportSystemError } from "@/lib/monitoring/report";
import { getCachedThumbnailUrl, getThumbnailKey } from "@/lib/r2/client";
import { loadPickPhotos, parsePicksInput } from "@/lib/picks/resolve";

/** GET /api/picks: the owner's links, newest first. This list is where a link is turned off, so it holds them all. */
export async function GET() {
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;
    const { data, error } = await supabase
      .from("picks")
      .select("id, slug, title, image_ids, is_active, view_count, created_at")
      .eq("user_id", user!.id)
      .order("created_at", { ascending: false })
      .limit(1000);
    if (error) throw error;

    const covers = await loadPickPhotos(supabase, user!.id, (data ?? []).map((p) => p.image_ids[0]));
    const coverKey = new Map(covers.map((c) => [c.id, c.r2Key]));
    const picks = await Promise.all(
      (data ?? []).map(async (p) => {
        const key = coverKey.get(p.image_ids[0]);
        return {
          id: p.id,
          slug: p.slug,
          title: p.title,
          count: p.image_ids.length,
          isActive: p.is_active,
          views: p.view_count,
          createdAt: p.created_at,
          coverUrl: key ? await getCachedThumbnailUrl(getThumbnailKey(key)) : null,
        };
      })
    );
    return NextResponse.json({ picks });
  } catch (error) {
    await reportSystemError("picks.list", error, {});
    return NextResponse.json({ error: "Couldn't load your links" }, { status: 500 });
  }
}

/** POST /api/picks {title, note?, imageIds}: make a link. */
export async function POST(request: NextRequest) {
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;

    const parsed = parsePicksInput(await request.json().catch(() => null));
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    const { title, note, imageIds } = parsed.value;
    if (!title) return NextResponse.json({ error: "Give the link a title" }, { status: 400 });
    if (!imageIds) return NextResponse.json({ error: "Pick at least one photo" }, { status: 400 });

    // Refuse rather than drop: a link with fewer photos than were picked is a
    // surprise the owner finds out about from the client.
    const photos = await loadPickPhotos(supabase, user!.id, imageIds);
    if (photos.length !== imageIds.length) {
      const usable = new Set(photos.map((p) => p.id));
      return NextResponse.json(
        {
          error: "Some of these photos can't be shared (their gallery has a password, or the photo is gone)",
          unavailable: imageIds.filter((id) => !usable.has(id)),
        },
        { status: 400 }
      );
    }

    const { data, error } = await supabase
      .from("picks")
      .insert({ user_id: user!.id, slug: nanoid(12), title, note: note ?? null, image_ids: imageIds })
      .select("id, slug")
      .single();
    if (error) throw error;
    return NextResponse.json({ id: data.id, slug: data.slug, isActive: true }, { status: 201 });
  } catch (error) {
    await reportSystemError("picks.create", error, {});
    return NextResponse.json({ error: "Couldn't create the link" }, { status: 500 });
  }
}
