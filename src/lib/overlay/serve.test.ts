import { describe, expect, it } from "vitest";
import { brandDownloads, guestPhotoKeys, overlayNeedsRender, overlayServeFor } from "./serve";
import { brandedFilename, brandedKey, liveOverlay, overlayForDuplicate, overlayHash } from "./state";
import { normalizeOverlaySettings, pinnedOverlayKey, sanitizeOverlayForEvent } from "./settings";

const EV = "11111111-2222-3333-4444-555555555555";
const IMG = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const png = { key: `events/${EV}/branding/overlay.abc.png`, width: 1536, height: 1024 };
const on = { overlay: { enabled: true, mode: "band", anchor: "b", png } };

describe("settings", () => {
  it("normalizes junk to the defaults and clamps numbers", () => {
    const s = normalizeOverlaySettings({ enabled: "yes", mode: "spiral", anchor: "zz", sizePct: 999, opacityPct: -5 });
    expect(s).toMatchObject({ enabled: false, mode: "band", anchor: "b", sizePct: 80, opacityPct: 10 });
    expect(s.png).toBeUndefined();
  });

  it("drops a PNG without a usable size", () => {
    expect(normalizeOverlaySettings({ png: { key: "x", width: 0, height: 10 } }).png).toBeUndefined();
  });

  it("pins PNG keys to the event's branding folder", () => {
    expect(pinnedOverlayKey(EV, png.key)).toBe(png.key);
    expect(pinnedOverlayKey(EV, "events/other/branding/overlay.a.png")).toBeUndefined();
    expect(pinnedOverlayKey(EV, `events/${EV}/originals/secret.jpg`)).toBeUndefined();
    expect(pinnedOverlayKey(EV, `events/${EV}/branding/overlay.../../x`)).toBeUndefined();
    const s = sanitizeOverlayForEvent(EV, normalizeOverlaySettings({ enabled: true, png: { ...png, key: "events/x/originals/a.jpg" } }));
    expect(s.png).toBeUndefined();
    // Switched on with a key that fails the pin is BROKEN (fail closed), not off.
    const broken = liveOverlay(EV, { overlay: { enabled: true, png: { ...png, key: "events/x/branding/overlay.a.png" } } });
    expect(broken?.broken).toBe(true);
    expect(broken?.settings.png).toBeUndefined();
  });

  it("is live only when switched on with a PNG", () => {
    expect(liveOverlay(EV, on)).not.toBeNull();
    expect(liveOverlay(EV, { overlay: { ...on.overlay, enabled: false } })).toBeNull();
    expect(liveOverlay(EV, { overlay: { enabled: true } })).toBeNull();
    expect(liveOverlay(EV, null)).toBeNull();
  });
});

describe("overlayHash", () => {
  const s = normalizeOverlaySettings(on.overlay);
  it("ignores the switch and settings the mode does not use", () => {
    expect(overlayHash(EV, { ...s, enabled: false })).toBe(overlayHash(EV, s));
    expect(overlayHash(EV, { ...s, sizePct: 40 })).toBe(overlayHash(EV, s)); // band has no size
  });
  it("changes with anything that changes the pixels, and with the event", () => {
    expect(overlayHash(EV, { ...s, opacityPct: 50 })).not.toBe(overlayHash(EV, s));
    expect(overlayHash(EV, { ...s, anchor: "t" })).not.toBe(overlayHash(EV, s));
    expect(overlayHash(EV, { ...s, png: { ...png, key: png.key.replace("abc", "abd") } })).not.toBe(overlayHash(EV, s));
    expect(overlayHash("99999999-2222-3333-4444-555555555555", s)).not.toBe(overlayHash(EV, s));
    expect(overlayHash(EV, { ...s, mode: "logo", sizePct: 20 })).not.toBe(overlayHash(EV, { ...s, mode: "logo", sizePct: 21 }));
  });
  it("keeps the hash a band look had before split existed (no mass re-render on deploy)", () => {
    // Computed by origin/main's state.ts (38bd6f6) for this exact look.
    expect(overlayHash(EV, s)).toBe("99eca9aa19f50809");
  });
  it("split is its own look, and ignores the anchor it does not use", () => {
    const split = { ...s, mode: "split" as const };
    expect(overlayHash(EV, split)).not.toBe(overlayHash(EV, s));
    expect(overlayHash(EV, { ...split, anchor: "t" })).toBe(overlayHash(EV, split));
  });
});

describe("brandedKey", () => {
  it("refuses anything that is not a hash and two uuids", () => {
    expect(() => brandedKey(EV, "../../x", "full", IMG)).toThrow();
    expect(() => brandedKey(EV, "0123456789abcdef", "full", "../x")).toThrow();
    expect(brandedKey(EV, "0123456789abcdef", "md", IMG)).toBe(`events/${EV}/branded/0123456789abcdef/md/${IMG}.jpg`);
  });
  it("names the download as a JPEG", () => {
    expect(brandedFilename("Jane Doe_001.CR3")).toBe("Jane Doe_001.jpg");
    expect(brandedFilename("noext")).toBe("noext.jpg");
  });
});

describe("what a guest gets", () => {
  const live = liveOverlay(EV, on)!;
  const H = "0123456789abcdef";

  it("serves photos as they are when the overlay is off", () => {
    expect(overlayServeFor(null, { overlay_hash: null })).toEqual({ kind: "plain" });
  });
  it("holds back a photo with no branded copy, never serves it clean", () => {
    expect(overlayServeFor(live, { overlay_hash: null })).toEqual({ kind: "withheld" });
    expect(overlayServeFor(live, { overlay_hash: "garbage" })).toEqual({ kind: "withheld" });
  });
  it("keeps the previous look until the new copy lands", () => {
    expect(overlayServeFor(live, { overlay_hash: H })).toEqual({ kind: "branded", hash: H });
  });
  it("leaves videos alone", () => {
    expect(overlayServeFor(live, { media_type: "video", overlay_hash: null })).toEqual({ kind: "plain" });
  });
  it("knows when the job has work", () => {
    expect(overlayNeedsRender(live, [{ overlay_hash: live.hash }])).toBe(false);
    expect(overlayNeedsRender(live, [{ overlay_hash: H }])).toBe(true);
    expect(overlayNeedsRender(live, [{ media_type: "video", overlay_hash: null }])).toBe(false);
    expect(overlayNeedsRender(null, [{ overlay_hash: null }])).toBe(false);
  });

  it("signs branded keys for grid and lightbox, 800px behind a download PIN", () => {
    const k = guestPhotoKeys(EV, { id: IMG, r2_key: `events/${EV}/originals/a.jpg` }, { kind: "branded", hash: H }, false);
    expect(k.md).toContain(`/branded/${H}/md/`);
    expect(k.lg).toContain(`/branded/${H}/lg/`);
    expect(k.display).toContain(`/branded/${H}/full/`);
    const pin = guestPhotoKeys(EV, { id: IMG, r2_key: `events/${EV}/originals/a.jpg` }, { kind: "branded", hash: H }, true);
    expect(pin.display).toBe(pin.lg);
  });

  it("downloads the branded copy, as a JPEG, and drops what is still rendering", () => {
    const rows = [
      { id: IMG, r2_key: `events/${EV}/originals/a.tif`, original_filename: "a.tif", overlay_hash: H },
      { id: "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee", r2_key: "k", original_filename: "b.jpg", overlay_hash: null },
    ];
    const out = brandDownloads(EV, live, rows);
    expect(out.withheld).toBe(1);
    expect(out.images).toHaveLength(1);
    expect(out.images[0].r2_key).toBe(brandedKey(EV, H, "full", IMG));
    expect(out.images[0].original_filename).toBe("a.jpg");
    expect(brandDownloads(EV, null, rows).images).toBe(rows);
  });
});

describe("failing closed", () => {
  const live = liveOverlay(EV, on)!;
  const elsewhere = { overlay: { ...on.overlay, png: { ...png, key: "events/other/branding/overlay.a.png" } } };

  it("treats a PNG from another gallery as broken, and serves only copies already made", () => {
    const broken = liveOverlay(EV, elsewhere)!;
    expect(broken.broken).toBe(true);
    expect(overlayServeFor(broken, { overlay_hash: null }).kind).toBe("withheld");
    expect(overlayServeFor(broken, { overlay_hash: live.hash }).kind).toBe("branded");
    expect(overlayNeedsRender(broken, [{ overlay_hash: null }])).toBe(false);
  });

  it("treats a vertical PNG from another gallery as broken too", () => {
    const s = { overlay: { ...on.overlay, portraitPng: { ...png, key: "events/other/branding/overlay.p.png" } } };
    expect(liveOverlay(EV, s)?.broken).toBe(true);
  });

  it("is off, not broken, when switched off or no image is chosen", () => {
    expect(liveOverlay(EV, { overlay: { ...elsewhere.overlay, enabled: false } })).toBeNull();
    expect(liveOverlay(EV, { overlay: { enabled: true } })).toBeNull();
  });

  it("does not count a photo the job gave up on as work, and keeps its previous look", () => {
    const gaveUp = { overlay_hash: "0000000000000000", overlay_failed_hash: live.hash };
    // Guests keep the copy it already had; the failure never erases it.
    expect(overlayServeFor(live, gaveUp)).toEqual({ kind: "branded", hash: "0000000000000000" });
    // Given up with no copy at all: held back, never clean.
    expect(overlayServeFor(live, { overlay_hash: null, overlay_failed_hash: live.hash }).kind).toBe("withheld");
    expect(overlayNeedsRender(live, [gaveUp])).toBe(false);
    expect(overlayNeedsRender(live, [gaveUp, { overlay_hash: null }])).toBe(true);
    // Given up on an OLDER look is work again: a new look is a fresh try.
    expect(overlayNeedsRender(live, [{ overlay_hash: null, overlay_failed_hash: "1111111111111111" }])).toBe(true);
  });
});

describe("band hash", () => {
  it("depends only on the edge, so moving between bottom anchors re-renders nothing", () => {
    const h = (anchor: string) => overlayHash(EV, normalizeOverlaySettings({ ...on.overlay, anchor }));
    expect(h("bl")).toBe(h("b"));
    expect(h("br")).toBe(h("b"));
    expect(h("c")).toBe(h("b"));
    expect(h("tl")).toBe(h("t"));
    expect(h("t")).not.toBe(h("b"));
  });
});

describe("overlayForDuplicate", () => {
  const TO = "99999999-8888-7777-6666-555555555555";

  it("copies each PNG into the new gallery's folder and keeps the look", async () => {
    const copies: [string, string][] = [];
    const out = await overlayForDuplicate(EV, TO, { ...on.overlay, portraitPng: { ...png, key: `events/${EV}/branding/overlay.p.webp` } }, async (a, b) => {
      copies.push([a, b]);
    });
    expect(out?.enabled).toBe(true);
    expect(out?.png?.key.startsWith(`events/${TO}/branding/overlay.`)).toBe(true);
    expect(out?.portraitPng?.key.endsWith(".webp")).toBe(true);
    expect(copies.map((c) => c[0])).toEqual([png.key, `events/${EV}/branding/overlay.p.webp`]);
    expect(liveOverlay(TO, { overlay: out })?.broken).toBeUndefined();
  });

  it("switches the overlay off when a copy fails, so the copy never starts broken", async () => {
    const out = await overlayForDuplicate(EV, TO, on.overlay, async () => {
      throw new Error("R2 down");
    });
    expect(out?.enabled).toBe(false);
    expect(liveOverlay(TO, { overlay: out })).toBeNull();
  });

  it("never copies a key outside the original's own folder", async () => {
    const copies: string[] = [];
    const out = await overlayForDuplicate(EV, TO, elsewhereOverlay(), async (a) => {
      copies.push(a);
    });
    expect(copies).toEqual([]);
    expect(out?.enabled).toBe(false);
  });

  function elsewhereOverlay() {
    return { ...on.overlay, png: { ...png, key: "events/other/originals/secret.jpg" } };
  }
});
