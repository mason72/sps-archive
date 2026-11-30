import { describe, it, expect, vi, afterEach } from "vitest";
import { Writable } from "node:stream";
import archiver from "archiver";

vi.mock("@/lib/r2/client", () => ({ getPresignedDownloadUrl: async (k: string) => `https://r2.test/${k}` }));

import { appendImagesToArchive } from "./append-images";

const MB = 1024 * 1024;
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

describe("appendImagesToArchive memory gate", () => {
  it("never holds much more than the high-water mark for a consumer slower than R2", async () => {
    // R2 answers instantly; the consumer drains at ~400 MB/s. Before the fix
    // the gate read only archiver's OUTPUT buffer, so every photo queued
    // inside archiver at full size (Okta OOM, 2026-11-30): here ~120 MB.
    const img = Buffer.alloc(1 * MB, 7);
    globalThis.fetch = (async () => new Response(img)) as typeof fetch;
    const archive = archiver("zip", { store: true });
    let appended = 0, consumed = 0, worst = 0;
    const append = archive.append.bind(archive);
    (archive as unknown as { append: typeof append }).append = ((src: Buffer, d: archiver.EntryData) => {
      appended += src.length;
      worst = Math.max(worst, appended - consumed);
      return append(src, d);
    }) as typeof append;
    const sink = new Writable({
      highWaterMark: 1 * MB,
      write(chunk: Buffer, _e, cb) { consumed += chunk.length; setTimeout(cb, (chunk.length / (400 * MB)) * 1000); },
    });
    archive.pipe(sink);
    const images = Array.from({ length: 120 }, (_, i) => ({ id: String(i), r2_key: `events/e/originals/${i}.jpg`, original_filename: `${i}.jpg` }));
    const failed = await appendImagesToArchive(archive, images as never, new Map());
    await archive.finalize();
    await new Promise((r) => sink.on("finish", r));
    expect(failed).toEqual([]);
    expect(consumed).toBeGreaterThan(120 * MB); // everything came through
    // gate + the photo being appended + the consumer's own buffer + headroom
    expect(worst).toBeLessThan(64 * MB + 4 * MB);
  }, 20_000);
});
