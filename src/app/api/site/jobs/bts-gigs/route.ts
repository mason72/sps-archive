import { NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";
import { SCOUT_ROAD_SLUG, isScoutGigMeta } from "@/lib/scout-integration/validate";

/**
 * GET /api/site/jobs/bts-gigs
 *
 * The Scout gigs a job can draw its Behind the scenes from, for the job
 * form's "Crew BTS from Scout" picker: every gig section of the signed-in
 * owner's Scout Road gallery, newest first, with how many postcards it holds
 * and how many of those Scout has marked public.
 *
 * Session auth (the /api/site middleware exemption only skips the login
 * redirect). Scoped to the caller's own Scout Road: another account's gigs
 * are never listed.
 */
export async function GET() {
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;

    const { data: road, error: roadErr } = await supabase
      .from("events")
      .select("id")
      .eq("slug", SCOUT_ROAD_SLUG)
      .eq("user_id", user!.id)
      .maybeSingle();
    if (roadErr) throw roadErr;
    if (!road) return NextResponse.json({ gigs: [] });

    const { data: sections, error: secErr } = await supabase
      .from("sections")
      .select("id, name, job_meta, created_at")
      .eq("event_id", road.id)
      .eq("job_meta->>kind", "scout-gig") // filter first, so the cap counts gigs only
      .order("created_at", { ascending: false })
      .limit(500);
    if (secErr) throw secErr;
    const gigSections = (sections ?? []).filter((s) => isScoutGigMeta(s.job_meta));

    // Every postcard link in this gallery: one row per postcard, paged on its
    // primary key so the 1,000-row cap can never shorten a count.
    const links: { gig_id: string; isPublic: boolean }[] = [];
    const PAGE = 1000;
    for (let page = 0; ; page++) {
      const { data, error } = await supabase
        .from("scout_postcard_links")
        .select("postcard_id, gig_id, site_public_at")
        .eq("event_id", road.id)
        .order("postcard_id", { ascending: true })
        .range(page * PAGE, page * PAGE + PAGE - 1);
      if (error) throw error;
      const got = data ?? [];
      links.push(...got.map((l) => ({ gig_id: l.gig_id as string, isPublic: l.site_public_at != null })));
      if (got.length < PAGE) break;
    }

    const total = new Map<string, number>();
    const pub = new Map<string, number>();
    for (const l of links) {
      total.set(l.gig_id, (total.get(l.gig_id) ?? 0) + 1);
      if (l.isPublic) pub.set(l.gig_id, (pub.get(l.gig_id) ?? 0) + 1);
    }

    const gigs = gigSections.map((s) => {
      const gigId = (s.job_meta as { scout_gig_id: string }).scout_gig_id;
      return { gigId, name: s.name as string, postcards: total.get(gigId) ?? 0, public: pub.get(gigId) ?? 0 };
    });
    return NextResponse.json({ gigs }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("Job BTS gigs error:", error);
    return NextResponse.json({ error: "Failed to load Scout gigs" }, { status: 500 });
  }
}
