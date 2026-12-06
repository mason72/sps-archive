import { NextResponse } from "next/server";
import { requireScoutKey } from "@/lib/scout-integration/auth";
import { isUuid } from "@/lib/scout-integration/validate";
import { confirmCrewFace, scoutDb } from "@/lib/scout-integration/store";
import { scoutErrorResponse } from "@/lib/scout-integration/respond";

/**
 * POST { face_id, email }  someone in Scout confirmed a crew suggestion ("Is this X?" → yes).
 * Adds that face to the crew member's references (crew_faces, source confirmed-suggestion), so
 * future photos of them match on their own. Scout decides who may confirm; the key gates the call.
 */
export const runtime = "nodejs";
export const maxDuration = 30;

type Ctx = { params: Promise<{ postcardId: string }> };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(request: Request, ctx: Ctx) {
  const refused = requireScoutKey(request);
  if (refused) return refused;
  const { postcardId } = await ctx.params;
  if (!isUuid(postcardId)) return NextResponse.json({ error: "postcard id must be a uuid." }, { status: 400 });

  let body: { face_id?: unknown; email?: unknown } | null;
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  }
  const faceId = body?.face_id;
  const email = body?.email;
  if (typeof faceId !== "string" || !isUuid(faceId)) {
    return NextResponse.json({ error: "face_id must be a uuid." }, { status: 400 });
  }
  if (typeof email !== "string" || email.length > 320 || !EMAIL.test(email.trim())) {
    return NextResponse.json({ error: "email must be an email address." }, { status: 400 });
  }
  try {
    return NextResponse.json(
      await confirmCrewFace(scoutDb(), postcardId.toLowerCase(), faceId.toLowerCase(), email)
    );
  } catch (err) {
    return scoutErrorResponse(err, "scout.postcards.crew_confirm", { postcardId, faceId });
  }
}
