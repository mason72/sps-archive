import { getCachedThumbnailUrl, getThumbnailKey } from "@/lib/r2/client";
import type { createServiceClient } from "@/lib/supabase/server";
import { eventFacts, loadPickPhotos } from "@/lib/picks/resolve";

/** Photos as the tray holds them, with fresh thumbnails; the ones that can't be shared are left out. */
export async function trayPhotos(
  supabase: ReturnType<typeof createServiceClient>,
  userId: string,
  imageIds: readonly string[]
) {
  const photos = await loadPickPhotos(supabase, userId, imageIds);
  const facts = await eventFacts(supabase, userId, photos.map((p) => p.eventId));
  return Promise.all(
    photos.map(async (p) => ({
      id: p.id,
      thumbnailUrl: await getCachedThumbnailUrl(getThumbnailKey(p.r2Key)),
      eventName: facts.get(p.eventId)?.name ?? "",
    }))
  );
}
