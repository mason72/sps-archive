import { describe, it, expect } from "vitest";
import { nanoid } from "nanoid";
import { fakeSupabase } from "@/lib/testing/fake-supabase";
import { guestShareSlug } from "./guest-share";
import { isBooksGuestShare, isBooksGuestSlug } from "./marker";

const BOOKS_SLUG = guestShareSlug("books-slug-secret-0123456789abcdef", "event-1", "guest-key-0123456789");

describe("isBooksGuestSlug", () => {
  it("knows the slug the Books mint writes", () => {
    expect(isBooksGuestSlug(BOOKS_SLUG)).toBe(true);
    expect(BOOKS_SLUG).toHaveLength(19);
  });

  it("never matches the slug any other writer makes (nanoid(10)), or a near miss", () => {
    for (let i = 0; i < 2000; i++) expect(isBooksGuestSlug(nanoid(10))).toBe(false);
    for (const s of [
      "",
      null,
      undefined,
      "bk-",
      "bk-short",
      BOOKS_SLUG.slice(0, -1),
      BOOKS_SLUG + "x",
      BOOKS_SLUG.replace(/^bk-/, "BK-"),
      BOOKS_SLUG.replace(/^bk-/, "bk_"),
      `x${BOOKS_SLUG}`,
      `${BOOKS_SLUG}\n`,
      "bk-0123456789abcde/",
    ]) {
      expect(isBooksGuestSlug(s), JSON.stringify(s)).toBe(false);
    }
  });
});

describe("isBooksGuestShare", () => {
  const db = () =>
    fakeSupabase({
      shares: [
        { id: "books", slug: BOOKS_SLUG, parent_share_id: null },
        { id: "owner", slug: "Sg3o4kBF5H", parent_share_id: null },
      ],
    });

  it("is true for the Books share and for a link minted from it", async () => {
    const d = db();
    expect(await isBooksGuestShare(d.client, { slug: BOOKS_SLUG, parent_share_id: null })).toBe(true);
    // No parent read is needed when the slug itself says so.
    expect(d.calls).toHaveLength(0);
    expect(await isBooksGuestShare(d.client, { slug: "aaaaaaaaaa", parent_share_id: "books" })).toBe(true);
  });

  it("is false for an owner's share, a link minted from one, and a missing parent", async () => {
    const d = db();
    expect(await isBooksGuestShare(d.client, { slug: "Sg3o4kBF5H", parent_share_id: null })).toBe(false);
    expect(await isBooksGuestShare(d.client, { slug: "Sg3o4kBF5H" })).toBe(false);
    expect(d.calls).toHaveLength(0);
    expect(await isBooksGuestShare(d.client, { slug: "bbbbbbbbbb", parent_share_id: "owner" })).toBe(false);
    expect(await isBooksGuestShare(d.client, { slug: "bbbbbbbbbb", parent_share_id: "gone" })).toBe(false);
  });

  it("throws when the parent cannot be read: unknown is never 'not a Books share'", async () => {
    const d = fakeSupabase({ shares: [] }, { errors: { shares: { message: "upstream request timeout" } } });
    await expect(isBooksGuestShare(d.client, { slug: "cccccccccc", parent_share_id: "books" })).rejects.toMatchObject({
      message: "upstream request timeout",
    });
  });
});
