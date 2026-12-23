import { cache } from "react";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { after } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";
import { createServiceClient } from "@/lib/supabase/server";
import { loadPublicPicks } from "@/lib/picks/public";
import { PicksPage } from "@/components/picks/PicksPage";

/**
 * /picks/[slug]: the page a client opens. Everything it renders comes from
 * PublicPicks; the ids next to it are used here and never passed down.
 */
export const dynamic = "force-dynamic";

type Props = { params: Promise<{ slug: string }> };

const origin = cache(async () => {
  const h = await headers();
  const host = h.get("host") ?? "app.pixeltrunk.com";
  return `${/^(localhost|127\.)/.test(host) ? "http" : "https"}://${host}`;
});

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const picks = await loadPublicPicks(slug);
  const robots = { index: false, follow: false };
  if (!picks) return { title: "Link not available", robots };
  const { title, note, business, photos } = picks.view;
  const image = `${await origin()}/picks/${slug}/photo/${photos[0].ref}?s=lg`;
  return {
    title: business.name ? `${title} | ${business.name}` : title,
    description: note ?? undefined,
    robots,
    openGraph: { title, description: note ?? undefined, siteName: business.name ?? undefined, images: [image] },
    twitter: { card: "summary_large_image", title, images: [image] },
  };
}

/** Chat apps and crawlers fetch a link to preview it; that is not a visit. */
const PREVIEW_FETCH = /bot|crawl|spider|preview|slack|facebookexternalhit|whatsapp|telegram|embedly|curl|headless/i;

export default async function Page({ params }: Props) {
  const { slug } = await params;
  const picks = await loadPublicPicks(slug);
  if (!picks) notFound();

  const agent = (await headers()).get("user-agent") ?? "";
  // The owner checking their own link isn't a view, including an admin working
  // in the owner's account (act-as), which is how the team archive is used.
  const viewer = await getAuthUser().catch(() => null);
  const own = [viewer?.user?.id, viewer?.realUser?.id].includes(picks.ownerId);
  if (agent && !PREVIEW_FETCH.test(agent) && !own) {
    after(async () => {
      const { error } = await createServiceClient().rpc("increment_picks_views", { p_id: picks.id });
      if (error) console.error("picks: view count failed", error);
    });
  }
  return <PicksPage slug={slug} picks={picks.view} />;
}
