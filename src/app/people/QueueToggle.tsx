"use client";

import { useCallback, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

/**
 * A /people review queue that can fold away (2026-12-17). Hundreds of
 * "Who is this?" cards pushed everything else down the page; a folded queue
 * keeps its header, count and bulk actions and hides only the cards.
 *
 * Remembered per browser, like the editor sidebar's width. Read at first
 * render: safe because the queues render nothing until their own fetch lands
 * in the browser, so the server's HTML never holds them.
 */
export function useQueueCollapsed(id: string): [boolean, () => void] {
  const key = `pt.people.queue.${id}.collapsed`;
  const [collapsed, setCollapsed] = useState(() => {
    if (typeof window === "undefined") return false;
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  const toggle = useCallback(() => {
    setCollapsed((was) => {
      const next = !was;
      try {
        localStorage.setItem(key, next ? "1" : "0");
      } catch {
        // Private mode or a full quota: the fold still works for this visit.
      }
      return next;
    });
  }, [key]);
  return [collapsed, toggle];
}

/** The queue's heading as its fold control: the label, a chevron, the count. */
export function QueueHeading({
  collapsed,
  onToggle,
  controls,
  children,
}: {
  collapsed: boolean;
  onToggle: () => void;
  /** id of the element the heading shows and hides. */
  controls: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      aria-controls={controls}
      title={collapsed ? "Show these" : "Fold these away"}
      className="label-caps group flex items-baseline text-left transition-colors hover:text-stone-900"
    >
      <ChevronDown
        aria-hidden
        className={`mr-1.5 h-3 w-3 shrink-0 self-center text-stone-400 transition-transform duration-200 group-hover:text-stone-700 ${
          collapsed ? "-rotate-90" : ""
        }`}
      />
      {children}
    </button>
  );
}
