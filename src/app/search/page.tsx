"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { Check, Lock, Plus } from "lucide-react";
import { toast } from "sonner";
import { SearchBar } from "@/components/search/SearchBar";
import { useColumnCount } from "@/hooks/useColumnCount";
import { Nav } from "@/components/layout/Nav";
import { AppNav } from "@/components/layout/AppNav";
import { ElephantWalk } from "@/components/brand/ElephantWalk";
import { Footer } from "@/components/layout/Footer";
import { PicksTray } from "@/components/picks/PicksTray";
import { PicksDialog } from "@/components/picks/PicksDialog";
import { PicksLinks } from "@/components/picks/PicksLinks";
import { TRAY_MAX, usePicksTray } from "@/components/picks/usePicksTray";
import type { PickedPhoto, PicksLink } from "@/components/picks/types";
import { notIn, spreadAcrossGalleries } from "@/lib/picks/spread";

interface SearchResult {
  id: string;
  eventId: string;
  filename: string;
  parsedName?: string | null;
  r2Key: string;
  thumbnailUrl?: string;
  originalUrl?: string;
  score: number;
  eventName: string;
  /** Its gallery's written note matched the words typed. */
  fromNotes?: boolean;
  /** From a password-protected gallery: shown to the owner, never shareable. */
  locked: boolean;
}

/**
 * Global search page — searches across ALL events in the archive, and gathers
 * photos from any of them into one shareable link (src/lib/picks).
 * Accepts ?q= to seed a search (cross-links from the dashboard).
 * useSearchParams requires the Suspense boundary (Next 15).
 */
export default function GlobalSearchPage() {
  return (
    <Suspense fallback={null}>
      <GlobalSearchInner />
    </Suspense>
  );
}

function GlobalSearchInner() {
  const seedQuery = useSearchParams().get("q") ?? "";
  /** Photos from galleries whose notes hold every word, shown first. */
  const [lead, setLead] = useState<SearchResult[]>([]);
  /** Everything else: the filenames that match, or the photos that look close. */
  const [rest, setRest] = useState<SearchResult[]>([]);
  /** Galleries match too, and their photos are on the way (or did not arrive). */
  const [pending, setPending] = useState<{ query: string; failed: boolean } | null>(null);
  /** Goes up with every answer on screen, so a late gallery reply knows it is late. */
  const answerRef = useRef(0);
  const [resultType, setResultType] = useState<string>("");
  const [allGalleries, setAllGalleries] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [failed, setFailed] = useState(false);
  // Off: filename matches count too. On: go by the pictures only.
  const [byLook, setByLook] = useState(false);
  const columnCount = useColumnCount();

  const tray = usePicksTray();
  const [naming, setNaming] = useState(false);
  const [links, setLinks] = useState<PicksLink[]>([]);
  const [linksFailed, setLinksFailed] = useState(false);

  // Stable identities: these are effect dependencies inside SearchBar, so
  // fresh closures per render would re-trigger its search effect in a loop.
  const handleResults = useCallback((r: unknown[], type: string, more: { query: string; galleriesMatch: boolean }) => {
    answerRef.current++;
    const found = r as SearchResult[];
    const others = found.filter((x) => !x.fromNotes);
    setRest(type === "semantic" ? spreadAcrossGalleries(others) : others);
    setLead(oneFromEachFirst(found.filter((x) => x.fromNotes)));
    setPending(more.galleriesMatch ? { query: more.query, failed: false } : null);
    setResultType(type);
    setAllGalleries(false);
    setHasSearched(true);
    setFailed(false);
  }, []);
  const handleClear = useCallback(() => {
    answerRef.current++;
    setRest([]);
    setLead([]);
    setPending(null);
    setHasSearched(false);
    setFailed(false);
    setByLook(false);
  }, []);
  const handleError = useCallback(() => {
    answerRef.current++;
    setRest([]);
    setLead([]);
    setPending(null);
    setFailed(true);
  }, []);

  // Filenames are on screen already; the galleries that match take longer,
  // because their photos are chosen by the text model.
  useEffect(() => {
    if (!pending || pending.failed) return;
    const mine = new AbortController();
    const answer = answerRef.current;
    // Aborting alone leaves a gap: a reply can land after a newer answer is
    // set and before this effect is cleaned up.
    const stale = () => mine.signal.aborted || answerRef.current !== answer;
    void (async () => {
      try {
        const params = new URLSearchParams({ q: pending.query, type: "notes" });
        const res = await fetch(`/api/search?${params}`, { signal: mine.signal });
        if (!res.ok) throw new Error("Gallery search failed");
        const found = (await res.json()).results as SearchResult[];
        if (stale()) return;
        setLead(oneFromEachFirst(found));
        setPending(null);
      } catch {
        if (!stale()) setPending({ query: pending.query, failed: true });
      }
    })();
    return () => mine.abort();
  }, [pending]);

  const loadLinks = useCallback(async () => {
    const res = await fetch("/api/picks").catch(() => null);
    setLinksFailed(!res?.ok);
    if (res?.ok) setLinks((await res.json()).picks);
  }, []);

  // Once per visit: wake the search while the first words are being typed.
  const openedRef = useRef(false);
  useEffect(() => {
    if (openedRef.current) return;
    openedRef.current = true;
    // Not when a search is already on its way (?q=): that search does the
    // waking, and two at once start a second, cold copy of the model.
    if (!seedQuery) void fetch("/api/search/warm", { method: "POST" }).catch(() => {});
    void loadLinks();
  }, [loadLinks, seedQuery]);

  const pick = (r: SearchResult) => {
    if (r.locked) {
      toast("That gallery has a password, so its photos can't go on a shared link", { position: "top-center" });
      return;
    }
    const isPicked = tray.photos.some((p) => p.id === r.id);
    if (!isPicked && tray.photos.length >= TRAY_MAX) {
      toast(`A link holds up to ${TRAY_MAX} photos`, { position: "top-center" });
      return;
    }
    tray.toggle({ id: r.id, thumbnailUrl: r.thumbnailUrl ?? "", eventName: r.eventName });
  };

  const clearTray = () => {
    const before = { photos: tray.photos, editing: tray.editing };
    tray.clear();
    if (before.photos.length) {
      toast(before.editing ? "Changes dropped" : "Tray cleared", {
        // The tray and its Save button own the bottom of the page.
        position: "top-center",
        action: { label: "Undo", onClick: () => tray.restore(before) },
      });
    }
  };

  const editLink = async (link: PicksLink) => {
    const res = await fetch(`/api/picks/${link.id}`).catch(() => null);
    if (!res?.ok) {
      toast.error("Couldn't open that link. Try again.");
      return;
    }
    const data = await res.json();
    const before = { photos: tray.photos, editing: tray.editing };
    tray.restore({
      photos: data.photos,
      editing: {
        id: data.id,
        title: data.title,
        note: data.note ?? "",
        savedIds: (data.photos as PickedPhoto[]).map((p) => p.id),
        hidden: data.hidden,
      },
    });
    if (before.photos.length) {
      toast("Your tray now holds that link's photos", {
        // The tray and its Save button own the bottom of the page.
        position: "top-center",
        action: { label: "Undo", onClick: () => tray.restore(before) },
      });
    }
  };

  const pickedIds = new Set(tray.photos.map((p) => p.id));
  // A photo the filenames already show is not repeated above them.
  const leadOnly = notIn(rest, lead);
  // Two rows when filenames match too: either could be what was meant (a word
  // in the notes, or a guest's name), so both are in reach without scrolling far.
  const twoRows = columnCount * 2;
  const canFold = resultType === "filename" && rest.length > 0 && leadOnly.length > twoRows;
  const leadShown = canFold && !allGalleries ? leadOnly.slice(0, twoRows) : leadOnly;
  const nothing = lead.length === 0 && rest.length === 0;
  const filenameSwitch = (resultType === "filename" || byLook) && (
    <button type="button" onClick={() => setByLook((v) => !v)} className={HEADING_ACTION}>
      {byLook ? "Match filenames too" : "Search the pictures instead"}
    </button>
  );
  const trayOpen = tray.photos.length > 0 || !!tray.editing;

  return (
    <div className={`min-h-screen flex flex-col ${trayOpen ? "pb-60 md:pb-32" : ""}`}>
      <Nav>
        <AppNav current="search" />
      </Nav>

      <main className="px-4 sm:px-8 md:px-16 pt-16 pb-24">
        <div className="max-w-4xl">
          <h1
            className="font-editorial text-[clamp(36px,5vw,56px)] leading-[1.05] text-stone-900 mb-6 reveal"
            style={{ animationDelay: "0.1s" }}
          >
            Search your{" "}
            <span className="italic text-accent font-serif font-normal">
              entire
            </span>{" "}
            archive
          </h1>
          <p
            className="text-stone-500 text-[15px] max-w-lg leading-[1.7] mb-10 reveal"
            style={{ animationDelay: "0.15s" }}
          >
            Describe a photo or type a filename. Tap the ones you like, from as many
            searches as you want, and share them as one link.
          </p>

          <div className="reveal" style={{ animationDelay: "0.2s" }}>
            <SearchBar
              onResults={handleResults}
              onClear={handleClear}
              onSearchingChange={setSearching}
              onError={handleError}
              searchType={byLook ? "semantic" : "auto"}
              limit={100}
              initialQuery={seedQuery}
              placeholder='Try "people in the snow", "overhead view", or a filename…'
            />
          </div>
        </div>

        {/* ─── Results ─── */}
        <div className="mt-12">
          {/* This page used to render NOTHING while a semantic query ran — the
              embed is a GPU round-trip and a cold start is several seconds, so
              the page just sat there looking broken. */}
          {searching && nothing && (
            <ElephantWalk
              className="mx-auto max-w-[400px] py-8"
              message="Searching your archive…"
              detail="Reading the photos themselves — this can take a few seconds."
            />
          )}

          {/* A failed search must never read as "you have no such photos". */}
          {failed && !searching && (
            <p role="alert" className="py-16 text-center text-[15px] text-stone-600">
              That search didn&rsquo;t finish. Press Enter in the search box to try again.
            </p>
          )}

          {hasSearched && !searching && !failed && nothing && (
            <div className="text-center py-16">
              <p className="caption-italic">
                No images found. Try a different search term.
              </p>
              {byLook && (
                <button
                  type="button"
                  onClick={() => setByLook(false)}
                  className="mt-3 py-2 text-[14px] text-stone-900 underline underline-offset-4"
                >
                  Match filenames too
                </button>
              )}
            </div>
          )}

          {!nothing && (
            <div className={`space-y-12 transition-opacity duration-300 ${searching ? "opacity-40" : ""}`}>
              {(leadOnly.length > 0 || pending) && (
                <section aria-busy={!!pending && !pending.failed}>
                  <ResultsHeading title="Galleries that match">
                    {rest.length === 0 && filenameSwitch}
                    {canFold && (
                      <button type="button" onClick={() => setAllGalleries((v) => !v)} className={HEADING_ACTION}>
                        {allGalleries ? "Show fewer" : `Show all ${leadOnly.length}`}
                      </button>
                    )}
                    {pending?.failed && (
                      <button
                        type="button"
                        onClick={() => setPending({ query: pending.query, failed: false })}
                        className={HEADING_ACTION}
                      >
                        Try again
                      </button>
                    )}
                  </ResultsHeading>
                  {pending?.failed ? (
                    <p role="alert" className="text-[14px] text-stone-600">
                      These didn&rsquo;t load. The filenames below did.
                    </p>
                  ) : pending ? (
                    <WaitingRows columns={columnCount} />
                  ) : (
                    <ResultsGrid results={leadShown} columns={columnCount} pickedIds={pickedIds} onPick={pick} />
                  )}
                </section>
              )}
              {rest.length > 0 && (
                <section>
                  <ResultsHeading
                    title={
                      resultType !== "semantic"
                        ? "Filenames that match"
                        : leadOnly.length > 0
                          ? "Other photos that look close"
                          : "Best matches, a few from each gallery first"
                    }
                  >
                    {filenameSwitch}
                  </ResultsHeading>
                  <ResultsGrid results={rest} columns={columnCount} pickedIds={pickedIds} onPick={pick} />
                </section>
              )}
            </div>
          )}
        </div>

        {!hasSearched && !searching && !failed && (
          <PicksLinks
            links={links}
            failed={linksFailed}
            onRetry={() => void loadLinks()}
            onEdit={editLink}
            onChanged={(link) => setLinks((all) => all.map((l) => (l.id === link.id ? link : l)))}
          />
        )}
      </main>

      <PicksTray
        photos={tray.photos}
        editingTitle={tray.editing?.title ?? null}
        onRemove={(id) => tray.remove([id])}
        onReorder={tray.reorder}
        onClear={clearTray}
        onDone={() => setNaming(true)}
      />
      {naming && (
        <PicksDialog
          photos={tray.photos}
          editing={tray.editing}
          onUnavailable={tray.remove}
          onSaved={() => void loadLinks()}
          onClose={(saved) => {
            setNaming(false);
            if (saved) tray.clear();
          }}
        />
      )}

      <Footer />
    </div>
  );
}

const HEADING_ACTION = "py-1 text-[14px] text-stone-900 underline underline-offset-4 hover:text-accent-hover";

/** Says why the photos under it are here. */
function ResultsHeading({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-b border-stone-200 pb-3">
      <h2 className="text-[14px] text-stone-600">{title}</h2>
      {children}
    </div>
  );
}

function ResultsGrid({
  results,
  columns,
  pickedIds,
  onPick,
}: {
  results: SearchResult[];
  columns: number;
  pickedIds: ReadonlySet<string>;
  onPick: (r: SearchResult) => void;
}) {
  return (
    <div className="flex gap-1.5">
      {distributeToColumns(results, columns).map((col, i) => (
        <div key={i} className="min-w-0 flex-1 flex flex-col gap-1.5">
          {col.map((r) => (
            <SearchResultCard key={r.id} result={r} picked={pickedIds.has(r.id)} onPick={onPick} />
          ))}
        </div>
      ))}
    </div>
  );
}

/** Same shape as cards whose photos have not loaded, so little moves when they arrive. */
function WaitingRows({ columns }: { columns: number }) {
  return (
    <div role="status">
      <span className="sr-only">Finding photos in the galleries that match</span>
      <div aria-hidden className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
        {Array.from({ length: columns * 2 }, (_, i) => (
          <div key={i}>
            <div className="aspect-square animate-pulse bg-stone-100" />
            <div className="py-1.5 text-[12px]">&nbsp;</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** One photo from each matching gallery, then the rest: the first rows show the range. */
const oneFromEachFirst = (found: SearchResult[]) => spreadAcrossGalleries(found, 1);

/** Distribute items into N columns round-robin */
function distributeToColumns<T>(items: T[], colCount: number): T[][] {
  const columns: T[][] = Array.from({ length: colCount }, () => []);
  items.forEach((item, i) => columns[i % colCount].push(item));
  return columns;
}

/**
 * One result. The photo is the pick button (works the same by tap, click and
 * keyboard); the gallery's name under it is the way to the gallery.
 */
function SearchResultCard({
  result,
  picked,
  onPick,
}: {
  result: SearchResult;
  picked: boolean;
  onPick: (r: SearchResult) => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);
  const name = result.parsedName || result.filename || "";
  const from = result.eventName || "your archive";

  return (
    <div>
      <button
        type="button"
        onClick={() => onPick(result)}
        aria-disabled={result.locked}
        aria-pressed={picked}
        aria-label={
          result.locked
            ? `Photo from ${from}. Its gallery has a password, so it can't be shared here.`
            : `${picked ? "Remove" : "Pick"} photo from ${from}`
        }
        title={result.locked ? "This gallery has a password, so its photos can't go on a shared link" : name}
        className={`group relative block w-full overflow-hidden bg-stone-100 ${
          picked ? "ring-[3px] ring-accent" : ""
        } ${result.locked ? "cursor-not-allowed" : ""}`}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          ref={imgRef}
          src={result.thumbnailUrl || result.originalUrl || ""}
          alt={name}
          className={`w-full h-auto object-cover transition-opacity duration-500 ${
            loaded ? (result.locked ? "opacity-50" : "opacity-100") : "opacity-0"
          }`}
          loading="lazy"
          onLoad={() => setLoaded(true)}
          onError={() => {
            if (imgRef.current && result.originalUrl && imgRef.current.src !== result.originalUrl) {
              imgRef.current.src = result.originalUrl;
            }
          }}
        />
        {!loaded && <span className="block aspect-square" />}
        <span
          aria-hidden
          className={`absolute right-1.5 top-1.5 flex h-7 w-7 items-center justify-center rounded-full transition-colors duration-200 ${
            picked ? "bg-accent text-white" : "bg-stone-950/45 text-white group-hover:bg-stone-950/75"
          }`}
        >
          {result.locked ? (
            <Lock className="h-3.5 w-3.5" />
          ) : picked ? (
            <Check className="h-4 w-4" strokeWidth={2.5} />
          ) : (
            <Plus className="h-4 w-4" />
          )}
        </span>
      </button>
      <Link
        href={`/events/${result.eventId}`}
        title={`Open ${from}`}
        className="block truncate py-1.5 text-[12px] text-stone-500 underline-offset-4 hover:text-stone-900 hover:underline"
      >
        {result.eventName || "Open gallery"}
      </Link>
    </div>
  );
}
