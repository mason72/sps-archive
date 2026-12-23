"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { EditingLink } from "./usePicksTray";
import { picksUrl, type PickedPhoto } from "./types";

/** Name the link, make it (or save it), then hand it over ready to paste. */
export function PicksDialog({
  photos,
  editing,
  onClose,
  onUnavailable,
  onSaved,
}: {
  photos: PickedPhoto[];
  editing: EditingLink | null;
  /** `saved` is true once the link exists, so the page can empty the tray. */
  onClose: (saved: boolean) => void;
  /** The server refused some photos; they leave the tray so the next try works. */
  onUnavailable: (ids: string[]) => void;
  onSaved: () => void;
}) {
  const [title, setTitle] = useState(editing?.title ?? "");
  const [note, setNote] = useState(editing?.note ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [live, setLive] = useState(true);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const urlRef = useRef<HTMLInputElement>(null);

  // The browser's own modal: focus stays inside and the page behind is inert.
  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    // showModal focuses the first control, which is Close.
    titleRef.current?.focus();
    return () => dialog?.close();
  }, []);

  const ids = photos.map((p) => p.id);
  // A title fix must not touch the photos: saving the ones on screen would
  // drop the hidden ones for good.
  const photosChanged = !editing || ids.join() !== editing.savedIds.join();

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(editing ? `/api/picks/${editing.id}` : "/api/picks", {
        method: editing ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, note, ...(photosChanged ? { imageIds: ids } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const gone = data.unavailable as string[] | undefined;
        if (gone?.length) {
          onUnavailable(gone);
          setError(`${data.error}. I took ${gone.length === 1 ? "it" : `those ${gone.length}`} out, so you can try again.`);
        } else setError(data.error ?? "That didn't save. Try again.");
        return;
      }
      setUrl(picksUrl(data.slug));
      setLive(data.isActive !== false);
      onSaved();
    } catch {
      setError("That didn't save. Check your connection and try again.");
    } finally {
      setSaving(false);
    }
  };

  const turnOn = async () => {
    const res = await fetch(`/api/picks/${editing!.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isActive: true }),
    }).catch(() => null);
    if (!res?.ok) {
      setError("That didn't save. Try again.");
      return;
    }
    setError(null);
    setLive(true);
    onSaved();
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url!);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      urlRef.current?.select();
      setError("Couldn't copy. The link is selected, so you can copy it yourself.");
    }
  };

  const field =
    "w-full border-b border-stone-200 bg-transparent py-2 text-[16px] text-stone-900 placeholder:text-stone-400 focus:border-stone-900 focus:outline-none";
  return (
    <dialog
      ref={dialogRef}
      aria-label={url ? "Your link is ready" : editing ? "Save link" : "Create link"}
      onCancel={(e) => {
        e.preventDefault();
        if (!saving) onClose(!!url);
      }}
      onClick={(e) => e.target === e.currentTarget && !saving && onClose(!!url)}
      className="m-auto w-[calc(100%-2rem)] max-w-md bg-transparent p-0 backdrop:bg-stone-950/45"
    >
      <div className="bg-white p-6 shadow-2xl md:p-8">
        <div className="mb-6 flex items-start justify-between gap-4">
          <h2 className="font-editorial text-[26px] leading-tight text-stone-900">
            {url ? (editing ? "Saved" : "Your link is ready") : editing ? "Save changes" : "Name this link"}
          </h2>
          <button type="button" onClick={() => onClose(!!url)} aria-label="Close" title="Close" className="-m-3 p-3 text-stone-400 hover:text-stone-900">
            <X className="h-4 w-4" />
          </button>
        </div>

        {url && !live ? (
          <>
            <p className="text-[15px] leading-relaxed text-stone-600">
              Your changes are saved, but this link is turned off, so nobody can open it.
            </p>
            <Button size="lg" onClick={turnOn} className="mt-6 w-full">
              Turn it on
            </Button>
          </>
        ) : url ? (
          <>
            <div className="flex items-stretch border border-stone-200">
              <input
                ref={urlRef}
                readOnly
                value={url}
                aria-label="Link"
                onFocus={(e) => e.currentTarget.select()}
                className="min-w-0 flex-1 bg-transparent px-3 py-3 text-[13px] text-stone-700 focus:outline-none"
              />
              <button
                type="button"
                autoFocus
                onClick={copy}
                className="flex shrink-0 items-center gap-1.5 border-l border-stone-200 px-4 text-[13px] text-stone-900 hover:bg-stone-50"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-accent" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className="mt-4 inline-flex items-center gap-1.5 text-[13px] text-stone-600 underline underline-offset-4 hover:text-stone-900"
            >
              See what they&rsquo;ll see <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </>
        ) : (
          <form onSubmit={save} className="space-y-5">
            <label className="block">
              <span className="text-[13px] text-stone-600">Title</span>
              <input
                ref={titleRef}
                required
                maxLength={120}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Snow and chairlift ideas"
                className={field}
              />
            </label>
            <label className="block">
              <span className="text-[13px] text-stone-600">Note (optional)</span>
              <textarea
                rows={2}
                maxLength={600}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="A line or two for the person opening it"
                className={`${field} resize-none`}
              />
            </label>
            <p className="text-[13px] leading-relaxed text-stone-500">
              Anyone with the link can see {photos.length === 1 ? "this photo" : `these ${photos.length} photos`}. The page
              doesn&rsquo;t show gallery names or filenames, and has no download button.
            </p>
            {!!editing?.hidden && (
              <p className="text-[13px] leading-relaxed text-amber-700">
                {editing.hidden === 1 ? "1 photo on this link isn't" : `${editing.hidden} photos on this link aren't`} showing
                right now, because the gallery has a password or the photo is gone.{" "}
                {photosChanged ? "Saving your new selection takes them off the link." : "They stay on the link."}
              </p>
            )}
            <Button type="submit" size="lg" disabled={saving || !title.trim() || !photos.length} className="w-full">
              {saving ? "Saving…" : editing ? "Save link" : "Create link"}
            </Button>
          </form>
        )}
        {error && (
          <p role="alert" className="mt-4 text-[13px] text-red-700">
            {error}
          </p>
        )}
      </div>
    </dialog>
  );
}
