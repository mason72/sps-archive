"use client";

import { useCallback, useEffect, useState } from "react";
import type { PickedPhoto } from "./types";

const KEY = "pt-picks-tray";
/** Same ceiling as the server (src/lib/picks/resolve.ts). */
export const TRAY_MAX = 200;

/** The link being edited, or null while making a new one. */
export interface EditingLink {
  id: string;
  title: string;
  note: string;
  /** The photos as saved, to tell a title fix from a change of photos. */
  savedIds: string[];
  /** On the link but not showing (their gallery got a password, or they are gone). */
  hidden: number;
}

export interface Tray {
  photos: PickedPhoto[];
  editing: EditingLink | null;
}
const EMPTY: Tray = { photos: [], editing: null };

/**
 * The photos picked so far. Lives past a new search and a reload (this tab
 * only: sessionStorage), because the whole point is to gather from several.
 */
export function usePicksTray() {
  const [tray, setTray] = useState<Tray>(EMPTY);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let saved: Tray | null = null;
    try {
      saved = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Tray | null;
    } catch {
      // Unreadable or blocked storage: start empty.
    }
    if (!Array.isArray(saved?.photos) || !saved.photos.length) {
      setLoaded(true);
      return;
    }
    const kept = saved;
    let gone = false;
    // Ask again for the photos: the thumbnails kept here expire, and the tab
    // may belong to another account by now. Offline, the kept copy will do.
    void fetch("/api/picks/tray", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ imageIds: kept.photos.map((p) => p.id) }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
      .then((data: { photos: PickedPhoto[] } | null) => {
        if (gone) return;
        const photos = data?.photos ?? kept.photos;
        // Anything picked while this was loading goes after them.
        setTray((now) =>
          now.editing
            ? now
            : {
                // A photo that stopped being shareable meanwhile is hidden, not
                // taken off by the owner.
                editing:
                  photos.length && kept.editing
                    ? {
                        ...kept.editing,
                        savedIds: kept.editing.savedIds.filter(
                          (id) => !kept.photos.some((p) => p.id === id) || photos.some((p) => p.id === id)
                        ),
                        hidden: kept.editing.hidden + kept.photos.length - photos.length,
                      }
                    : null,
                photos: [...photos, ...now.photos.filter((p) => !photos.some((k) => k.id === p.id))].slice(0, TRAY_MAX),
              }
        );
        setLoaded(true);
      });
    return () => {
      gone = true;
    };
  }, []);
  useEffect(() => {
    if (!loaded) return;
    try {
      sessionStorage.setItem(KEY, JSON.stringify(tray));
    } catch {
      // Private mode or full: the tray still works, it just won't survive a reload.
    }
  }, [tray, loaded]);

  const toggle = useCallback((photo: PickedPhoto) => {
    setTray((t) => {
      if (t.photos.some((p) => p.id === photo.id)) {
        return { ...t, photos: t.photos.filter((p) => p.id !== photo.id) };
      }
      return t.photos.length >= TRAY_MAX ? t : { ...t, photos: [...t.photos, photo] };
    });
  }, []);
  const remove = useCallback((ids: readonly string[]) => {
    const gone = new Set(ids);
    setTray((t) => ({ ...t, photos: t.photos.filter((p) => !gone.has(p.id)) }));
  }, []);
  const reorder = useCallback((photos: PickedPhoto[]) => setTray((t) => ({ ...t, photos })), []);
  const clear = useCallback(() => setTray(EMPTY), []);
  /** Put a whole tray in place: a saved link to edit, or an undo. */
  const restore = useCallback((next: Tray) => setTray(next), []);

  return { ...tray, toggle, remove, reorder, clear, restore };
}
