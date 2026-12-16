/**
 * The separate PIECES of an overlay design, for the "split" placement
 * (2026-12-16). Pure: takes an alpha channel, returns rectangles. No sharp, no
 * DOM, so the renderer (render.ts) and the owner's preview (via the
 * overlay-png route) get the same answer from the same bytes.
 *
 * Why it exists: Davis Wright Tremaine's second design is a branch in the
 * top-right corner plus a branch, logo, title and swoosh along the bottom,
 * with a transparent middle. Frame mode crops it on vertical photos; band mode
 * only knows one edge. Split cuts the design into its islands and pins each
 * to the corner or edge it hugs, all at ONE scale (geometry.ts), so the two
 * corner branches stay the same size on every photo (Mason, 2026-12-16). That
 * scale spans the photo's full width, backing off only so top and bottom
 * pieces keep their gap on a very wide photo: Mason's first objection
 * (2026-12-15) was two full-width strips covering half a wide photo.
 *
 * Nothing here is stored: a PNG's key never changes after upload, so its
 * pieces are a function of the key's bytes and PIECES_VERSION. Change the
 * detector, bump the version, and every split look re-renders (state.ts).
 */

/**
 * Bump when split's pixels can change for the same bytes and settings: the
 * detector's output, or how overlayLayers places the pieces. It is in the hash
 * of split looks only, so frame, band and logo never re-render for it.
 * 2 (2026-12-16): split scales to the photo's full width, not to fit.
 */
export const PIECES_VERSION = 2;

/** Past this many islands the design is a texture, not pieces: draw it whole. */
export const MAX_PIECES = 12;

/** Raw islands past this are a texture too, decided BEFORE the (quadratic) merge. */
const MAX_RAW_ISLANDS = 200;

/**
 * Pieces are found on the design at 1/PIECES_GRID of its size. Part of the
 * detector: changing it changes the pieces, so it lives beside PIECES_VERSION.
 */
export const PIECES_GRID = 4;

/** Each box is widened by this many grid cells, for the soft edge of the ink. */
const PAD_CELLS = 2;

/** An alpha at or below this is "nothing there" (3% ink: glow, dust). */
const ALPHA_FLOOR = 8;

/** Within this share of the design's width (or height), a piece "touches" that edge. */
const EDGE_TOLERANCE = 0.03;

export type PieceColumn = "left" | "center" | "right";
export type PieceRow = "top" | "middle" | "bottom";

export interface OverlayPiece {
  /** The piece's box in the design's own pixels. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Which corner or edge the piece hugs; a piece touching both sides is centered. */
  col: PieceColumn;
  row: PieceRow;
}

interface Box {
  x0: number;
  y0: number;
  x1: number; // exclusive
  y1: number; // exclusive
}

/**
 * Find the pieces of a design from its alpha channel, read at a reduced size.
 *
 * @param alpha  one byte per pixel, row-major, `width * height` long
 * @param width  the alpha grid's width (e.g. the design at 1/4 size)
 * @param height the alpha grid's height
 * @param fullWidth  the design's real width, which the result is in
 * @param fullHeight the design's real height
 *
 * Islands closer than ~1% of the design's size are one piece (the letters of
 * a word, a logo and its rules). Boxes that overlap are merged until none do,
 * so cutting each box out of the design can never draw a pixel twice. An
 * empty design has no pieces; a speckled one (more than MAX_PIECES) is one
 * piece, the whole design.
 */
export function findOverlayPieces(
  alpha: Uint8Array,
  width: number,
  height: number,
  fullWidth: number,
  fullHeight: number
): OverlayPiece[] {
  if (alpha.length !== width * height) throw new Error("findOverlayPieces: alpha size mismatch");
  const sx = fullWidth / width;
  const sy = fullHeight / height;

  // Ink, grown by a small radius so nearby marks join into one island.
  const radius = Math.max(1, Math.round(Math.max(width, height) / 150));
  const ink = new Uint8Array(width * height);
  for (let i = 0; i < ink.length; i++) ink[i] = alpha[i] > ALPHA_FLOOR ? 1 : 0;
  const grown = dilate(ink, width, height, radius);

  // Connected islands of the grown mask; each box is drawn from the REAL ink
  // inside it, so the growth joins marks without padding the cut.
  const label = new Int32Array(width * height);
  const boxes: Box[] = [];
  const stack: number[] = [];
  for (let start = 0; start < grown.length; start++) {
    if (!grown[start] || label[start]) continue;
    const id = boxes.length + 1;
    const box: Box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    label[start] = id;
    stack.push(start);
    while (stack.length) {
      const p = stack.pop()!;
      const x = p % width;
      const y = (p - x) / width;
      if (ink[p]) {
        if (x < box.x0) box.x0 = x;
        if (y < box.y0) box.y0 = y;
        if (x + 1 > box.x1) box.x1 = x + 1;
        if (y + 1 > box.y1) box.y1 = y + 1;
      }
      if (x > 0) visit(p - 1);
      if (x < width - 1) visit(p + 1);
      if (y > 0) visit(p - width);
      if (y < height - 1) visit(p + width);
    }
    // Every grown island holds real ink (growth starts from ink), so the box is never empty.
    boxes.push(box);
    function visit(q: number) {
      if (grown[q] && !label[q]) {
        label[q] = id;
        stack.push(q);
      }
    }
  }

  if (boxes.length === 0) return [];

  // Back to the design's pixels, widened so the soft edge of the ink (which
  // the reduced grid averaged away) is inside. Widened FIRST and merged
  // after, so two boxes that only touched cannot overlap once padded and
  // draw a sliver of one piece inside the other (review, 2026-12-16).
  let full: Box[] = boxes.map((b) => ({
    x0: clamp(Math.floor((b.x0 - PAD_CELLS) * sx), 0, fullWidth),
    y0: clamp(Math.floor((b.y0 - PAD_CELLS) * sy), 0, fullHeight),
    x1: clamp(Math.ceil((b.x1 + PAD_CELLS) * sx), 0, fullWidth),
    y1: clamp(Math.ceil((b.y1 + PAD_CELLS) * sy), 0, fullHeight),
  }));
  full =
    full.length > MAX_RAW_ISLANDS ? [full.reduce((a, b) => union(a, b))] : mergeOverlapping(full);
  if (full.length > MAX_PIECES) full = [full.reduce((a, b) => union(a, b))];

  return full
    .map((b) => ({ x: b.x0, y: b.y0, width: b.x1 - b.x0, height: b.y1 - b.y0 }))
    .filter((r) => r.width > 0 && r.height > 0)
    .map((r) => ({
      ...r,
      col: side(r.x, r.x + r.width, fullWidth, "left", "center", "right"),
      row: side(r.y, r.y + r.height, fullHeight, "top", "middle", "bottom"),
    }))
    .sort((a, b) => a.y - b.y || a.x - b.x);
}

/**
 * Which edge a span belongs to. Touching one edge wins; touching both means
 * centered. Touching neither: a span straddling the center is centered, and
 * any other goes to whichever is nearer, its own edge or the centerline. So a
 * title floating just above a bottom swoosh stays down with it on a tall
 * photo, and a logo and title side by side near the middle stay together on
 * a wide one instead of being pulled to opposite sides (reviews, 2026-12-16).
 * A tie goes to the edge.
 */
function side<T extends string>(start: number, end: number, size: number, near: T, mid: T, far: T): T {
  const tol = size * EDGE_TOLERANCE;
  const atNear = start <= tol;
  const atFar = end >= size - tol;
  if (atNear && !atFar) return near;
  if (atFar && !atNear) return far;
  if (atNear && atFar) return mid;
  if (start < size / 2 && end > size / 2) return mid;
  if (end <= size / 2) return size / 2 - end < start ? mid : near;
  return start - size / 2 < size - end ? mid : far;
}

function dilate(mask: Uint8Array, width: number, height: number, r: number): Uint8Array {
  // Separable square dilation: rows, then columns. O(pixels × r).
  const rows = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    const o = y * width;
    for (let x = 0; x < width; x++) {
      if (!mask[o + x]) continue;
      const a = Math.max(0, x - r);
      const b = Math.min(width - 1, x + r);
      for (let k = a; k <= b; k++) rows[o + k] = 1;
    }
  }
  const out = new Uint8Array(mask.length);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      if (!rows[y * width + x]) continue;
      const a = Math.max(0, y - r);
      const b = Math.min(height - 1, y + r);
      for (let k = a; k <= b; k++) out[k * width + x] = 1;
    }
  }
  return out;
}

function overlaps(a: Box, b: Box): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

function union(a: Box, b: Box): Box {
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

/** Merge until no two boxes overlap (a merge can create a new overlap). */
function mergeOverlapping(input: Box[]): Box[] {
  const boxes = input.slice();
  for (let changed = true; changed; ) {
    changed = false;
    outer: for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        if (overlaps(boxes[i], boxes[j])) {
          boxes[i] = union(boxes[i], boxes[j]);
          boxes.splice(j, 1);
          changed = true;
          break outer;
        }
      }
    }
  }
  return boxes;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}
