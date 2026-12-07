// The assignee chip that opens the assign picker (AssignPicker.tsx), and the face it shows. Kept apart from the picker so a card can use
// the chip without importing the picker's popover.
import type { Assignee, Card } from "./types";
import { Monogram } from "./ui";
import { Icon } from "./ui/icons";
import { shortName } from "./util";
import "./assign.css";

/** A finished task has no one to hand it to. */
export const assignable = (c: Pick<Card, "status">) => c.status !== "done" && c.status !== "cancelled";

/** The face of an assignee: a monogram for an agent, a dark Y for you. */
export const Person = ({ who, size = 18 }: { who: Pick<Assignee, "kind" | "name">; size?: number }) =>
  who.kind === "me" ? <span className="ap-you" style={{ width: size, height: size, fontSize: Math.round(size * 0.5) }} aria-hidden>Y</span> : <Monogram name={who.name} size={size} />;

/** The chip that opens the picker: the assignee's face and name, with a chevron on hover and focus (always on a phone). */
export function AssignTrigger({ who, open, onOpen, label }: { who: Assignee | undefined; open?: boolean; onOpen: (anchor: HTMLElement) => void; label: string }) {
  if (!who) return null;
  return (
    <button
      type="button"
      className="ap-trigger"
      aria-haspopup="dialog"
      aria-expanded={!!open}
      aria-label={label}
      onClick={(e) => (e.stopPropagation(), onOpen(e.currentTarget))}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <Person who={who} />
      <span className="ap-name">{shortName(who)}</span>
      <i className="ap-chev" aria-hidden><Icon name="chevron" size={12} /></i>
    </button>
  );
}

