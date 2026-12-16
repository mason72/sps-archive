import { describe, expect, it } from "vitest";
import { CLEANUP_MIN_AGE_MS, staleBrandedKeys } from "./cleanup";

const EV = "11111111-2222-3333-4444-555555555555";
const A = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const B = "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee";
const NEW = "1111111111111111";
const OLD = "2222222222222222";
const now = Date.UTC(2026, 11, 15, 12);
const old = new Date(now - CLEANUP_MIN_AGE_MS - 1);
const fresh = new Date(now - 60_000);
const key = (hash: string, size: string, id: string, ev = EV) => `events/${ev}/branded/${hash}/${size}/${id}.jpg`;

describe("staleBrandedKeys", () => {
  it("deletes the copies of a look no row names, and keeps the named one", () => {
    const rows = new Map([[A, NEW]]);
    const out = staleBrandedKeys(
      EV,
      [
        { key: key(NEW, "full", A), lastModified: old },
        { key: key(OLD, "full", A), lastModified: old },
        { key: key(OLD, "md", A), lastModified: old },
      ],
      rows,
      now,
      null
    );
    expect(out).toEqual([key(OLD, "full", A), key(OLD, "md", A)]);
  });

  it("keeps a photo's previous look while its row still names it", () => {
    const rows = new Map([[A, OLD]]);
    expect(staleBrandedKeys(EV, [{ key: key(OLD, "lg", A), lastModified: old }], rows, now, null)).toEqual([]);
  });

  it("keeps anything written in the last hour (the job uploads before it writes the row)", () => {
    const rows = new Map<string, string | null>([[A, null]]);
    expect(staleBrandedKeys(EV, [{ key: key(NEW, "full", A), lastModified: fresh }], rows, now, null)).toEqual([]);
    expect(staleBrandedKeys(EV, [{ key: key(NEW, "full", A), lastModified: undefined }], rows, now, null)).toEqual([]);
  });

  it("deletes copies of photos that left the gallery or were deleted", () => {
    const rows = new Map([[A, NEW]]);
    expect(staleBrandedKeys(EV, [{ key: key(NEW, "full", B), lastModified: old }], rows, now, null)).toEqual([key(NEW, "full", B)]);
  });

  it("never touches a key that is not a branded copy of this gallery", () => {
    const rows = new Map<string, string | null>();
    const out = staleBrandedKeys(
      EV,
      [
        { key: `events/${EV}/originals/${A}.jpg`, lastModified: old },
        { key: key(NEW, "full", A, "99999999-2222-3333-4444-555555555555"), lastModified: old },
        { key: `events/${EV}/branded/${NEW}/full/${A}.png`, lastModified: old },
        { key: `events/${EV}/branded/notahash/full/${A}.jpg`, lastModified: old },
      ],
      rows,
      now,
      null
    );
    expect(out).toEqual([]);
  });

  it("never deletes copies of the look in force now, whatever the rows say (A to B and back to A)", () => {
    const rows = new Map([[A, OLD]]);
    expect(staleBrandedKeys(EV, [{ key: key(NEW, "full", A), lastModified: old }], rows, now, NEW)).toEqual([]);
    expect(staleBrandedKeys(EV, [{ key: key(NEW, "full", A), lastModified: old }], rows, now, null)).toEqual([key(NEW, "full", A)]);
  });

  it("still clears the live look's copies of a photo that left the gallery", () => {
    const rows = new Map([[A, NEW]]);
    expect(staleBrandedKeys(EV, [{ key: key(NEW, "full", B), lastModified: old }], rows, now, NEW)).toEqual([key(NEW, "full", B)]);
  });
});
