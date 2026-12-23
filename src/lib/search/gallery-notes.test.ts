import { describe, expect, it } from "vitest";
import { noteWordPatterns, withNoteMatches } from "./gallery-notes";

/** Postgres `words ~ all (patterns)`. */
const finds = (query: string, words: string) =>
  noteWordPatterns(query)?.every((p) => new RegExp(p, "u").test(words)) ?? false;

const SNOW = " rso day 22 the grove at google photo booth overhead snow floor set with pine branches faux snow snowballs ";

describe("noteWordPatterns", () => {
  it.each(["overhead snow", "overhead booth snow", "Snow, overhead!", "photos of people in overhead snow booth"])(
    "finds the overhead snow booth for %s",
    (q) => expect(finds(q, SNOW)).toBe(true)
  );
  it("needs every word", () => expect(finds("overhead pool", SNOW)).toBe(false));
  it("matches from the start of a word only", () => {
    expect(finds("chairlift", " gray chair ")).toBe(false);
    expect(finds("ink", " pink seamless ")).toBe(false);
    expect(finds("chair", " a chairlift set ")).toBe(true);
  });
  it.each([
    ["headshots", " office headshot day "], ["branches", " pine branch "], ["branch", " pine branches "],
    ["boxes", " box "], ["glasses", " wine glass "], ["parties", " holiday party "], ["party", " two parties "],
    ["horses", " white horse "], ["gels", " colored gels "],
    ["selfies", " selfie wall "], ["cookies", " cookie jar "], ["ties", " bow tie "], ["cars", " vintage car "],
  ])("matches plural and singular: %s", (q, words) => expect(finds(q, words)).toBe(true));
  it("does not shorten glass or gas", () => {
    expect(noteWordPatterns("glass gas")).toEqual([" (glass|glasses)", " (gas )"]);
  });
  it("wants a number or a short word whole", () => {
    expect(finds("20", " sko 2024 ")).toBe(false);
    expect(finds("2024", " sko 2024 ")).toBe(true);
    expect(finds("ap", " apple park ")).toBe(false);
    expect(finds("car", " caroline s big day ")).toBe(false);
    expect(finds("car", " two vintage cars ")).toBe(true);
    expect(finds("cars", " caroline s big day ")).toBe(false);
    expect(finds("hats", " hatch ")).toBe(false);
  });
  it("matches whole words only when asked, plurals included", () => {
    const whole = (q: string, words: string) =>
      noteWordPatterns(q, { wholeWords: true })!.every((p) => new RegExp(p, "u").test(words));
    expect(whole("chris", " christmas party ")).toBe(false);
    expect(finds("chris", " christmas party ")).toBe(true);
    expect(whole("chris", " chris and ana ")).toBe(true);
    expect(whole("overhead booths", " photo booth overhead ")).toBe(true);
    expect(whole("party", " two parties ")).toBe(true);
    expect(whole("branch", " pine branches ")).toBe(true);
    expect(whole("2024", " sko 2024 ")).toBe(true);
  });
  it("folds accents", () => expect(finds("Aprés", " apres ski party ")).toBe(true));
  it("lets no regex syntax through", () => {
    expect(noteWordPatterns("100% (.*) [a|b\\\\ $^")).toEqual([" 100 ", " (b |bs )"]);
  });
  it("has nothing to look for in filler or a long description", () => {
    expect(noteWordPatterns("photos of people")).toBeNull();
    expect(noteWordPatterns("%%%")).toBeNull();
    expect(noteWordPatterns("a tall man wearing red velvet jacket holding champagne beside huge silver balloon")).toBeNull();
  });
});

describe("withNoteMatches", () => {
  it("puts the notes' photos first and shows a photo uploaded twice once", () => {
    const r = (id: string, file: string, event_id = "e1") => ({ id, event_id, original_filename: file });
    const out = withNoteMatches([r("1", "a.jpg")], [r("2", "a.jpg"), r("3", "a.jpg", "e2"), r("4", "b.jpg")]);
    expect(out.map((x) => x.id)).toEqual(["1", "3", "4"]);
  });
});
