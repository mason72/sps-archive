import { cache } from "react";
import { createServiceClient } from "@/lib/supabase/server";
import { loadPickPhotos, photoRef } from "@/lib/picks/resolve";

/**
 * What a stranger holding a picks link may know: the title, the note, whose
 * link it is, and each photo's shape and color. No gallery name, date,
 * filename, image id or storage address. PicksPage renders exactly this.
 */
export interface PublicPicks {
  title: string;
  note: string | null;
  business: { name: string | null; hasLogo: boolean; website: string | null };
  photos: { ref: string; width: number; height: number; color: string | null }[];
}

/** One read per request, shared by the page and its metadata. Null = no page. */
export const loadPublicPicks = cache(async (slug: string) => {
  const supabase = createServiceClient();
  const { data: pick, error } = await supabase
    .from("picks")
    .select("id, user_id, title, note, image_ids")
    .eq("slug", slug)
    .eq("is_active", true)
    .maybeSingle();
  if (error) throw error;
  if (!pick) return null;

  const [photos, profile] = await Promise.all([
    loadPickPhotos(supabase, pick.user_id, pick.image_ids),
    supabase
      .from("user_profiles")
      .select("business_name, logo_url, website")
      .eq("user_id", pick.user_id)
      .maybeSingle(),
  ]);
  if (!photos.length) return null;
  // Branding is a nicety: without it the page still shows the photos.
  const p = profile.data;
  const logoKey = p?.logo_url?.startsWith(`branding/${pick.user_id}/`) ? p.logo_url : null;
  const website = p?.website && /^https?:\/\//i.test(p.website) ? p.website : p?.website ? `https://${p.website}` : null;

  const view: PublicPicks = {
    title: pick.title,
    note: pick.note,
    business: {
      name: p?.business_name ?? null,
      // Served by /picks/<slug>/logo: its storage address names the account.
      hasLogo: !!logoKey,
      website,
    },
    photos: photos.map((photo) => ({
      ref: photoRef(pick.id, photo.id),
      width: photo.width || 3,
      height: photo.height || 2,
      color: photo.dominantColor,
    })),
  };
  return { id: pick.id, ownerId: pick.user_id, logoKey, view };
});
