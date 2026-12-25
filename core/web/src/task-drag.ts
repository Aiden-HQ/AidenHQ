// Drag and drop shared by the Board's columns and Mine's list sections: a card carries its id as text/plain, sections share one
// over/gap state machine, and the pointer picks the row to insert before (or the end).
import { useState, type DragEvent, type HTMLAttributes } from "react";
import { closestTo, nodeOf } from "./util";

/** A card drag carries its id as text/plain, for the drop to read. */
export const startCardDrag = (id: string) => (e: DragEvent<HTMLElement>) => {
  e.dataTransfer.setData("text/plain", id);
  e.dataTransfer.effectAllowed = "move";
};

/** Where a dragged card would land among a section's rows: before the first row whose middle is below the pointer, or last (null); `keep` while the pointer is on the marker itself. */
const placeIn = (target: EventTarget | null, section: HTMLElement, y: number, keep: string | null | undefined): string | null | undefined => {
  if (closestTo(target, ".aw-gap")) return keep;
  const rows = [...section.querySelectorAll<HTMLElement>("[data-row]")];
  const below = rows.find((r) => {
    const b = r.getBoundingClientRect();
    return y < b.top + b.height / 2;
  });
  return below?.dataset.row ?? null;
};

type DragTargetProps = Pick<HTMLAttributes<HTMLElement>, "onDragOver" | "onDragLeave" | "onDrop">;

/** Drag-over and insertion-gap feedback for sections that take drops: the Board's columns and Mine's list share one state machine. */
export function useDropTargets(
  onDrop: ((card: string, to: string, at: HTMLElement, before: string | null | undefined) => void) | undefined,
  headerSelector: string,
  options: { canRank: (id: string) => boolean; droppable?: (id: string) => boolean },
) {
  const [over, setOver] = useState<string | null>(null);
  const [gap, setGap] = useState<string | null | undefined>(undefined);
  const target = (id: string): DragTargetProps => {
    if (!onDrop || (options.droppable && !options.droppable(id))) return {};
    return {
      onDragOver: (e) => {
        const section = e.currentTarget;
        const pointer = e.target;
        const y = e.clientY;
        e.preventDefault();
        setOver(id);
        setGap((g) => (options.canRank(id) ? placeIn(pointer, section, y, g) : undefined));
      },
      onDragLeave: (e) => {
        if (!e.currentTarget.contains(nodeOf(e.relatedTarget))) {
          setOver(null);
          setGap(undefined);
        }
      },
      onDrop: (e) => {
        const section = e.currentTarget;
        e.preventDefault();
        setOver(null);
        setGap(undefined);
        onDrop(e.dataTransfer.getData("text/plain"), id, section.querySelector<HTMLElement>(headerSelector)!, options.canRank(id) ? placeIn(e.target, section, e.clientY, gap) : undefined);
      },
    };
  };
  return { over, gap, target };
}
