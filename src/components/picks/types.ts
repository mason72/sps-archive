/** A photo in the tray: enough to show it and to say where it came from. */
export interface PickedPhoto {
  id: string;
  thumbnailUrl: string;
  eventName: string;
}

export interface PicksLink {
  id: string;
  slug: string;
  title: string;
  count: number;
  isActive: boolean;
  views: number;
  createdAt: string;
  coverUrl: string | null;
}

export const picksUrl = (slug: string) => `${window.location.origin}/picks/${slug}`;
