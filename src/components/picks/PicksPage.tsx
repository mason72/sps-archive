"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import type { PublicPicks } from "@/lib/picks/public";

type Photo = PublicPicks["photos"][number];

/**
 * The shared page: the title, whose work it is, and the photos in the order the
 * owner set, uncropped. No download button, no gallery names.
 */
export function PicksPage({ slug, picks }: { slug: string; picks: PublicPicks }) {
  const { title, note, business, photos } = picks;
  const [open, setOpen] = useState<number | null>(null);
  const columns = useColumns(photos);
  const src = (p: Photo, size: "md" | "lg" | "xl") => `/picks/${slug}/photo/${p.ref}?s=${size}`;

  const mark = business.hasLogo ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={`/picks/${slug}/logo`} alt={business.name ?? ""} className="h-10 w-auto max-w-[200px] object-contain object-left md:h-12" />
  ) : business.name ? (
    <span className="font-brand text-[18px] text-stone-900">{business.name}</span>
  ) : null;

  return (
    <div className="flex min-h-screen flex-col bg-white">
      <header className="px-4 pt-8 sm:px-8 md:px-16 md:pt-12">
        {mark &&
          (business.website ? (
            <a href={business.website} target="_blank" rel="noopener" className="inline-block">
              {mark}
            </a>
          ) : (
            mark
          ))}
        <h1 className="mt-12 max-w-4xl text-balance font-editorial text-[clamp(34px,6vw,64px)] leading-[1.1] text-stone-900 md:mt-20">
          {title}
        </h1>
        {note && (
          <p className="mt-5 max-w-2xl whitespace-pre-line text-[17px] leading-relaxed text-stone-600">{note}</p>
        )}
      </header>

      <main className="flex-1 px-4 pb-20 pt-10 sm:px-8 md:px-16 md:pt-14">
        <div className={`flex gap-2 md:gap-3 ${columns.length === 1 ? "mx-auto max-w-3xl" : ""}`}>
          {columns.map((column, c) => (
            <div key={c} className="flex min-w-0 flex-1 flex-col gap-2 md:gap-3">
              {column.map((i) => {
                const p = photos[i];
                return (
                  <button
                    key={p.ref}
                    type="button"
                    onClick={() => setOpen(i)}
                    aria-label={`Open photo ${i + 1} of ${photos.length}`}
                    title="Open"
                    className="block w-full cursor-zoom-in overflow-hidden"
                    style={{ aspectRatio: `${p.width} / ${p.height}`, backgroundColor: p.color ? `${p.color}2E` : "#F5F5F4" }}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={src(p, "lg")}
                      srcSet={`${src(p, "md")} 400w, ${src(p, "lg")} 800w`}
                      sizes="(min-width: 1024px) 30vw, (min-width: 640px) 45vw, 50vw"
                      alt=""
                      loading={i < 6 ? "eager" : "lazy"}
                      className="h-full w-full object-cover"
                    />
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </main>

      {open !== null && (
        <PicksLightbox photos={photos} index={open} src={src} onIndex={setOpen} onClose={() => setOpen(null)} />
      )}
    </div>
  );
}

/**
 * Photo positions per column: each goes to the shortest column so far, so the
 * bottoms line up and the first photos stay on top. Two on a phone, more as
 * there is room, never more columns than photos.
 */
function useColumns(photos: Photo[]): number[][] {
  const [wide, setWide] = useState(3);
  useEffect(() => {
    const update = () => setWide(window.innerWidth >= 1024 ? 4 : window.innerWidth >= 640 ? 3 : 2);
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  const count = Math.min(wide, photos.length);
  const columns: number[][] = Array.from({ length: count }, () => []);
  const heights = new Array<number>(count).fill(0);
  photos.forEach((p, i) => {
    const c = heights.indexOf(Math.min(...heights));
    columns[c].push(i);
    heights[c] += p.height / p.width;
  });
  return columns;
}

function PicksLightbox({
  photos,
  index,
  src,
  onIndex,
  onClose,
}: {
  photos: Photo[];
  index: number;
  src: (p: Photo, size: "md" | "lg" | "xl") => string;
  onIndex: (i: number) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const [sharpRef, setSharpRef] = useState<string | null>(null);
  const photo = photos[index];
  const many = photos.length > 1;
  const go = useCallback(
    (step: number) => onIndex((index + step + photos.length) % photos.length),
    [index, onIndex, photos.length]
  );

  // The browser's own modal dialog: it holds focus and closes on Escape.
  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    const overflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden";
    return () => {
      document.documentElement.style.overflow = overflow;
      dialog?.close();
    };
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") go(1);
      if (e.key === "ArrowLeft") go(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go]);

  const arrow =
    "absolute top-1/2 z-10 flex h-12 w-12 -translate-y-1/2 items-center justify-center text-white/80 transition-colors hover:text-white";
  return (
    <dialog
      ref={dialogRef}
      aria-label={`Photo ${index + 1} of ${photos.length}`}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onTouchStart={(e) => {
        touch.current = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
      }}
      onTouchEnd={(e) => {
        const from = touch.current;
        touch.current = null;
        // Zoomed in, a swipe is how you look around the photo.
        if (!from || !many || (window.visualViewport?.scale ?? 1) > 1.05) return;
        const dx = e.changedTouches[0].clientX - from.x;
        const dy = e.changedTouches[0].clientY - from.y;
        if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.5) go(dx < 0 ? 1 : -1);
      }}
      className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none bg-stone-950/95 p-0 backdrop:bg-transparent"
    >
      <div
        className="pointer-events-none absolute inset-0 flex items-center justify-center p-3 md:px-20 md:py-10"
      >
        {/* The size already on screen fills the frame until the sharp one lands. */}
        <div
          key={photo.ref}
          className="pointer-events-auto relative max-h-full max-w-full bg-cover bg-center"
          style={{
            aspectRatio: `${photo.width} / ${photo.height}`,
            width: `min(100%, calc((100dvh - 5rem) * ${photo.width / photo.height}))`,
            backgroundImage: `url("${src(photo, "lg")}")`,
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src(photo, "xl")}
            alt=""
            onLoad={() => setSharpRef(photo.ref)}
            className={`h-full w-full object-contain transition-opacity duration-300 ${sharpRef === photo.ref ? "opacity-100" : "opacity-0"}`}
          />
        </div>
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close"
        title="Close"
        className="absolute right-2 top-2 z-10 flex h-12 w-12 items-center justify-center text-white/80 hover:text-white"
      >
        <X className="h-6 w-6" />
      </button>
      {many && (
        <>
          <button type="button" onClick={() => go(-1)} aria-label="Previous photo" title="Previous" className={`${arrow} left-1 md:left-4`}>
            <ChevronLeft className="h-8 w-8" />
          </button>
          <button type="button" onClick={() => go(1)} aria-label="Next photo" title="Next" className={`${arrow} right-1 md:right-4`}>
            <ChevronRight className="h-8 w-8" />
          </button>
        </>
      )}
    </dialog>
  );
}
