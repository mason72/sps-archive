import { describe, it, expect } from "vitest";
import { btsByJob, btsGigsError, isGigId, parseBtsGigs, MAX_JOB_BTS_FRAMES, MAX_JOB_BTS_GIGS } from "./job-bts";
import { keepOmittedCaseStudyFields, parseJobMeta, serializeJob, validateJobMeta, EMPTY_JOB_META } from "./jobs";

describe("gig ids", () => {
  it("accepts Scout's ids and nothing else", () => {
    expect(isGigId("gig_7a1168a8")).toBe(true);
    for (const bad of ["7a1168a8", "gig_", "gig_7A1168A8", "gig_7a11 68a8", "gig_7a1168a8;drop", 7, null, undefined]) {
      expect(isGigId(bad)).toBe(false);
    }
  });

  it("parses leniently: drops junk, removes repeats, caps the list", () => {
    expect(parseBtsGigs(["gig_aaaa", "nope", "gig_aaaa", 3, "gig_bbbb"])).toEqual(["gig_aaaa", "gig_bbbb"]);
    expect(parseBtsGigs("gig_aaaa")).toEqual([]);
    const many = Array.from({ length: MAX_JOB_BTS_GIGS + 5 }, (_, i) => `gig_${String(i).padStart(4, "0")}`);
    expect(parseBtsGigs(many)).toHaveLength(MAX_JOB_BTS_GIGS);
  });

  it("validates strictly", () => {
    expect(btsGigsError(["gig_aaaa", "gig_bbbb"])).toBeNull();
    expect(btsGigsError("gig_aaaa")).toMatch(/array/);
    expect(btsGigsError(["gig_aaaa", "x"])).toMatch(/Invalid/);
    expect(btsGigsError(["gig_aaaa", "gig_aaaa"])).toMatch(/twice/);
    expect(btsGigsError(Array.from({ length: MAX_JOB_BTS_GIGS + 1 }, (_, i) => `gig_${String(i).padStart(4, "0")}`))).toMatch(/At most/);
  });
});

describe("btsByJob", () => {
  const cards = ["a", "b", "c", "d"].map((id) => ({ imageId: id, item: id.toUpperCase() }));
  const gigs = new Map([["a", "gig_one1"], ["b", "gig_two2"], ["c", "gig_one1"]]); // d has no gig on record

  it("gives each job only its own gigs' postcards, in the order passed", () => {
    const out = btsByJob(
      [{ id: "j1", gigs: ["gig_one1"] }, { id: "j2", gigs: ["gig_two2", "gig_one1"] }],
      cards,
      gigs
    );
    expect(out.get("j1")).toEqual(["A", "C"]);
    expect(out.get("j2")).toEqual(["A", "B", "C"]);
  });

  it("a job that links no gig gets nothing, even with public postcards about", () => {
    const out = btsByJob([{ id: "j1", gigs: [] }], cards, gigs);
    expect(out.has("j1")).toBe(false);
  });

  it("a postcard with no gig on record reaches no job", () => {
    const out = btsByJob([{ id: "j1", gigs: ["gig_one1", "gig_two2"] }], cards, gigs);
    expect(out.get("j1")).not.toContain("D");
  });

  it("a job whose gig has no public postcard is absent, not an empty list", () => {
    expect(btsByJob([{ id: "j1", gigs: ["gig_none"] }], cards, gigs).has("j1")).toBe(false);
  });

  it("caps a job's frames", () => {
    const many = Array.from({ length: MAX_JOB_BTS_FRAMES + 9 }, (_, i) => ({ imageId: `i${i}`, item: i }));
    const g = new Map(many.map((m) => [m.imageId, "gig_one1"]));
    expect(btsByJob([{ id: "j", gigs: ["gig_one1"] }], many, g).get("j")).toHaveLength(MAX_JOB_BTS_FRAMES);
  });
});

describe("btsGigs in job_meta", () => {
  it("round-trips through validate and parse", () => {
    const v = validateJobMeta({ client: "Acme", btsGigs: ["gig_7a1168a8"] });
    expect("meta" in v && v.meta.btsGigs).toEqual(["gig_7a1168a8"]);
    expect(parseJobMeta({ btsGigs: ["gig_7a1168a8", "junk"] }).btsGigs).toEqual(["gig_7a1168a8"]);
    expect(parseJobMeta({}).btsGigs).toEqual([]);
  });

  it("refuses a bad list", () => {
    const v = validateJobMeta({ btsGigs: ["not-a-gig"] });
    expect("error" in v).toBe(true);
  });

  it("a save that omits btsGigs keeps the stored link; sending [] clears it", () => {
    const stored = { ...EMPTY_JOB_META, btsGigs: ["gig_7a1168a8"] };
    expect((keepOmittedCaseStudyFields({ client: "Acme" }, stored) as { btsGigs: string[] }).btsGigs).toEqual(["gig_7a1168a8"]);
    expect((keepOmittedCaseStudyFields({ client: "Acme", btsGigs: [] }, stored) as { btsGigs: string[] }).btsGigs).toEqual([]);
  });

  it("gig ids never leave the server", () => {
    const out = serializeJob("acme", { ...EMPTY_JOB_META, client: "Acme", btsGigs: ["gig_7a1168a8"] });
    expect(JSON.stringify(out)).not.toContain("gig_7a1168a8");
    expect("btsGigs" in out).toBe(false);
  });
});
