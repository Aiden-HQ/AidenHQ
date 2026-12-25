// The board's one compact row, exactly one line per item: a face or monogram, the text (cut with an ellipsis), and the age
// or a link on the right. The caller's buttons are hidden until the row is hovered or holds focus; then they lie over the
// row's right end, the text fading out under them (no layout shift). A touch screen has no hover: its rows show no buttons
// and a tap opens the row, where every action is. The whole row is the click target (`onOpen`, or `open`: an address to go to); `active` marks the row
// the keyboard is on; `receipt` replaces the text once the row is answered. Shows the first `limit` (3); `more` links to all.
// Tasks' rows are the same row in columns (`cols`): `lead` (the id) and `face` (glyphs) before the text, `meta` (several cells) after it.
import { Button, safeHref } from "./Button";
import { cssVars, closestTo } from "../util.js";

export type DigestItem = {
  id: string;
  /** Before the face (a task's id). */
  lead?: React.ReactNode;
  /** A row of columns, not one line: the layout is the caller's grid (`--cols`). */
  cols?: boolean;
  face?: React.ReactNode;
  text: React.ReactNode;
  /** Plain text of the row, the tooltip of a cut line. */
  title?: string;
  meta?: React.ReactNode;
  link?: { label: string; href: string };
  actions?: React.ReactNode;
  onOpen?: () => void;
  open?: string;
  /** A web address that opens in a new tab (a meeting); the row text is its link. */
  external?: string;
  active?: boolean;
  receipt?: { text: string; onUndo?: () => void } | null;
  i?: number;
};

/** A click on the row opens it, unless it landed on a control inside it. */
const skip = "button, a, input, textarea, select, label, form";

export function DigestRow({ d, draggable, onDragStart }: { d: DigestItem; draggable?: boolean; onDragStart?: React.DragEventHandler<HTMLElement> }) {
  const out = d.external && safeHref(d.external) !== "#" ? d.external : undefined;
  const open = d.onOpen ?? (d.open ? () => void (location.hash = safeHref(d.open!)) : out ? () => void window.open(out, "_blank", "noopener,noreferrer") : undefined);
  return (
    <div
      className={`ui-digest-row${d.cols ? " cols" : ""}${open ? " openable" : ""}${d.active ? " on" : ""}`}
      data-row={d.id}
      draggable={draggable}
      onDragStart={onDragStart}
      style={d.i === undefined ? undefined : (cssVars({ "--i": d.i }))}
      onClick={open && !d.receipt ? (e) => !closestTo(e.target, skip) && open() : undefined}
    >
      {d.lead}
      {d.face}
      {d.receipt ? (
        <span className="ui-digest-text ui-digest-receipt" role="status">
          <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden><path d="m5 12 5 5L20 7" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
          {d.receipt.text}
          {d.receipt.onUndo && <Button variant="quiet" size="sm" onClick={d.receipt.onUndo}>Undo</Button>}
        </span>
      ) : (
        <>
          {d.onOpen ? (
            <button type="button" className="ui-digest-text ui-digest-open" title={d.title} onClick={d.onOpen}>{d.text}</button>
          ) : d.open ? (
            <a className="ui-digest-text ui-digest-open" title={d.title} href={safeHref(d.open)}>{d.text}</a>
          ) : out ? (
            <a className="ui-digest-text ui-digest-open" title={d.title} href={out} target="_blank" rel="noopener noreferrer">{d.text}</a>
          ) : (
            <span className="ui-digest-text" title={d.title}>{d.text}</span>
          )}
          {d.meta && <span className="ui-digest-meta">{d.meta}</span>}
          {d.link && <a href={safeHref(d.link.href)}>{d.link.label}</a>}
          {d.actions && <span className="ui-digest-actions">{d.actions}</span>}
        </>
      )}
    </div>
  );
}

export function DigestList({ items, limit = 3, more }: { items: DigestItem[]; limit?: number; more?: { label: string; href: string } }) {
  return (
    <div className="ui-digest">
      {items.slice(0, limit).map((d) => <DigestRow key={d.id} d={d} />)}
      {more && (
        <a className="ui-digest-more" href={safeHref(more.href)}>
          {more.label} <span aria-hidden>→</span>
        </a>
      )}
    </div>
  );
}
