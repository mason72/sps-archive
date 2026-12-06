import { describe, it, expect, vi, beforeEach } from "vitest";
import { FakeDb } from "./fake-db";
import { confirmCrewFace, ScoutIntegrationError, type ScoutDb } from "./store";
import { FACE_NOT_IN_ARCHIVE } from "@/lib/crew-faces/store";

const OWNER = "00000000-0000-4000-8000-0000000000a1";
const PID = "00000000-0000-4000-8000-0000000000b1";
const IMG = "00000000-0000-4000-8000-0000000000c1";
const OTHER_IMG = "00000000-0000-4000-8000-0000000000c2";
const FACE = "00000000-0000-4000-8000-0000000000d1";
const ALIEN_FACE = "00000000-0000-4000-8000-0000000000d2";

let db: FakeDb;
const store = () => db as unknown as ScoutDb;
const tag = vi.fn();

beforeEach(() => {
  db = new FakeDb();
  db.tables.events.push({ id: "web", slug: "tdp-website", user_id: OWNER });
  db.tables.scout_postcard_links.push({ postcard_id: PID, image_id: IMG });
  db.tables.faces = [
    { id: FACE, image_id: IMG },
    { id: ALIEN_FACE, image_id: OTHER_IMG },
  ];
  db.tables.crew = [
    { id: "erin", user_id: OWNER, display_name: "Erin", primary_email: " Erin_K@TwoDudesPhoto.com " },
    { id: "nomail", user_id: OWNER, display_name: "Nomail", primary_email: null },
    { id: "theirs", user_id: "someone-else", display_name: "Not ours", primary_email: "x@y.com" },
  ];
  tag.mockReset().mockResolvedValue({ ok: true, id: "cf1" });
});

const confirm = (faceId: string, email: string) =>
  confirmCrewFace(store(), PID, faceId, email, tag as never);

describe("confirmCrewFace", () => {
  it("teaches the engine the face as a confirmed suggestion for the crew member with that email", async () => {
    await expect(confirm(FACE, "erin_k@twodudesphoto.com")).resolves.toEqual({
      crew_face_id: "cf1",
      display_name: "Erin",
    });
    expect(tag).toHaveBeenCalledWith(store(), {
      userId: OWNER,
      crewId: "erin",
      faceId: FACE,
      source: "confirmed-suggestion",
    });
  });

  it("treats _ in an email as a letter, not a wildcard", async () => {
    await expect(confirm(FACE, "erinxk@twodudesphoto.com")).rejects.toMatchObject({ status: 404 });
    expect(tag).not.toHaveBeenCalled();
  });

  it("refuses a face from a different photo", async () => {
    await expect(confirm(ALIEN_FACE, "erin_k@twodudesphoto.com")).rejects.toMatchObject({ status: 404 });
    expect(tag).not.toHaveBeenCalled();
  });

  it("refuses an unknown postcard", async () => {
    db.tables.scout_postcard_links = [];
    await expect(confirm(FACE, "erin_k@twodudesphoto.com")).rejects.toBeInstanceOf(ScoutIntegrationError);
    expect(tag).not.toHaveBeenCalled();
  });

  it("only looks in the studio owner's crew", async () => {
    await expect(confirm(FACE, "x@y.com")).rejects.toMatchObject({ status: 404 });
    expect(tag).not.toHaveBeenCalled();
  });

  it("refuses an email two crew share (409) rather than guess", async () => {
    db.tables.crew.push({ id: "erin2", user_id: OWNER, display_name: "Erin again", primary_email: "erin_k@twodudesphoto.com" });
    await expect(confirm(FACE, "erin_k@twodudesphoto.com")).rejects.toMatchObject({ status: 409 });
    expect(tag).not.toHaveBeenCalled();
  });

  it("passes the identity store's refusal through as 422 (final)", async () => {
    tag.mockResolvedValue({ ok: false, error: FACE_NOT_IN_ARCHIVE });
    await expect(confirm(FACE, "erin_k@twodudesphoto.com")).rejects.toMatchObject({
      status: 422,
      message: FACE_NOT_IN_ARCHIVE,
    });
  });

  it("reports a database failure as 503, so Scout retries instead of giving up", async () => {
    tag.mockResolvedValue({ ok: false, error: "canceling statement due to statement timeout" });
    await expect(confirm(FACE, "erin_k@twodudesphoto.com")).rejects.toMatchObject({ status: 503 });
  });
});
