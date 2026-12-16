import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { composeBranded, type LoadedPng } from "./render";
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
  return { buffer, width: w, height: h };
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
    const main = { buffer: await square.png().toBuffer(), width: 100, height: 100 };
    const out = await composeBranded(await photo(600, 400), logo, { main });
    expect((await pixel(out.jpeg, 590, 10)).r).toBeGreaterThan(200); // logo: top-right 200×200
    expect((await pixel(out.jpeg, 10, 10)).b).toBeGreaterThan(200); // rest untouched
    expect((await pixel(out.jpeg, 590, 390)).b).toBeGreaterThan(200);
  });
});
