/**
 * Crew behind-the-scenes on a TDP Work job page (twodudesphoto.com/work/<slug>).
 *
 * Three facts decide what a job page shows, and each has one home:
 *   - WHICH GIGS a job draws from: `job_meta.btsGigs` (Scout gig ids), picked
 *     in the job form ("Crew BTS from Scout").
 *   - WHICH POSTCARDS are public: membership of the website gallery's
 *     `bts/jobs` scene section. An admin marks a postcard Public in Scout;
 *     Scout calls PUT /api/integrations/scout/postcards/:id/site, which adds
 *     or removes that membership. Membership IS publication
 *     (syncSitePublication), so locks, unpublish, postcard deletion and the
 *     site revalidate ping all apply with no extra wiring.
 *   - WHICH GIG a postcard belongs to: `scout_postcard_links.gig_id`.
 * GET /api/site/jobs joins the three. Nothing here is typed by hand, and a
 * postcard nobody marked Public can never reach a job page.
 *
 * Pure (no I/O) so every rule has a test beside it.
 */

/** The website-gallery scene whose members are the public job-page postcards. */
export const JOB_BTS_SCENE = "bts/jobs";

/** A Scout gig id as Scout mints it ("gig_7a1168a8"). */
const GIG_ID_RE = /^gig_[a-z0-9]{4,40}$/;
export const MAX_JOB_BTS_GIGS = 10;
/** A job page shows at most this many BTS frames, in the section's drag order. */
export const MAX_JOB_BTS_FRAMES = 24;

export function isGigId(v: unknown): v is string {
  return typeof v === "string" && GIG_ID_RE.test(v);
}

/** Lenient reader for stored documents: bad entries are dropped. */
export function parseBtsGigs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter(isGigId))].slice(0, MAX_JOB_BTS_GIGS);
}

/** Strict check for an editor submission. */
export function btsGigsError(raw: unknown): string | null {
  if (!Array.isArray(raw)) return "btsGigs must be an array";
  if (raw.length > MAX_JOB_BTS_GIGS) return `At most ${MAX_JOB_BTS_GIGS} Scout gigs`;
  const seen = new Set<string>();
  for (const g of raw) {
    if (!isGigId(g)) return "Invalid Scout gig id";
    if (seen.has(g)) return "A Scout gig is listed twice";
    seen.add(g);
  }
  return null;
}

/**
 * Hand each job the public postcards of the gigs it links, in the order given
 * (the caller passes them in the section's drag order). A postcard with no
 * gig on record belongs to no job. A job that links no gig gets nothing, and
 * is absent from the result.
 */
export function btsByJob<T>(
  jobs: { id: string; gigs: string[] }[],
  postcards: { imageId: string; item: T }[],
  gigByImage: Map<string, string>
): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const job of jobs) {
    if (job.gigs.length === 0) continue;
    const gigs = new Set(job.gigs);
    const mine: T[] = [];
    for (const p of postcards) {
      const gig = gigByImage.get(p.imageId);
      if (gig && gigs.has(gig)) mine.push(p.item);
      if (mine.length >= MAX_JOB_BTS_FRAMES) break;
    }
    if (mine.length > 0) out.set(job.id, mine);
  }
  return out;
}
