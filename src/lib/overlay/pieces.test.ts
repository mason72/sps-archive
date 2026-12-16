import { describe, expect, it } from "vitest";
import { findOverlayPieces, MAX_PIECES } from "./pieces";

/** An alpha grid with solid rectangles [x0, y0, x1, y1) painted in. */
function grid(width: number, height: number, rects: [number, number, number, number][]): Uint8Array {
  const a = new Uint8Array(width * height);
  for (const [x0, y0, x1, y1] of rects) {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) a[y * width + x] = 255;
  }
  return a;
}

describe("findOverlayPieces", () => {
  it("finds nothing in a transparent design", () => {
    expect(findOverlayPieces(new Uint8Array(400 * 300), 400, 300, 400, 300)).toEqual([]);
  });

  it("ignores ink at or below the floor (glow, dust)", () => {
    const a = new Uint8Array(400 * 300).fill(8);
    expect(findOverlayPieces(a, 400, 300, 400, 300)).toEqual([]);
  });

  it("splits a top-right corner and a bottom band, and pins each to its edge", () => {
    // The DWT shape: a branch in the top-right, a near-full-width bottom.
    const a = grid(384, 256, [
      [278, 0, 384, 80],
      [0, 150, 380, 256],
    ]);
    const pieces = findOverlayPieces(a, 384, 256, 1536, 1024);
    expect(pieces).toHaveLength(2);
    const [top, bottom] = pieces;
    expect(top).toMatchObject({ col: "right", row: "top" });
    expect(bottom).toMatchObject({ col: "center", row: "bottom" }); // touches both sides: centered
    // In the design's own pixels (4x the grid), covering the ink.
    expect(top.x).toBeLessThanOrEqual(278 * 4);
    expect(top.x + top.width).toBe(1536);
    expect(top.y).toBe(0);
    expect(bottom.y).toBeLessThanOrEqual(150 * 4);
    expect(bottom.y + bottom.height).toBe(1024);
  });

  it("reads a lone corner piece as that corner", () => {
    const [p] = findOverlayPieces(grid(300, 200, [[0, 150, 60, 200]]), 300, 200, 300, 200);
    expect(p).toMatchObject({ col: "left", row: "bottom" });
  });

  it("keeps a piece away from every edge in the middle", () => {
    const [p] = findOverlayPieces(grid(300, 200, [[120, 80, 180, 120]]), 300, 200, 300, 200);
    expect(p).toMatchObject({ col: "center", row: "middle" });
  });

  it("joins marks closer than the join radius (letters of one word) into one piece", () => {
    const letters: [number, number, number, number][] = [];
    for (let x = 100; x < 200; x += 6) letters.push([x, 140, x + 4, 160]); // 2px gaps
    expect(findOverlayPieces(grid(300, 200, letters), 300, 200, 300, 200)).toHaveLength(1);
  });

  it("merges pieces whose boxes overlap, so no pixel is cut twice", () => {
    // An L whose box contains a separate dot: cutting both boxes would draw
    // the dot twice once the pieces move apart.
    const a = grid(300, 200, [
      [10, 10, 20, 190],
      [10, 180, 290, 190],
      [150, 60, 160, 70],
    ]);
    const pieces = findOverlayPieces(a, 300, 200, 300, 200);
    expect(pieces).toHaveLength(1);
    for (let i = 0; i < pieces.length; i++) {
      for (let j = i + 1; j < pieces.length; j++) {
        const A = pieces[i];
        const B = pieces[j];
        const overlap = A.x < B.x + B.width && B.x < A.x + A.width && A.y < B.y + B.height && B.y < A.y + A.height;
        expect(overlap).toBe(false);
      }
    }
  });

  it("returns pieces that never overlap on a design with many islands", () => {
    const rects: [number, number, number, number][] = [];
    for (let i = 0; i < 6; i++) rects.push([i * 50, (i % 2) * 120, i * 50 + 20, (i % 2) * 120 + 30]);
    const pieces = findOverlayPieces(grid(300, 200, rects), 300, 200, 300, 200);
    expect(pieces.length).toBe(6);
    for (let i = 0; i < pieces.length; i++) {
      for (let j = i + 1; j < pieces.length; j++) {
        const A = pieces[i];
        const B = pieces[j];
        expect(A.x < B.x + B.width && B.x < A.x + A.width && A.y < B.y + B.height && B.y < A.y + A.height).toBe(false);
      }
    }
  });

  it("treats a speckled design (a texture) as one whole piece", () => {
    const rects: [number, number, number, number][] = [];
    for (let y = 5; y < 200; y += 20) for (let x = 5; x < 300; x += 20) rects.push([x, y, x + 2, y + 2]);
    const pieces = findOverlayPieces(grid(300, 200, rects), 300, 200, 300, 200);
    expect(rects.length).toBeGreaterThan(MAX_PIECES);
    expect(pieces).toHaveLength(1);
  });

  it("never lets padding make two pieces overlap (a sprawling L and a mark touching its box)", () => {
    // The reviewer's case, on a 1/4 grid like the renderer's: separate
    // islands whose boxes only touch must not overlap once widened.
    const a = grid(200, 100, [
      [0, 0, 4, 50],
      [0, 46, 50, 50],
      [50, 40, 53, 43], // separate island; its box only TOUCHES the L's box
    ]);
    const pieces = findOverlayPieces(a, 200, 100, 800, 400);
    expect(pieces.length).toBeGreaterThan(0);
    for (let i = 0; i < pieces.length; i++) {
      for (let j = i + 1; j < pieces.length; j++) {
        const A = pieces[i];
        const B = pieces[j];
        expect(A.x < B.x + B.width && B.x < A.x + A.width && A.y < B.y + B.height && B.y < A.y + A.height).toBe(false);
      }
    }
  });

  it("keeps a piece floating just above the bottom with the bottom, not the middle", () => {
    // A title (not touching any edge) above a swoosh that runs along the bottom.
    const a = grid(300, 200, [
      [100, 150, 200, 170],
      [0, 190, 300, 200],
    ]);
    const pieces = findOverlayPieces(a, 300, 200, 300, 200);
    expect(pieces).toHaveLength(2);
    expect(pieces[0]).toMatchObject({ col: "center", row: "bottom" });
  });

  it("keeps a logo and a title side by side near the middle together, not pulled apart", () => {
    // Logo 0.10–0.45 of the width, title 0.55–0.90, both mid-height, touching no edge.
    const a = grid(400, 200, [
      [40, 90, 180, 110],
      [220, 90, 360, 110],
    ]);
    const pieces = findOverlayPieces(a, 400, 200, 400, 200);
    expect(pieces).toHaveLength(2);
    expect(pieces.map((p) => p.col)).toEqual(["center", "center"]);
  });

  it("gives up on a texture of thousands of islands at once, as one whole piece", () => {
    const rects: [number, number, number, number][] = [];
    for (let y = 2; y < 400; y += 8) for (let x = 2; x < 600; x += 8) rects.push([x, y, x + 1, y + 1]);
    const t = Date.now();
    const pieces = findOverlayPieces(grid(600, 400, rects), 600, 400, 600, 400);
    expect(pieces).toHaveLength(1);
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it("refuses an alpha buffer of the wrong size", () => {
    expect(() => findOverlayPieces(new Uint8Array(10), 4, 4, 4, 4)).toThrow();
  });
});
