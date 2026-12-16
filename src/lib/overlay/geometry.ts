/**
 * Where a gallery's overlay PNG lands on one photo (2026-12-15). ONE function
 * for the server renderer (`render.ts`) and the Design > Overlay preview, so
 * the preview cannot show something the photos do not get. Pure: no sharp, no
 * DOM, safe in a client bundle.
 *
 * Three modes, one settings group (Mason, 2026-12-15: "maybe there's a way to
 * let you do both with a single settings group"):
 *
 * | mode    | what it is                   | how it is sized                                  |
 * |---------|------------------------------|--------------------------------------------------|
 * | "frame" | a PNG drawn over the WHOLE   | covers the photo, keeping its aspect; a photo of |
 * |         | photo (borders on 4 edges)   | another shape crops the frame's overflow, centered|
 * | "band"  | a full-width strip pinned to | the photo's full width, its own aspect; pinned   |
 * |         | the top or bottom edge       | to the edge, anything past the far edge is cut   |
 * | "logo"  | a mark in one of 9 spots     | sizePct of the photo's SHORTER side, so a logo   |
 * |         |                              | looks the same on vertical and horizontal photos |
 * | "split" | the design's separate pieces | ONE scale for every piece: the design spans the  |
 * |         | (pieces.ts), each pinned to  | photo's full width (pieces backing off only to   |
 * |         | the corner/edge it hugs      | not collide). Nothing is stretched or cut         |
 *
 * Why "band" exists (SPS has only corner + frame): a holiday frame like the
 * Davis Wright Tremaine one is transparent except a script title along the
 * bottom. SPS's options for a vertical photo all damage it: stretching
 * squashes the lettering, turning it puts the title on its side, covering
 * crops the ends of the script. Pinned to the bottom at full width it keeps its
 * shape on every photo, and only the transparent top is cut.
 *
 * A second PNG for vertical photos (`portrait`) is used, in every mode, for a
 * photo whose shape is portrait. Rects are in photo pixels and may extend past
 * the photo; the renderer and the preview both clip to the photo.
 */

import type { OverlayPiece } from "./pieces";

export type OverlayMode = "frame" | "band" | "split" | "logo";

/** Nine spots: top/middle/bottom × left/center/right. Band reads only the row. */
export type OverlayAnchor = "tl" | "t" | "tr" | "l" | "c" | "r" | "bl" | "b" | "br";

export const OVERLAY_MODES: readonly OverlayMode[] = ["frame", "band", "split", "logo"];
export const OVERLAY_ANCHORS: readonly OverlayAnchor[] = [
  "tl", "t", "tr", "l", "c", "r", "bl", "b", "br",
];

/** The bounds every reader clamps to (settings parser, renderer, sliders). */
export const LOGO_SIZE_RANGE = { min: 3, max: 80 } as const;
export const MARGIN_RANGE = { min: 0, max: 20 } as const;
export const OPACITY_RANGE = { min: 10, max: 100 } as const;

export interface PngSize {
  width: number;
  height: number;
}

export interface OverlayPlacement {
  /** Which PNG to draw: the main one, or the second one for vertical photos. */
  source: "main" | "portrait";
  /** The PNG's box in photo pixels (floats; round when rasterizing). */
  left: number;
  top: number;
  width: number;
  height: number;
}

export type Shape = "landscape" | "portrait" | "square";

/** Within 5% of square counts as square (SPS's rule, kept for parity). */
export function shapeOf(width: number, height: number): Shape {
  const ratio = width / height;
  if (Math.abs(ratio - 1) < 0.05) return "square";
  return ratio > 1 ? "landscape" : "portrait";
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

export function placeOverlay(input: {
  mode: OverlayMode;
  anchor: OverlayAnchor;
  /** Logo only: width as % of the photo's shorter side. */
  sizePct: number;
  /** Logo only: gap to the nearest edges as % of the shorter side. */
  marginPct: number;
  photoWidth: number;
  photoHeight: number;
  png: PngSize;
  /** The second PNG for vertical photos, when the gallery has one. */
  portraitPng?: PngSize | null;
}): OverlayPlacement {
  const pw = input.photoWidth;
  const ph = input.photoHeight;
  const usePortrait =
    !!input.portraitPng && shapeOf(pw, ph) === "portrait";
  const png = usePortrait ? input.portraitPng! : input.png;
  const source = usePortrait ? "portrait" : "main";
  const aspect = png.height / png.width;

  if (input.mode === "frame") {
    const scale = Math.max(pw / png.width, ph / png.height);
    const width = png.width * scale;
    const height = png.height * scale;
    return { source, left: (pw - width) / 2, top: (ph - height) / 2, width, height };
  }

  const row = input.anchor[0] === "t" ? "top" : input.anchor[0] === "b" ? "bottom" : "middle";

  if (input.mode === "band") {
    const width = pw;
    const height = pw * aspect;
    // A band belongs on an edge; a middle anchor reads as bottom.
    const top = row === "top" ? 0 : ph - height;
    return { source, left: 0, top, width, height };
  }

  // logo
  const short = Math.min(pw, ph);
  const width = (short * clamp(input.sizePct, LOGO_SIZE_RANGE.min, LOGO_SIZE_RANGE.max)) / 100;
  const height = width * aspect;
  const margin = (short * clamp(input.marginPct, MARGIN_RANGE.min, MARGIN_RANGE.max)) / 100;
  const col = input.anchor.endsWith("l") ? "left" : input.anchor.endsWith("r") ? "right" : "center";
  const left = col === "left" ? margin : col === "right" ? pw - width - margin : (pw - width) / 2;
  const top = row === "top" ? margin : row === "bottom" ? ph - height - margin : (ph - height) / 2;
  return { source, left, top, width, height };
}

/** The part of the design one layer draws, in the design's own pixels. */
export interface OverlayCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One thing to draw: a crop of a PNG (null = all of it) into a box on the photo. */
export interface OverlayLayer extends OverlayPlacement {
  crop: OverlayCrop | null;
  /** Split: which piece this is (its index in the pieces list), for a pre-cut image. */
  piece?: number;
}

/**
 * Every layer to draw on one photo. Frame, band and logo are one layer (the
 * whole PNG at `placeOverlay`). Split is one layer per piece:
 *
 * - ONE scale for every piece, so two corner branches drawn the same size
 *   stay the same size (Mason, 2026-12-16).
 * - That scale is the WIDTH ratio, `photoW / designW`: the design always spans
 *   the photo edge to edge, so a band or basemat never ends in the middle of a
 *   wide photo (Mason, 2026-12-16, on a 16:9 render: "We should never have the
 *   overlay end in the middle of the photo"). On a photo taller than the design
 *   this is the same as fitting the whole design. On a wider one the pieces
 *   grow, and the top and bottom pieces close in on each other; if they would
 *   collide or leave the photo, the scale backs off to the largest that keeps
 *   every piece apart and inside, never below the scale at which the whole
 *   design fits (where pieces cannot collide, pieces.ts).
 * - Each piece keeps its distance (scaled) from the edge it hugs; a centered
 *   piece keeps its offset from the photo's center.
 *
 * `pieces` are the main PNG's, `portraitPieces` the vertical PNG's
 * (pieces.ts). Missing pieces (not loaded yet) draw nothing in split mode,
 * never the whole PNG somewhere it does not belong.
 */
export function overlayLayers(input: {
  mode: OverlayMode;
  anchor: OverlayAnchor;
  sizePct: number;
  marginPct: number;
  photoWidth: number;
  photoHeight: number;
  png: PngSize;
  portraitPng?: PngSize | null;
  pieces?: readonly OverlayPiece[] | null;
  portraitPieces?: readonly OverlayPiece[] | null;
}): OverlayLayer[] {
  if (input.mode !== "split") return [{ ...placeOverlay(input), crop: null }];

  const pw = input.photoWidth;
  const ph = input.photoHeight;
  const usePortrait = !!input.portraitPng && shapeOf(pw, ph) === "portrait";
  const png = usePortrait ? input.portraitPng! : input.png;
  const pieces = (usePortrait ? input.portraitPieces : input.pieces) ?? [];
  const source = usePortrait ? "portrait" : "main";
  const layout = (s: number): OverlayLayer[] =>
    pieces.map((p, piece) => {
      const width = p.width * s;
      const height = p.height * s;
      const left =
        p.col === "left"
          ? p.x * s
          : p.col === "right"
            ? pw - (png.width - p.x) * s
            : pw / 2 + (p.x - png.width / 2) * s;
      const top =
        p.row === "top"
          ? p.y * s
          : p.row === "bottom"
            ? ph - (png.height - p.y) * s
            : ph / 2 + (p.y - png.height / 2) * s;
      return {
        source,
        left,
        top,
        width,
        height,
        crop: { x: p.x, y: p.y, width: p.width, height: p.height },
        piece,
      };
    });

  const fits = Math.min(pw / png.width, ph / png.height);
  const fullWidth = pw / png.width;
  if (fullWidth <= fits) return layout(fullWidth);
  if (apartAndInside(layout(fullWidth), ph)) return layout(fullWidth);
  // Largest scale in [fits, fullWidth] that keeps pieces apart and inside.
  let lo = fits;
  let hi = fullWidth;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    if (apartAndInside(layout(mid), ph)) lo = mid;
    else hi = mid;
  }
  return layout(lo);
}

/** No two layers overlap, and each lies within the photo's height. */
function apartAndInside(layers: OverlayLayer[], photoHeight: number): boolean {
  const eps = 0.5; // pieces that touch exactly in the design may round into a hair's overlap
  for (const a of layers) {
    if (a.top < -eps || a.top + a.height > photoHeight + eps) return false;
  }
  for (let i = 0; i < layers.length; i++) {
    for (let j = i + 1; j < layers.length; j++) {
      const a = layers[i];
      const b = layers[j];
      const overlapX = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
      const overlapY = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
      if (overlapX > eps && overlapY > eps) return false;
    }
  }
  return true;
}

/**
 * The same placement in percentages of the photo, for the CSS preview
 * (`position:absolute` inside an `overflow:hidden` box the photo's shape).
 */
export function placementAsPercent(p: OverlayPlacement, photoWidth: number, photoHeight: number) {
  return {
    left: (p.left / photoWidth) * 100,
    top: (p.top / photoHeight) * 100,
    width: (p.width / photoWidth) * 100,
    height: (p.height / photoHeight) * 100,
  };
}
