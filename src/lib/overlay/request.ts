/**
 * Ask the render job to catch up, after the response is sent. Used by the
 * guest gallery and the owner's preview when a photo lacks the current look:
 * the safety net for every way a photo can arrive (browser upload, SPS pull,
 * a move between events) without each path having to remember the overlay.
 * The job is debounced per event, so a busy gallery sends many and runs once.
 */
import { after } from "next/server";
import { inngest } from "@/lib/inngest/client";

export function requestOverlayRender(eventId: string): void {
  after(() =>
    inngest.send({ name: "overlay/render", data: { eventId } }).then(
      () => undefined,
      () => undefined
    )
  );
}

/**
 * Ask the cleanup job to clear copies nothing names any more (debounced an
 * hour per event). Used when photos leave a gallery, whose copies would
 * otherwise wait for that gallery's next render to be cleared.
 */
export function requestOverlayCleanup(eventId: string): void {
  after(() =>
    inngest.send({ name: "overlay/cleanup", data: { eventId } }).then(
      () => undefined,
      () => undefined
    )
  );
}
