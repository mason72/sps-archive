import { describe, expect, it } from "vitest";
import { isShortSet } from "./auto-fill";

describe("isShortSet (the highlights-auto-fill.short alert)", () => {
  it("a 3-person sitting that gives one pick each is NOT short, however high the ask (LOPEZ LAW GROUP)", () => {
    expect(isShortSet(3, 15, 3)).toBe(false);
  });

  it("control: the same 3 picks from a gallery that could give 40 people IS short", () => {
    expect(isShortSet(3, 15, 40)).toBe(true);
  });

  it("a set short of the people available still alerts (rules removed people)", () => {
    expect(isShortSet(1, 15, 3)).toBe(true);
  });

  it("not counted (a big gallery): judged by the count alone, as before", () => {
    expect(isShortSet(3, 15, null)).toBe(true);
    expect(isShortSet(8, 15, null)).toBe(false);
    expect(isShortSet(14, 15, null)).toBe(false);
  });

  it("an empty set always alerts, even when no people were found", () => {
    expect(isShortSet(0, 15, 0)).toBe(true);
    expect(isShortSet(0, 15, null)).toBe(true);
  });

  it("a full set is never short", () => {
    expect(isShortSet(15, 15, 40)).toBe(false);
    expect(isShortSet(15, 15, null)).toBe(false);
  });
});
