"use client";

import { X } from "lucide-react";
import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Button } from "@/components/ui/button";
import type { PickedPhoto } from "./types";

/**
 * The picked photos, pinned to the bottom of the search page. Their order here
 * is the order on the shared page, so they can be dragged.
 */
export function PicksTray({
  photos,
  editingTitle,
  onRemove,
  onReorder,
  onClear,
  onDone,
}: {
  photos: PickedPhoto[];
  /** Set while changing a link that already exists. */
  editingTitle: string | null;
  onRemove: (id: string) => void;
  onReorder: (photos: PickedPhoto[]) => void;
  onClear: () => void;
  onDone: () => void;
}) {
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    // A hold, so a swipe still scrolls the strip.
    useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const at = (id: unknown) => photos.findIndex((p) => p.id === id);
    onReorder(arrayMove(photos, at(active.id), at(over.id)));
  };

  if (!photos.length && !editingTitle) return null;
  return (
    <section
      aria-label="Picked photos"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-stone-200 bg-white/95 backdrop-blur pb-[env(safe-area-inset-bottom)] shadow-[0_-12px_32px_-20px_rgba(12,10,9,0.35)]"
    >
      <div className="flex flex-col gap-3 px-4 py-3 md:flex-row md:items-center md:gap-6 md:px-16">
        <div className="flex shrink-0 items-baseline justify-between gap-4 md:block">
          <p className="font-editorial text-[20px] leading-tight text-stone-900 tabular-nums">
            {photos.length} {photos.length === 1 ? "photo" : "photos"}
          </p>
          <p className="max-w-[200px] truncate text-[12px] text-stone-500">
            {editingTitle ? `Editing “${editingTitle}”` : "Drag to set the order"}
          </p>
        </div>

        <DndContext id="picks-tray" sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
          <SortableContext items={photos.map((p) => p.id)} strategy={horizontalListSortingStrategy}>
            <ul className="flex min-w-0 flex-1 gap-2 overflow-x-auto py-1">
              {photos.map((p, i) => (
                <TrayPhoto key={p.id} photo={p} index={i} onRemove={onRemove} />
              ))}
            </ul>
          </SortableContext>
        </DndContext>

        <div className="flex shrink-0 items-center gap-2">
          <Button variant="ghost" size="md" onClick={onClear} className="px-3">
            {editingTitle ? "Cancel" : "Clear"}
          </Button>
          <Button size="md" onClick={onDone} disabled={!photos.length} className="flex-1 whitespace-nowrap md:flex-none">
            {editingTitle ? "Save link" : "Create link"}
          </Button>
        </div>
      </div>
    </section>
  );
}

function TrayPhoto({ photo, index, onRemove }: { photo: PickedPhoto; index: number; onRemove: (id: string) => void }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: photo.id });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`relative h-16 w-16 shrink-0 pointer-coarse:h-20 pointer-coarse:w-20 ${isDragging ? "z-10 opacity-80 shadow-lg" : ""}`}
    >
      <div
        {...attributes}
        {...listeners}
        aria-label={`Photo ${index + 1}, from ${photo.eventName || "your archive"}. Press space to move it.`}
        title={photo.eventName}
        className="h-full w-full cursor-grab touch-pan-x overflow-hidden bg-stone-100 active:cursor-grabbing"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={photo.thumbnailUrl} alt="" draggable={false} className="h-full w-full object-cover object-[50%_25%]" />
      </div>
      <button
        type="button"
        onClick={() => onRemove(photo.id)}
        aria-label={`Remove photo ${index + 1}`}
        title="Remove"
        className="absolute right-0 top-0 flex h-6 w-6 items-center justify-center bg-stone-900/75 pointer-coarse:h-8 pointer-coarse:w-8 text-white transition-colors hover:bg-stone-900"
      >
        <X className="h-3.5 w-3.5" strokeWidth={2} />
      </button>
    </li>
  );
}
