import { describe, it, expect } from "vitest";
import { fakeSupabase } from "@/lib/testing/fake-supabase";
import { derivedSharePins } from "@/types/event-settings";
import { guestShareSlug } from "@/lib/books-integration/guest-share";
import { BOOKS_GUEST_SLUG_LIKE, isBooksGuestSlug } from "@/lib/books-integration/marker";
import { writePinThroughToShares } from "./pin-write-through";

/**
 * The event's download-PIN write-through must not put a PIN on a link TDP
 * Books mailed to one guest, nor on a link minted from one (Mason, 2026-12-07).
 */
const EVT = "ev-1";
const BOOKS_SLUG = guestShareSlug("books-slug-secret-0123456789abcdef", EVT, "guest-key-0123456789");
const NONE = { download_pin: null, require_pin_bulk: false, require_pin_individual: false };
const row = (id: string, slug: string, over: Record<string, unknown> = {}) => ({
  id,
  slug,
  event_id: EVT,
  is_active: true,
  parent_share_id: null,
  ...NONE,
  ...over,
});

const seed = (withBooks = true) =>
  fakeSupabase({
    shares: [
      row("full", "fullshare1"),
      row("owner-sel", "ownerselec"),
      row("owner-child", "ownerchild", { parent_share_id: "full" }),
      row("off", "switchdoff", { is_active: false }),
      row("other-event", "otherevent", { event_id: "ev-2" }),
      row("other-event-child", "otherchild", { event_id: "ev-2", parent_share_id: "other-event" }),
      ...(withBooks
        ? [
            row("books", BOOKS_SLUG),
            row("books-child", "bookschild", { parent_share_id: "books" }),
            // A Books share the owner switched off, with a live link minted from it.
            row("books-off", guestShareSlug("books-slug-secret-0123456789abcdef", EVT, "another-guest-key-01"), { is_active: false }),
            row("books-off-child", "bksoffchld", { parent_share_id: "books-off" }),
          ]
        : []),
    ],
  });
const by = (d: ReturnType<typeof seed>, id: string) => d.tables.shares.find((s) => s.id === id)!;

describe("writePinThroughToShares", () => {
  it("the LIKE pattern is the slug mark", () => {
    expect(isBooksGuestSlug(BOOKS_SLUG)).toBe(true);
    expect(BOOKS_GUEST_SLUG_LIKE).toBe("bk-________________");
    expect(BOOKS_GUEST_SLUG_LIKE).toHaveLength(BOOKS_SLUG.length);
  });

  it("gates every download: owner shares and their children get the PIN, Books links and their children never", async () => {
    const d = seed();
    const n = await writePinThroughToShares(d.client, EVT, { downloadPin: "4821", requirePinBulk: true, requirePinIndividual: true });
    const armed = { download_pin: "4821", require_pin_bulk: true, require_pin_individual: true };
    expect(by(d, "full")).toMatchObject(armed);
    expect(by(d, "owner-sel")).toMatchObject(armed);
    expect(by(d, "owner-child")).toMatchObject(armed);
    for (const id of ["books", "books-child", "books-off", "books-off-child"]) expect(by(d, id), id).toMatchObject(NONE);
    // Untouched, as before: a switched-off share and another event's.
    expect(by(d, "off")).toMatchObject(NONE);
    expect(by(d, "other-event")).toMatchObject(NONE);
    expect(by(d, "other-event-child")).toMatchObject(NONE);
    expect(n).toBe(3);
  });

  it("bulk-only: owner shares get the PIN, guest-minted links none, Books links none", async () => {
    const d = seed();
    // As if an earlier write-through had armed everything.
    for (const s of d.tables.shares) Object.assign(s, { download_pin: "1111", require_pin_bulk: true });
    await writePinThroughToShares(d.client, EVT, { downloadPin: "4821", requirePinBulk: true, requirePinIndividual: false });
    expect(by(d, "full")).toMatchObject({ download_pin: "4821", require_pin_bulk: true, require_pin_individual: false });
    expect(by(d, "owner-child")).toMatchObject(NONE);
    // Not this function's to clear (the Books route does that on its next call), and never re-armed with the new PIN.
    for (const id of ["books", "books-child", "books-off-child"]) expect(by(d, id).download_pin, id).toBe("1111");
  });

  it("an event with no Books share is written as before: one update for owner shares, one for children", async () => {
    const d = seed(false);
    const n = await writePinThroughToShares(d.client, EVT, { downloadPin: "4821", requirePinBulk: true, requirePinIndividual: true });
    expect(n).toBe(3);
    expect(d.calls.filter((c) => c.op === "update")).toHaveLength(2);
    expect(by(d, "owner-child")).toMatchObject({ download_pin: "4821", require_pin_individual: true });
  });

  it("throws when a read or write fails, never reporting a partial write as saved", async () => {
    const d = fakeSupabase({ shares: [row("full", "fullshare1")] }, { errors: { "shares:select": { message: "timeout" } } });
    await expect(
      writePinThroughToShares(d.client, EVT, { downloadPin: "4821", requirePinBulk: true, requirePinIndividual: true })
    ).rejects.toMatchObject({ message: "timeout" });
  });
});

describe("a link minted from a Books guest share", () => {
  it("gets no PIN at the mint: the route derives the child's PIN fields from its parent's, and a Books share has none", () => {
    expect(derivedSharePins({ downloadPin: null, requirePinBulk: false, requirePinIndividual: false })).toEqual({
      downloadPin: null,
      requirePinBulk: false,
      requirePinIndividual: false,
    });
  });
});
