import { NextRequest, NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";
import { reportSystemError } from "@/lib/monitoring/report";
import { parsePicksInput } from "@/lib/picks/resolve";
import { trayPhotos } from "@/lib/picks/tray";

/**
 * POST /api/picks/tray {imageIds}: a tray kept from earlier in this tab. Its
 * thumbnails have expired by then, and the account may have changed since:
 * only photos this account can share come back.
 */
export async function POST(request: NextRequest) {
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;
    const parsed = parsePicksInput(await request.json().catch(() => null));
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    return NextResponse.json({ photos: await trayPhotos(supabase, user!.id, parsed.value.imageIds ?? []) });
  } catch (error) {
    await reportSystemError("picks.tray", error, {});
    return NextResponse.json({ error: "Couldn't load your tray" }, { status: 500 });
  }
}
