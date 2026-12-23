import { describe, it, expect, beforeEach } from "vitest";
import { FakeDb } from "./fake-db";
import { photoFaces, withFaceBoxes, type ScoutDb } from "./store";

const IMG = "00000000-0000-4000-8000-0000000000c1";
const OTHER = "00000000-0000-4000-8000-0000000000c2";
let db: FakeDb;
const store = () => db as unknown as ScoutDb;
const sug = (face_id: string) => ({ email: "x@y.com", display_name: "X", confidence: 0.6, face_id });

beforeEach(() => {
  db = new FakeDb();
  db.tables.faces = [
    { id: "f1", image_id: IMG, bbox_x: 0.147490123, bbox_y: 0.526236, bbox_w: 0.08796, bbox_h: 0.151095 },
    { id: "f2", image_id: OTHER, bbox_x: 0.5, bbox_y: 0.5, bbox_w: 0.1, bbox_h: 0.1 },
    { id: "f3", image_id: IMG, bbox_x: 412, bbox_y: 300, bbox_w: 80, bbox_h: 90 },
    { id: "f4", image_id: IMG, bbox_x: 0.2, bbox_y: 0.2, bbox_w: 0, bbox_h: 0.1 },
  ];
});

describe("withFaceBoxes", () => {
  it("adds the face's box in photo fractions, rounded to 4 places", async () => {
    expect(await withFaceBoxes(store(), IMG, [sug("f1")])).toEqual([
      { ...sug("f1"), box: { x: 0.1475, y: 0.5262, w: 0.088, h: 0.1511 } },
    ]);
  });

  it("never borrows a box from another photo", async () => {
    expect((await withFaceBoxes(store(), IMG, [sug("f2")]))[0].box).toBeNull();
  });

  it("gives no box rather than a wrong one: pixel units or an empty box", async () => {
    const out = await withFaceBoxes(store(), IMG, [sug("f3"), sug("f4")]);
    expect(out.map((s) => s.box)).toEqual([null, null]);
  });

  it("reads nothing when there are no suggestions", async () => {
    db.tables.faces = undefined as never;
    expect(await withFaceBoxes(store(), IMG, [])).toEqual([]);
  });
});

describe("photoFaces", () => {
  it("gives every usable face of THIS photo, biggest first, with nothing that says whose", async () => {
    db.tables.faces.push({ id: "f5", image_id: IMG, bbox_x: 0.6, bbox_y: 0.3, bbox_w: 0.2, bbox_h: 0.3 });
    expect(await photoFaces(store(), IMG)).toEqual([
      { x: 0.6, y: 0.3, w: 0.2, h: 0.3 },
      { x: 0.1475, y: 0.5262, w: 0.088, h: 0.1511 },
    ]);
  });

  it("is empty for a photo with no faces", async () => {
    expect(await photoFaces(store(), "00000000-0000-4000-8000-0000000000c9")).toEqual([]);
  });

  it("stops at 40", async () => {
    db.tables.faces = Array.from({ length: 60 }, (_, i) => ({ id: `n${i}`, image_id: IMG, bbox_x: 0.1, bbox_y: 0.1, bbox_w: 0.01, bbox_h: 0.01 }));
    expect(await photoFaces(store(), IMG)).toHaveLength(40);
  });
});
