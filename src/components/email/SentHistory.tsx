"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Clock, X, CircleAlert, Eye } from "lucide-react";
import { cn } from "@/lib/utils";
import { deliveryLabel, isDeliveryStatus, type DeliveryStatus } from "@/lib/email/deliveries";

/**
 * Sharing history: who each gallery email went to, when, and whether it
 * arrived (2026-12-11; per-recipient status since migration 108, plain "Sent"
 * before it). One hook feeds the Share page's list, the composer's
 * "already sent" note and the editor's "Sent · N" link.
 */

export interface Delivery {
  email: string;
  status: DeliveryStatus | "legacy";
  statusAt: string | null;
  detail: string | null;
}

export interface SentEmail {
  id: string;
  subject: string;
  sentAt: string;
  status: string;
  deliveries: Delivery[];
}

/** A row still "sending" after this long will not be settled by the send itself. */
const UNCONFIRMED_AFTER_MS = 10 * 60_000;

export function useSendHistory(eventId: string | undefined) {
  const [sends, setSends] = useState<SentEmail[] | null>(null);
  const [failed, setFailed] = useState(false);

  const reload = useCallback(async () => {
    if (!eventId) return;
    try {
      const res = await fetch(`/api/events/${eventId}/emails`, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { sends?: SentEmail[] };
      setSends((data.sends ?? []).filter((s) => s.status !== "preview"));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [eventId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return useMemo(() => ({ sends, failed, reload }), [sends, failed, reload]);
}

const UNDELIVERED = new Set(["bounced", "suppressed", "failed"]);

/** People who actually got (or may have got) this gallery, and those who didn't. */
export function summarizeSends(sends: SentEmail[]) {
  const reached = new Map<string, { email: string; at: string }>();
  const missed = new Map<string, { email: string; at: string; status: DeliveryStatus }>();
  // Oldest first, so a later successful resend replaces an earlier bounce.
  for (const s of [...sends].reverse()) {
    for (const d of s.deliveries) {
      const key = d.email.trim().toLowerCase();
      if (d.status !== "legacy" && UNDELIVERED.has(d.status)) {
        if (!reached.has(key)) missed.set(key, { email: d.email, at: s.sentAt, status: d.status });
      } else {
        reached.set(key, { email: d.email, at: s.sentAt });
        missed.delete(key);
      }
    }
  }
  const people = new Set([...reached.keys(), ...missed.keys()]);
  return { reached, missed, people: people.size, last: sends[0]?.sentAt ?? null };
}

export function formatSentAt(iso: string, withTime = true): string {
  const d = new Date(iso);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
  });
}

function shownStatus(d: Delivery): DeliveryStatus | "legacy" | "unconfirmed" {
  if (
    d.status === "sending" &&
    d.statusAt &&
    Date.now() - new Date(d.statusAt).getTime() > UNCONFIRMED_AFTER_MS
  ) {
    return "unconfirmed";
  }
  return isDeliveryStatus(d.status) || d.status === "legacy" ? d.status : "legacy";
}

function StatusMark({ d }: { d: Delivery }) {
  const s = shownStatus(d);
  const label = s === "unconfirmed" ? "Unconfirmed" : deliveryLabel(s);
  const tone =
    s === "delivered"
      ? "text-stone-700"
      : s === "bounced" || s === "suppressed" || s === "failed"
        ? "text-red-700"
        : s === "delayed" || s === "complained" || s === "unconfirmed"
          ? "text-amber-700"
          : "text-stone-400";
  const icon =
    s === "delivered" ? (
      <Check size={12} className="text-emerald-600" />
    ) : s === "bounced" || s === "suppressed" || s === "failed" ? (
      <X size={12} />
    ) : s === "complained" ? (
      <CircleAlert size={12} />
    ) : s === "legacy" ? null : (
      <Clock size={12} />
    );
  const title =
    s === "legacy"
      ? "Sent before delivery tracking began on Dec 11, 2026"
      : s === "sent"
        ? "Our email service accepted it; waiting to hear it arrived"
        : s === "unconfirmed"
          ? "We never heard back from the email service about this one"
          : d.statusAt
            ? `${label}, ${formatSentAt(d.statusAt)}`
            : label;
  return (
    <span className={cn("inline-flex items-center gap-1 text-[11px] shrink-0", tone)} title={title}>
      {icon}
      {label}
    </span>
  );
}

function EmailCopyDialog({
  eventId,
  sendId,
  onClose,
}: {
  eventId: string;
  sendId: string;
  onClose: () => void;
}) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let live = true;
    fetch(`/api/events/${eventId}/emails/${sendId}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
      .then((d: { bodyHtml?: string }) => live && setHtml(d.bodyHtml ?? ""))
      .catch(() => live && setError(true));
    return () => {
      live = false;
    };
  }, [eventId, sendId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <>
      <div className="fixed inset-0 z-40 bg-black/30" onClick={onClose} />
      <div
        role="dialog"
        aria-label="The email as sent"
        className="fixed inset-x-4 top-[6vh] bottom-[6vh] z-50 mx-auto flex max-w-2xl flex-col border border-stone-200 bg-white shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-stone-200 px-5 py-3">
          <span className="label-caps">The email as sent</span>
          <button type="button" aria-label="Close" title="Close" onClick={onClose} className="text-stone-400 hover:text-stone-800">
            <X size={16} />
          </button>
        </div>
        {error ? (
          <p className="p-8 text-[13px] text-stone-500">Couldn&apos;t load this email. Try again in a moment.</p>
        ) : html === null ? (
          <p className="p-8 text-[13px] text-stone-400">Loading…</p>
        ) : (
          // The archived HTML is our own rendered email. Sandboxed with no
          // permissions: no scripts, no forms, links do not navigate this page.
          <iframe title="The email as sent" sandbox="" srcDoc={html} className="w-full flex-1 bg-stone-50" />
        )}
      </div>
    </>,
    document.body
  );
}

/** The "Sent" section of the Share page. Renders nothing until there is history. */
export function SentHistory({ eventId, sends }: { eventId: string; sends: SentEmail[] }) {
  const [showAll, setShowAll] = useState(false);
  const [openSend, setOpenSend] = useState<string | null>(null);
  const summary = useMemo(() => summarizeSends(sends), [sends]);
  if (sends.length === 0) return null;

  const visible = showAll ? sends : sends.slice(0, 3);
  const missed = [...summary.missed.values()];

  return (
    <section id="sent" className="scroll-mt-24">
      <div className="editorial-divider mb-6">
        <span className="label-caps shrink-0">
          Sent · {summary.people} {summary.people === 1 ? "person" : "people"}
        </span>
      </div>

      {missed.length > 0 && (
        <p className="mb-4 text-[13px] text-red-700">
          {missed.length === 1
            ? `${missed[0].email} didn't receive this gallery.`
            : `${missed.length} addresses didn't receive this gallery.`}{" "}
          <span className="text-stone-500">Check for a typo and send again below.</span>
        </p>
      )}

      <ol className="divide-y divide-stone-100 border-y border-stone-200">
        {visible.map((s) => (
          <li key={s.id} className="py-4">
            <div className="mb-2 flex items-baseline justify-between gap-4">
              <div className="min-w-0">
                <p className="text-[13px] font-medium text-stone-900">{formatSentAt(s.sentAt)}</p>
                <p className="truncate text-[12px] text-stone-400">{s.subject}</p>
              </div>
              <button
                type="button"
                onClick={() => setOpenSend(s.id)}
                className="inline-flex shrink-0 items-center gap-1 text-[11px] uppercase tracking-[0.15em] text-stone-400 transition-colors hover:text-stone-800"
              >
                <Eye size={12} />
                The email
              </button>
            </div>
            <ul className="space-y-1.5">
              {s.deliveries.map((d) => (
                <li key={d.email} className="flex items-baseline justify-between gap-4">
                  <span className="min-w-0 truncate text-[13px] text-stone-700">{d.email}</span>
                  <StatusMark d={d} />
                </li>
              ))}
              {s.deliveries
                .filter((d) => d.detail && d.status !== "legacy" && UNDELIVERED.has(d.status))
                .map((d) => (
                  <li key={`${d.email}-detail`} className="text-[11px] text-stone-400">
                    {d.email}: {d.detail}
                  </li>
                ))}
            </ul>
          </li>
        ))}
      </ol>

      {sends.length > 3 && (
        <button
          type="button"
          onClick={() => setShowAll((v) => !v)}
          className="mt-3 text-[11px] uppercase tracking-[0.15em] text-stone-400 transition-colors hover:text-stone-800"
        >
          {showAll ? "Show fewer" : `Show all ${sends.length} emails`}
        </button>
      )}

      {openSend && <EmailCopyDialog eventId={eventId} sendId={openSend} onClose={() => setOpenSend(null)} />}
    </section>
  );
}

/**
 * Under the recipients box: who in the typed list already got this gallery,
 * and who it bounced for last time. Matches whole addresses only.
 */
export function AlreadySentNote({ recipients, sends }: { recipients: string; sends: SentEmail[] }) {
  const summary = useMemo(() => summarizeSends(sends), [sends]);
  const typed = recipients
    .split(/[,;\s]+/)
    .map((r) => r.trim().toLowerCase())
    .filter((r) => r.includes("@"));
  const already = typed.flatMap((t) => (summary.reached.has(t) ? [summary.reached.get(t)!] : []));
  const bounced = typed.flatMap((t) => (summary.missed.has(t) ? [summary.missed.get(t)!] : []));
  if (already.length === 0 && bounced.length === 0) return null;
  return (
    <div className="mt-2 space-y-1 text-[12px]">
      {already.map((a) => (
        <p key={`a-${a.email}`} className="text-stone-500">
          Already sent to {a.email} on {formatSentAt(a.at, false)}.
        </p>
      ))}
      {bounced.map((b) => (
        <p key={`b-${b.email}`} className="text-red-700">
          {b.email} {b.status === "suppressed" ? "was blocked" : "bounced"} on {formatSentAt(b.at, false)}. Check the
          spelling.
        </p>
      ))}
    </div>
  );
}
