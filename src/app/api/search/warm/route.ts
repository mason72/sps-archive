import { NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";
import { embedTexts } from "@/lib/ai-index/embed-text";
import { reportSystemError } from "@/lib/monitoring/report";

/**
 * POST /api/search/warm: the search page opened, so get both halves ready
 * while the owner is still typing.
 *
 *  - the text model stops after 5 idle minutes and takes ~15 s to come back
 *    (17 of 52 archive searches in 60 days waited more than 5 s for it);
 *  - the search index falls out of the database's memory (migration 113; the
 *    function itself allows one read per 10 minutes).
 *
 * AWAITED: a serverless function is frozen once it answers. The browser does
 * not wait for this, and a failure here only means a slower first search.
 */
export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST() {
  const { user, supabase, error: authError } = await getAuthUser();
  if (authError) return authError;
  const [model, index] = await Promise.allSettled([
    process.env.MODAL_AI_EMBED_TEXT_URL
      ? embedTexts(["a photo"], { userId: user!.id, purpose: "search_warm" })
      : Promise.resolve(null),
    supabase.rpc("warm_archive_search").then(({ error }) => {
      if (error) throw error;
    }),
  ]);
  for (const r of [model, index]) {
    if (r.status === "rejected") await reportSystemError("search.warm", r.reason, {});
  }
  return NextResponse.json({ model: model.status === "fulfilled", index: index.status === "fulfilled" });
}
