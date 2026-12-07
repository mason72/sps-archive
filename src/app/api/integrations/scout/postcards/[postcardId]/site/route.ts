import { NextResponse } from "next/server";
import { requireScoutKey } from "@/lib/scout-integration/auth";
import { isUuid } from "@/lib/scout-integration/validate";
import { isGigId } from "@/lib/site/job-bts";
import { scoutDb, setPostcardSitePublic } from "@/lib/scout-integration/store";
import { scoutErrorResponse } from "@/lib/scout-integration/respond";

/**
 * PUT { public: boolean, gig_id?: string }
 *   an admin marked this postcard Public in Scout (true) or took that back
 *   (false). `gig_id` is the postcard's gig as Scout has it now; it replaces
 *   the stored one, so a postcard moved between gigs shows on the right job.
 *
 * Public stamps the postcard and puts the photo in the website gallery's
 * `bts/jobs` scene; a TDP Work job page shows it only with both
 * (src/lib/site/job-bts.ts). Hide clears the stamp before anything else.
 * Idempotent both ways. → { public, changed }
 *
 * 423 on a hide means: off the job page already, but the section is locked so
 * the public copy is still there. Keep asking.
 *
 * A postcard Pixeltrunk never had answers 404 for `true` (nothing to show)
 * and `{ public: false, changed: false }` for `false` (already not public).
 */
export const runtime = "nodejs";
export const maxDuration = 60;

type Ctx = { params: Promise<{ postcardId: string }> };

export async function PUT(request: Request, ctx: Ctx) {
  const refused = requireScoutKey(request);
  if (refused) return refused;
  const { postcardId } = await ctx.params;
  if (!isUuid(postcardId)) return NextResponse.json({ error: "postcard id must be a uuid." }, { status: 400 });

  let isPublic: unknown;
  let gigId: unknown;
  try {
    const body = (await request.json()) as { public?: unknown; gig_id?: unknown };
    isPublic = body?.public;
    gigId = body?.gig_id;
  } catch {
    return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  }
  if (typeof isPublic !== "boolean") {
    return NextResponse.json({ error: "public must be true or false." }, { status: 400 });
  }
  if (gigId != null && !isGigId(gigId)) {
    return NextResponse.json({ error: "gig_id must be a Scout gig id." }, { status: 400 });
  }
  try {
    return NextResponse.json(
      await setPostcardSitePublic(scoutDb(), postcardId.toLowerCase(), isPublic, (gigId as string | null) ?? null)
    );
  } catch (err) {
    if (!isPublic && err && typeof err === "object" && "status" in err && (err as { status: number }).status === 404) {
      return NextResponse.json({ public: false, changed: false });
    }
    return scoutErrorResponse(err, "scout.postcards.site.put", { postcardId, isPublic });
  }
}
