import { describe, expect, it } from "vitest";
import { overlayLayers, placeOverlay, placementAsPercent, shapeOf } from "./geometry";
import { findOverlayPieces, type OverlayPiece } from "./pieces";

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

describe("overlayLayers: split", () => {
  // The second DWT design, as the detector cuts it: a branch in the top-right
  // corner, and the bottom (left branch, logo, title, swoosh) as one piece.
  const pieces: OverlayPiece[] = [
    { x: 1112, y: 0, width: 424, height: 320, col: "right", row: "top" },
    { x: 0, y: 596, width: 1520, height: 428, col: "center", row: "bottom" },
  ];
  const split = { ...base, mode: "split" as const, anchor: "b" as const, pieces };
  const scaleOf = (l: { width: number; crop: { width: number } | null }) => l.width / l.crop!.width;

  it("reproduces the design exactly on a photo its own shape", () => {
    const ls = overlayLayers({ ...split, photoWidth: 6000, photoHeight: 4000 });
    const s = 6000 / 1536;
    ls.forEach((l, i) => {
      expect(l.left).toBeCloseTo(pieces[i].x * s);
      expect(l.top).toBeCloseTo(pieces[i].y * s);
      expect(l.width).toBeCloseTo(pieces[i].width * s);
    });
  });

  it("draws every piece at ONE scale, so the corner branches match, on every shape", () => {
    for (const [w, h] of [[6000, 4000], [4000, 6000], [6000, 3375], [4000, 4000], [1200, 6000]]) {
      const ls = overlayLayers({ ...split, photoWidth: w, photoHeight: h });
      expect(ls).toHaveLength(2);
      expect(scaleOf(ls[0])).toBeCloseTo(scaleOf(ls[1]), 9);
      // The width ratio: none of these shapes is wide enough for the pieces to meet.
      expect(scaleOf(ls[0])).toBeCloseTo(w / 1536, 9);
    }
  });

  it("on a vertical photo: keeps every horizontal place, pins the top piece up and the bottom down", () => {
    const ls = overlayLayers({ ...split, photoWidth: 4000, photoHeight: 6000 });
    const s = 4000 / 1536;
    const [tr, bottom] = ls;
    expect(tr.top).toBe(0);
    expect(tr.left + tr.width).toBeCloseTo(4000);
    expect(bottom.top + bottom.height).toBeCloseTo(6000);
    expect(bottom.left).toBeCloseTo(0); // same horizontal place as the design
    expect(bottom.height).toBeCloseTo(428 * s);
  });

  it("on a wide photo: spans edge to edge, never ending in the middle (Mason, 2026-12-16)", () => {
    const ls = overlayLayers({ ...split, photoWidth: 6000, photoHeight: 3375 });
    const [tr, bottom] = ls;
    const s = 6000 / 1536;
    expect(tr.top).toBe(0);
    expect(tr.left + tr.width).toBeCloseTo(6000);
    expect(bottom.top + bottom.height).toBeCloseTo(3375);
    // The bottom piece starts at the photo's left edge, as it does in the design,
    // and ends where the design's own ink ends (1520 of 1536).
    expect(bottom.left).toBeCloseTo(0);
    expect(bottom.left + bottom.width).toBeCloseTo(1520 * s);
  });

  it("on a panorama: backs off just enough that top and bottom never collide or leave the photo", () => {
    const [w, h] = [9000, 3000];
    const ls = overlayLayers({ ...split, photoWidth: w, photoHeight: h });
    const [tr, bottom] = ls;
    // Full width would need 5.86x and stack 320 + 428 design px into 4,383 px.
    // The largest scale that fits both AND keeps a 3% gap (90 px) between them
    // is (3000 - 90) / 748: they never end up touching.
    expect(scaleOf(tr)).toBeCloseTo(2910 / 748, 4);
    expect(scaleOf(tr)).toBeGreaterThanOrEqual(Math.min(w / 1536, h / 1024));
    expect(bottom.top - (tr.top + tr.height)).toBeGreaterThanOrEqual(90 - 0.01);
    expect(bottom.top + bottom.height).toBeCloseTo(h);
    expect(scaleOf(bottom)).toBeCloseTo(scaleOf(tr), 9);
  });

  it("on any design and any photo: pieces stay apart, inside the photo, never below the fit scale", () => {
    // Random designs cut by the real detector, then random photo shapes from
    // tall to panoramic. Deterministic generator, so a failure reproduces.
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let d = 0; d < 60; d++) {
      const [gw, gh] = [120, 80];
      const rects: [number, number, number, number][] = [];
      for (let k = 0; k < 1 + Math.floor(rnd() * 4); k++) {
        const x = Math.floor(rnd() * 100);
        const y = Math.floor(rnd() * 70);
        rects.push([x, y, Math.min(gw, x + 2 + Math.floor(rnd() * 40)), Math.min(gh, y + 2 + Math.floor(rnd() * 25))]);
      }
      const alpha = new Uint8Array(gw * gh);
      for (const [x0, y0, x1, y1] of rects) for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) alpha[y * gw + x] = 255;
      const dp = findOverlayPieces(alpha, gw, gh, gw * 4, gh * 4);
      const png = { width: gw * 4, height: gh * 4 };
      for (const ratio of [0.4, 0.75, 1, 1.5, 1.78, 2.2, 3, 4.5]) {
        const [pw, ph] = [3000, Math.round(3000 / ratio)];
        const ls = overlayLayers({ ...split, png, pieces: dp, photoWidth: pw, photoHeight: ph });
        expect(ls).toHaveLength(dp.length);
        const fit = Math.min(pw / png.width, ph / png.height);
        for (const l of ls) {
          expect(scaleOf(l)).toBeCloseTo(scaleOf(ls[0]), 9);
          expect(scaleOf(l)).toBeGreaterThanOrEqual(fit - 1e-9);
          expect(l.left).toBeGreaterThanOrEqual(-0.01); // sub-pixel float allowance
          expect(l.left + l.width).toBeLessThanOrEqual(pw + 0.01);
          expect(l.top).toBeGreaterThanOrEqual(-0.01);
          expect(l.top + l.height).toBeLessThanOrEqual(ph + 0.01);
        }
        for (let i = 0; i < ls.length; i++) {
          for (let j = i + 1; j < ls.length; j++) {
            const [a, b] = [ls[i], ls[j]];
            const ox = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
            const oy = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
            expect(ox > 0.01 && oy > 0.01).toBe(false);
          }
        }
      }
    }
  });

  it("draws nothing until the pieces are known, never the whole design out of place", () => {
    expect(overlayLayers({ ...split, pieces: null, photoWidth: 4000, photoHeight: 6000 })).toEqual([]);
  });

  it("cuts a vertical photo from the vertical design's own pieces", () => {
    const portraitPng = { width: 1024, height: 1536 };
    const portraitPieces: OverlayPiece[] = [{ x: 0, y: 1300, width: 1024, height: 236, col: "center", row: "bottom" }];
    const ls = overlayLayers({ ...split, portraitPng, portraitPieces, photoWidth: 4000, photoHeight: 6000 });
    expect(ls).toHaveLength(1);
    expect(ls[0].source).toBe("portrait");
    expect(ls[0].crop).toEqual({ x: 0, y: 1300, width: 1024, height: 236 });
  });

  it("leaves frame, band and logo as one whole-design layer", () => {
    for (const mode of ["frame", "band", "logo"] as const) {
      const input = { ...base, mode, anchor: "b" as const, photoWidth: 4000, photoHeight: 6000 };
      const ls = overlayLayers({ ...input, pieces });
      expect(ls).toEqual([{ ...placeOverlay(input), crop: null }]);
    }
  });
});
