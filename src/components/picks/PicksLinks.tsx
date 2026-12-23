"use client";

import { useState } from "react";
import { toast } from "sonner";
import { picksUrl, type PicksLink } from "./types";

/** The links made so far: copy, open, change, or turn off. */
export function PicksLinks({
  links,
  failed,
  onRetry,
  onEdit,
  onChanged,
}: {
  links: PicksLink[];
  /** The list could not be read: say so, or a live link looks deleted. */
  failed: boolean;
  onRetry: () => void;
  onEdit: (link: PicksLink) => void;
  onChanged: (link: PicksLink) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  if (failed) {
    return (
      <p role="alert" className="mt-16 text-[15px] text-stone-600">
        Couldn&rsquo;t load your shared links.{" "}
        <button type="button" onClick={onRetry} className="py-2 text-stone-900 underline underline-offset-4">
          Try again
        </button>
      </p>
    );
  }
  if (!links.length) return null;

  const setActive = async (link: PicksLink) => {
    setBusy(link.id);
    try {
      const res = await fetch(`/api/picks/${link.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: !link.isActive }),
      });
      if (!res.ok) throw new Error();
      onChanged({ ...link, isActive: !link.isActive });
    } catch {
      toast.error("That didn't save. Try again.");
    } finally {
      setBusy(null);
    }
  };
  const copy = async (link: PicksLink) => {
    try {
      await navigator.clipboard.writeText(picksUrl(link.slug));
      toast.success("Link copied");
    } catch {
      toast.error("Couldn't copy. Open the link and copy its address.");
    }
  };

  const action = "py-2 text-[13px] text-stone-600 underline-offset-4 hover:text-stone-900 hover:underline disabled:opacity-40";
  return (
    <section aria-labelledby="picks-links" className="mt-16 max-w-4xl">
      <h2 id="picks-links" className="font-editorial text-[26px] text-stone-900">
        Shared picks
      </h2>
      <ul className="mt-4 border-t border-stone-200">
        {(all ? links : links.slice(0, 12)).map((link) => (
          <li key={link.id} className="flex items-center gap-4 border-b border-stone-200 py-4">
            <div className={`h-14 w-14 shrink-0 overflow-hidden bg-stone-100 ${link.isActive ? "" : "opacity-40 grayscale"}`}>
              {link.coverUrl && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={link.coverUrl} alt="" className="h-full w-full object-cover object-[50%_25%]" />
              )}
            </div>
            <div className="min-w-0 flex-1 md:flex md:items-center md:justify-between md:gap-6">
              <div className="min-w-0">
                <p className="truncate text-[16px] font-medium text-stone-900">{link.title}</p>
                <p className="text-[13px] text-stone-500 tabular-nums">
                  {link.count} {link.count === 1 ? "photo" : "photos"}
                  {" · "}
                  {link.isActive ? (link.views ? `opened ${link.views} ${link.views === 1 ? "time" : "times"}` : "not opened yet") : "turned off"}
                </p>
              </div>
              <div className="flex shrink-0 gap-5">
                {link.isActive && (
                  <>
                    <button type="button" className={action} onClick={() => copy(link)}>Copy</button>
                    <a className={action} href={`/picks/${link.slug}`} target="_blank" rel="noreferrer">Open</a>
                  </>
                )}
                <button type="button" className={action} onClick={() => onEdit(link)}>Edit</button>
                <button type="button" className={action} disabled={busy === link.id} onClick={() => setActive(link)}>
                  {link.isActive ? "Turn off" : "Turn on"}
                </button>
              </div>
            </div>
          </li>
        ))}
      </ul>
      {links.length > 12 && !all && (
        <button type="button" onClick={() => setAll(true)} className={`mt-3 ${action}`}>
          Show older links
        </button>
      )}
    </section>
  );
}
