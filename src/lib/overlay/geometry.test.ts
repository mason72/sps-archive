import { describe, expect, it } from "vitest";
import { placeOverlay, placementAsPercent, shapeOf } from "./geometry";

// The Davis Wright Tremaine holiday frame: 1536×1024, transparent above a
// script band along the bottom quarter.
const DWT = { width: 1536, height: 1024 };
const base = { sizePct: 15, marginPct: 3, png: DWT } as const;

describe("shapeOf", () => {
  it("calls within 5% of 1:1 square", () => {
    expect(shapeOf(1000, 1040)).toBe("square");
    expect(shapeOf(1500, 1000)).toBe("landscape");
    expect(shapeOf(1000, 1500)).toBe("portrait");
  });
});

describe("band", () => {
  it("covers a 3:2 landscape exactly", () => {
    const p = placeOverlay({ ...base, mode: "band", anchor: "b", photoWidth: 6000, photoHeight: 4000 });
    expect(p).toEqual({ source: "main", left: 0, top: 0, width: 6000, height: 4000 });
  });

  it("keeps its shape on a vertical photo, pinned to the bottom", () => {
    const p = placeOverlay({ ...base, mode: "band", anchor: "b", photoWidth: 4000, photoHeight: 6000 });
    expect(p.width).toBe(4000);
    expect(p.height / p.width).toBeCloseTo(1024 / 1536);
    expect(p.top + p.height).toBeCloseTo(6000); // bottom edge on the photo's bottom edge
    expect(p.left).toBe(0);
  });

  it("overflows past the top on a wide photo, so only the transparent top is cut", () => {
    const p = placeOverlay({ ...base, mode: "band", anchor: "bl", photoWidth: 1600, photoHeight: 900 });
    expect(p.top).toBeLessThan(0);
    expect(p.top + p.height).toBeCloseTo(900);
  });

  it("pins to the top for a top anchor, and treats a middle anchor as bottom", () => {
    expect(placeOverlay({ ...base, mode: "band", anchor: "tr", photoWidth: 4000, photoHeight: 6000 }).top).toBe(0);
    const mid = placeOverlay({ ...base, mode: "band", anchor: "c", photoWidth: 4000, photoHeight: 6000 });
    expect(mid.top + mid.height).toBeCloseTo(6000);
  });
});

describe("frame", () => {
  it("covers the photo and crops the overflow evenly on another shape", () => {
    const p = placeOverlay({ ...base, mode: "frame", anchor: "c", photoWidth: 4000, photoHeight: 6000 });
    expect(p.height).toBeCloseTo(6000);
    expect(p.width).toBeGreaterThan(4000);
    expect(p.left).toBeCloseTo(-(p.width - 4000) / 2);
    expect(p.top).toBeCloseTo(0);
  });

  it("uses the second PNG for a vertical photo, and only for one", () => {
    const portraitPng = { width: 1024, height: 1536 };
    const v = placeOverlay({ ...base, mode: "frame", anchor: "c", photoWidth: 4000, photoHeight: 6000, portraitPng });
    expect(v).toEqual({ source: "portrait", left: 0, top: 0, width: 4000, height: 6000 });
    const h = placeOverlay({ ...base, mode: "frame", anchor: "c", photoWidth: 6000, photoHeight: 4000, portraitPng });
    expect(h.source).toBe("main");
    const sq = placeOverlay({ ...base, mode: "frame", anchor: "c", photoWidth: 4000, photoHeight: 4000, portraitPng });
    expect(sq.source).toBe("main");
  });
});

describe("logo", () => {
  const logo = { width: 400, height: 200 };

  it("sizes from the shorter side, so both orientations get the same logo", () => {
    const h = placeOverlay({ ...base, png: logo, mode: "logo", anchor: "br", photoWidth: 6000, photoHeight: 4000 });
    const v = placeOverlay({ ...base, png: logo, mode: "logo", anchor: "br", photoWidth: 4000, photoHeight: 6000 });
    expect(h.width).toBeCloseTo(600);
    expect(v.width).toBeCloseTo(600);
    expect(h.height).toBeCloseTo(300);
  });

  it("keeps the margin from both nearest edges in a corner", () => {
    const p = placeOverlay({ ...base, png: logo, mode: "logo", anchor: "br", photoWidth: 6000, photoHeight: 4000 });
    expect(6000 - (p.left + p.width)).toBeCloseTo(120);
    expect(4000 - (p.top + p.height)).toBeCloseTo(120);
    const tl = placeOverlay({ ...base, png: logo, mode: "logo", anchor: "tl", photoWidth: 6000, photoHeight: 4000 });
    expect(tl.left).toBeCloseTo(120);
    expect(tl.top).toBeCloseTo(120);
  });

  it("centers on the center anchors", () => {
    const p = placeOverlay({ ...base, png: logo, mode: "logo", anchor: "c", photoWidth: 6000, photoHeight: 4000 });
    expect(p.left + p.width / 2).toBeCloseTo(3000);
    expect(p.top + p.height / 2).toBeCloseTo(2000);
  });

  it("clamps an out-of-range size and margin", () => {
    const p = placeOverlay({ ...base, png: logo, mode: "logo", anchor: "tl", sizePct: 500, marginPct: -4, photoWidth: 1000, photoHeight: 1000 });
    expect(p.width).toBeCloseTo(800);
    expect(p.left).toBe(0);
  });
});

describe("placementAsPercent", () => {
  it("matches the pixel rect", () => {
    const p = placeOverlay({ ...base, mode: "band", anchor: "b", photoWidth: 4000, photoHeight: 6000 });
    const pct = placementAsPercent(p, 4000, 6000);
    expect(pct.width).toBe(100);
    expect(pct.top + pct.height).toBeCloseTo(100);
  });
});
