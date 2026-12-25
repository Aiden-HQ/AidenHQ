// Captions settle late and messages come at once: this tells them in the order they happened, which "pause notes" goes by.
import type { Read } from "./meet/tab.ts";

type Line = Read["lines"][number];
type Message = Read["messages"][number];

/** Time for a short sentence to be finished and settle. Somebody who talks on does not hold a typed question up for longer. */
const HOLD_MS = 3_000;

export function inOrder(tell: { line(l: Line): void; message(m: Message): void }) {
  /** Lines still being revised. */
  const open = new Set<string>();
  /** Messages in the order they came, each with the lines that were open then. */
  const held: { message: Message; behind: Set<string>; until: number }[] = [];
  const closed = (line: string) => {
    open.delete(line);
    for (const h of held) h.behind.delete(line);
  };
  const release = (now: number) => {
    for (let first = held[0]; first && (first.behind.size === 0 || first.until <= now); first = held[0]) {
      held.shift();
      tell.message(first.message);
    }
  };
  return {
    read(lines: Line[], messages: Message[]): void {
      const now = performance.now();
      for (const l of lines) {
        tell.line(l);
        if (!l.final) open.add(l.line);
        else {
          closed(l.line);
          release(now);
        }
      }
      for (const message of messages) held.push({ message, behind: new Set(open), until: now + HOLD_MS });
      release(now);
    },
    /** This line goes on in another one. */
    gone(line: string): void {
      closed(line);
      release(performance.now());
    },
    /** The call is over: nothing settles any more. */
    end: () => release(Number.POSITIVE_INFINITY),
  };
}
