import { NextRequest, NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";
import { reportSystemError } from "@/lib/monitoring/report";
import { UUID, loadPickPhotos, parsePicksInput } from "@/lib/picks/resolve";
import { trayPhotos } from "@/lib/picks/tray";

type Params = { params: Promise<{ id: string }> };
const NOT_FOUND = () => NextResponse.json({ error: "Not found" }, { status: 404 });
const isUuid = (id: string) => UUID.test(id);

/** GET /api/picks/[id]: one link with its photos, to reopen in the tray. */
export async function GET(_request: NextRequest, { params }: Params) {
  const { id } = await params;
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;
    if (!isUuid(id)) return NOT_FOUND();
    const { data: pick, error } = await supabase
      .from("picks")
      .select("id, slug, title, note, image_ids")
      .eq("id", id)
      .eq("user_id", user!.id)
      .maybeSingle();
    if (error) throw error;
    if (!pick) return NOT_FOUND();
    const photos = await trayPhotos(supabase, user!.id, pick.image_ids);
    return NextResponse.json({
      id: pick.id,
      slug: pick.slug,
      title: pick.title,
      note: pick.note,
      photos,
      // On the link but not showing right now: their gallery got a password,
      // or they were deleted. The owner has to know before saving over them.
      hidden: pick.image_ids.length - photos.length,
    });
  } catch (error) {
    await reportSystemError("picks.read", error, { id });
    return NextResponse.json({ error: "Couldn't open that link" }, { status: 500 });
  }
}

/** PATCH /api/picks/[id] {title?, note?, imageIds?, isActive?}: same address, new contents. */
export async function PATCH(request: NextRequest, { params }: Params) {
  const { id } = await params;
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;
    if (!isUuid(id)) return NOT_FOUND();
    const parsed = parsePicksInput(await request.json().catch(() => null));
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    const { title, note, imageIds, isActive } = parsed.value;

    if (imageIds) {
      const photos = await loadPickPhotos(supabase, user!.id, imageIds);
      if (photos.length !== imageIds.length) {
        const usable = new Set(photos.map((p) => p.id));
        return NextResponse.json(
          { error: "Some of these photos can't be shared right now", unavailable: imageIds.filter((i) => !usable.has(i)) },
          { status: 400 }
        );
      }
    }
    const { data, error } = await supabase
      .from("picks")
      .update({
        ...(title !== undefined ? { title } : {}),
        ...(note !== undefined ? { note } : {}),
        ...(imageIds ? { image_ids: imageIds } : {}),
        ...(isActive !== undefined ? { is_active: isActive } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .eq("user_id", user!.id)
      .select("id, slug, is_active")
      .maybeSingle();
    if (error) throw error;
    if (!data) return NOT_FOUND();
    return NextResponse.json({ id: data.id, slug: data.slug, isActive: data.is_active });
  } catch (error) {
    await reportSystemError("picks.update", error, { id });
    return NextResponse.json({ error: "Couldn't save the link" }, { status: 500 });
  }
}
