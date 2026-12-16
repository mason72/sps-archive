import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";

// loadOverlayPng reads R2; here the "bucket" is a map, and a missing key
// answers the way R2 does (NoSuchKey).
const bucket = new Map<string, Buffer>();
vi.mock("@/lib/r2/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/r2/client")>()),
  getObjectSize: async (key: string) => bucket.get(key)?.length ?? null,
  getObjectBuffer: async (key: string) => {
    const b = bucket.get(key);
    if (!b) throw Object.assign(new Error("not found"), { name: "NoSuchKey" });
    return b;
  },
  uploadToR2: async () => {},
}));

import { composeBranded, cutPieces, loadOverlayPng, overlayPieces, OverlayPngUnusable, type LoadedPng } from "./render";
import { normalizeOverlaySettings } from "./settings";

/**
 * Real sharp, no R2: the compositor on synthetic pixels. The overlay is a
 * 300×200 PNG, transparent except a solid red bottom quarter (the shape of a
 * holiday band); the photo is solid blue.
 */
async function bandPng(): Promise<LoadedPng> {
  const w = 300;
  const h = 200;
  const raw = Buffer.alloc(w * h * 4);
  for (let y = 150; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      raw[i] = 255;
      raw[i + 3] = 255;
    }
  }
  const buffer = await sharp(raw, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  return { buffer, width: w, height: h, pieces: await overlayPieces(buffer, w, h) };
}

async function photo(width: number, height: number, orientation?: number): Promise<Buffer> {
  let p = sharp({ create: { width, height, channels: 3, background: { r: 0, g: 0, b: 255 } } }).jpeg();
  if (orientation) p = p.withMetadata({ orientation });
  return p.toBuffer();
}

async function pixel(jpeg: Buffer, x: number, y: number) {
  const { data, info } = await sharp(jpeg).raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return { r: data[i], g: data[i + 1], b: data[i + 2] };
}

const band = normalizeOverlaySettings({ enabled: true, mode: "band", anchor: "b" });

describe("composeBranded", () => {
  it("draws the band along the bottom of a vertical photo and leaves the top alone", async () => {
    const out = await composeBranded(await photo(400, 600), band, { main: await bandPng() });
    expect(out.width).toBe(400);
    expect(out.height).toBe(600);
    const meta = await sharp(out.jpeg).metadata();
    expect([meta.width, meta.height]).toEqual([400, 600]);
    // Band = bottom quarter of a 400×267 overlay ≈ the bottom 67 px.
    const bottom = await pixel(out.jpeg, 200, 590);
    expect(bottom.r).toBeGreaterThan(200);
    expect(bottom.b).toBeLessThan(60);
    const top = await pixel(out.jpeg, 200, 100);
    expect(top.b).toBeGreaterThan(200);
    expect(top.r).toBeLessThan(60);
    const justAbove = await pixel(out.jpeg, 200, 520);
    expect(justAbove.b).toBeGreaterThan(200);
  });

  it("honors EXIF orientation before placing the band", async () => {
    // Stored 600×400 with orientation 6 = displayed 400×600 (vertical).
    const out = await composeBranded(await photo(600, 400, 6), band, { main: await bandPng() });
    expect([out.width, out.height]).toEqual([400, 600]);
    const bottom = await pixel(out.jpeg, 200, 590);
    expect(bottom.r).toBeGreaterThan(200);
  });

  it("applies opacity to the overlay", async () => {
    const half = normalizeOverlaySettings({ enabled: true, mode: "band", anchor: "b", opacityPct: 50 });
    const out = await composeBranded(await photo(300, 200), half, { main: await bandPng() });
    const p = await pixel(out.jpeg, 150, 190);
    expect(p.r).toBeGreaterThan(90);
    expect(p.r).toBeLessThan(170);
    expect(p.b).toBeGreaterThan(90);
  });

  it("places a logo inside the margin of the right corner", async () => {
    const logo = normalizeOverlaySettings({ enabled: true, mode: "logo", anchor: "tr", sizePct: 50, marginPct: 0 });
    const square = sharp({ create: { width: 100, height: 100, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } });
    const main = { buffer: await square.png().toBuffer(), width: 100, height: 100, pieces: [] };
    const out = await composeBranded(await photo(600, 400), logo, { main });
    expect((await pixel(out.jpeg, 590, 10)).r).toBeGreaterThan(200); // logo: top-right 200×200
    expect((await pixel(out.jpeg, 10, 10)).b).toBeGreaterThan(200); // rest untouched
    expect((await pixel(out.jpeg, 590, 390)).b).toBeGreaterThan(200);
  });
  it("split: cuts the pieces apart and pins them to their corners at one size", async () => {
    // A 200×100 design: a red 40×30 block in the top-right corner, a green
    // 40×30 block in the bottom-left. On a 300×600 vertical photo the one
    // scale is min(300/200, 600/100) = 1.5, so both are 60×45, in their corners.
    const raw = Buffer.alloc(200 * 100 * 4);
    const paint = (x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number]) => {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = (y * 200 + x) * 4;
        raw[i] = rgb[0]; raw[i + 1] = rgb[1]; raw[i + 2] = rgb[2]; raw[i + 3] = 255;
      }
    };
    paint(160, 0, 200, 30, [255, 0, 0]);
    paint(0, 70, 40, 100, [0, 255, 0]);
    const buffer = await sharp(raw, { raw: { width: 200, height: 100, channels: 4 } }).png().toBuffer();
    const pieces = await overlayPieces(buffer, 200, 100);
    expect(pieces).toHaveLength(2);
    const split = normalizeOverlaySettings({ enabled: true, mode: "split" });
    const red = (p: { r: number; g: number; b: number }) => p.r > 200 && p.g < 80 && p.b < 80;
    const green = (p: { r: number; g: number; b: number }) => p.g > 200 && p.r < 80 && p.b < 80;
    // Both ways a layer gets its piece: pre-cut at load (the job), and cut on the spot.
    const precut = { buffer, width: 200, height: 100, pieces, cuts: await cutPieces(buffer, pieces) };
    const onTheSpot = { buffer, width: 200, height: 100, pieces };
    for (const main of [precut, onTheSpot]) {
      const out = await composeBranded(await photo(300, 600), split, { main });
      // Red: x 240..300, y 0..45. Inside its corner, and its far edges where they should be.
      expect(red(await pixel(out.jpeg, 295, 5))).toBe(true);
      expect(red(await pixel(out.jpeg, 243, 42))).toBe(true);
      expect(red(await pixel(out.jpeg, 236, 5))).toBe(false);
      expect(red(await pixel(out.jpeg, 295, 49))).toBe(false);
      // Green: x 0..60, y 555..600. The same size, in the opposite corner.
      expect(green(await pixel(out.jpeg, 5, 595))).toBe(true);
      expect(green(await pixel(out.jpeg, 57, 558))).toBe(true);
      expect(green(await pixel(out.jpeg, 64, 595))).toBe(false);
      expect(green(await pixel(out.jpeg, 5, 551))).toBe(false);
      // The middle is the photo.
      expect((await pixel(out.jpeg, 150, 300)).b).toBeGreaterThan(200);
    }
  });
});

describe("loadOverlayPng", () => {
  // A one-colour logo is often saved as grayscale + alpha: 2 channels. The
  // opacity step used to refuse it on every photo (review of 613e408).
  it("normalizes a grayscale PNG so opacity works on it", async () => {
    const gray = await sharp({
      create: { width: 40, height: 20, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
    })
      .toColourspace("b-w")
      .png()
      .toBuffer();
    expect((await sharp(gray).metadata()).channels).toBe(2);
    bucket.set("gray.png", gray);

    const png = await loadOverlayPng("gray.png");
    expect((await sharp(png.buffer).metadata()).channels).toBe(4);

    const logo = normalizeOverlaySettings({ enabled: true, mode: "logo", anchor: "tl", sizePct: 50, marginPct: 0, opacityPct: 50 });
    const { jpeg } = await composeBranded(await photo(400, 300), logo, { main: png });
    // White at half opacity over blue: about (128, 128, 255).
    const p = await pixel(jpeg, 10, 10);
    expect(p.r).toBeGreaterThan(100);
    expect(p.r).toBeLessThan(160);
    expect(p.b).toBeGreaterThan(230);
  });

  it("calls a missing image unusable, not a blip", async () => {
    await expect(loadOverlayPng("gone.png")).rejects.toBeInstanceOf(OverlayPngUnusable);
  });

  it("calls an image sharp cannot read unusable", async () => {
    bucket.set("junk.png", Buffer.from("this is not a png"));
    await expect(loadOverlayPng("junk.png")).rejects.toBeInstanceOf(OverlayPngUnusable);
  });

  it("refuses a blank design for split, which would draw nothing and mark photos framed", async () => {
    const blank = await sharp({
      create: { width: 60, height: 40, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .png()
      .toBuffer();
    bucket.set("blank.png", blank);
    await expect(loadOverlayPng("blank.png", { pieces: true })).rejects.toBeInstanceOf(OverlayPngUnusable);
    // The same file is still loadable for the other modes, as before split.
    await expect(loadOverlayPng("blank.png")).resolves.toMatchObject({ width: 60, height: 40 });
  });

  it("keeps big frame designs working: the split pixel cap does not apply to other modes", async () => {
    // 12,000 × 9,000 = 108 MP, over the split cap, mostly transparent so it is small on disk.
    const big = await sharp({
      create: { width: 12000, height: 9000, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    bucket.set("big.png", big);
    await expect(loadOverlayPng("big.png")).resolves.toMatchObject({ width: 12000, height: 9000 });
    await expect(loadOverlayPng("big.png", { pieces: true })).rejects.toBeInstanceOf(OverlayPngUnusable);
  }, 30000);

  it("calls an image over the size limit unusable without downloading it", async () => {
    bucket.set("huge.png", Buffer.alloc(21 * 1024 * 1024));
    await expect(loadOverlayPng("huge.png")).rejects.toThrow(/too large/);
  });
});
