import { describe, expect, it } from "vitest";
import {
  eventNameMatches,
  eventNameSearchFilters,
  eventWordPattern,
  NAME_SEARCH_MAX_WORDS,
  significantQueryTokens,
} from "./name-search";

/**
 * The database filters must mean exactly what `eventNameMatches` means. The
 * live proof is scripts/triage/archive-search-parity.ts (every real gallery
 * name, Postgres's own regex engine). This is the offline version: the same
 * patterns run through JavaScript's regex engine, with the two POSIX classes
 * translated, over names chosen for their edges.
 */
function jsRegex(pattern: string): RegExp {
  return new RegExp(pattern.replace(/\[:alnum:\]/g, "\\p{L}\\p{N}"), "iu");
}
function viaPatterns(query: string, name: string): boolean {
  const tokens = significantQueryTokens(query);
  if (tokens.length === 0) return false;
  return tokens.every((t) => {
    const p = eventWordPattern(t);
    return p !== null && jsRegex(p).test(name);
  });
}

const NAMES = [
  "AP Annual Conference 2026",
  "College Board // AP Annual Conference",
  "Japan Happy Hour",
  "PostmanSKO_2026",
  "U.S. Freeski & Snowboard Aprés Party",
  "2025 PREPÁRATE CONFERENCE",
  "Eric's Headshots",
  "Headshot Day // Aug 2024",
  "Q4 Kickoff",
  "WebexOne 2025",
  "AI Summit",
  "Maintenance Party",
  "Summit 2025",
  "100 Club",
  "Ștefan & Ioana",
  "Søren Kickoff",
  "Bogotá Retreat",
];
const QUERIES = [
  "AP Conference", "ap", "AP Japan", "conf", "conference ap", "2026", "2025", "202", "aprés", "apres",
  "preparate", "eric", "erics", "eric's", "headshots", "headshot", "head", "aug", "august", "q4", "q",
  "webex", "webexone", "ai", "ain", "main", "party", "sko", "postman", "snow", "u.s.",
  "2025q4", "100k", "stefan", "ștefan", "soren", "søren", "bogota", "bog", "summ", "summits",
];

describe("the archive's word search", () => {
  it("the database patterns agree with eventNameMatches on every name and query", () => {
    for (const q of QUERIES) {
      for (const name of NAMES) {
        const expected = eventNameMatches(significantQueryTokens(q), name);
        expect([q, name, viaPatterns(q, name)]).toEqual([q, name, expected]);
      }
    }
  });

  it('finds "AP Annual Conference" from "AP Conference", and "AP" never inside another word', () => {
    expect(viaPatterns("AP Conference", "AP Annual Conference 2026")).toBe(true);
    expect(viaPatterns("AP Conference", "College Board // AP Annual Conference")).toBe(true);
    expect(viaPatterns("AP", "Japan Happy Hour")).toBe(false);
    expect(viaPatterns("2026", "PostmanSKO_2026")).toBe(true);
    expect(viaPatterns("apres", "U.S. Freeski & Snowboard Aprés Party")).toBe(true);
  });

  it("one filter per significant word; a year also matches the date; filler alone is null", () => {
    const f = eventNameSearchFilters("AP Conference 2025")!;
    expect(f).toHaveLength(3);
    expect(f[0]).toContain('name.imatch."');
    expect(f[0]).toContain('event_type.imatch."');
    expect(f[2]).toContain("and(event_date.gte.2025-01-01,event_date.lt.2026-01-01)");
    expect(eventNameSearchFilters("2025", { yearMatchesDate: false })![0]).not.toContain("event_date");
    expect(eventNameSearchFilters("the photos")).toBeNull();
    expect(eventNameSearchFilters("Conference", { columns: ["name"] })![0]).not.toContain("event_type");
  });

  it("a pattern carries no characters PostgREST or the quotes could misread", () => {
    for (const q of QUERIES) {
      for (const f of eventNameSearchFilters(q) ?? []) {
        for (const value of f.match(/"[^"]*"/g) ?? []) expect(value.slice(1, -1)).not.toMatch(/["\\,]/);
      }
    }
  });

  it("a long pasted query stays a request the gateway accepts", () => {
    const long = "College Board AP Annual Conference 2026 Headshots internationalization Retrospective Celebration Extravaganza";
    const filters = eventNameSearchFilters(long)!;
    expect(filters).toHaveLength(NAME_SEARCH_MAX_WORDS);
    const encoded = filters.map((f) => new URLSearchParams({ or: `(${f})` }).toString()).join("&");
    // A GET of ~16 KB of in() list failed as a bare "fetch failed" (lesson in
    // platform-gotchas). This worst case runs live in archive-search-parity.ts.
    expect(encoded.length).toBeLessThan(10_000);
  });

  it("past the word cap a year is kept, and a huge word matches by its start", () => {
    const f = eventNameSearchFilters("College Board AP Annual Conference Headshots Day One Session 2026")!;
    expect(f).toHaveLength(NAME_SEARCH_MAX_WORDS);
    expect(f.some((g) => g.includes("event_date.gte.2026-01-01"))).toBe(true);
    const huge = "x".repeat(200);
    const p = eventWordPattern(huge)!;
    expect(p.length).toBeLessThan(80);
    expect(jsRegex(p).test(`Gallery ${huge}`)).toBe(true);
  });
});

