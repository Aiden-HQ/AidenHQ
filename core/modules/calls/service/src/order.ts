// Captions settle late and messages come at once: this tells them in the order they happened, which "pause notes" goes by.
import type { Read } from "./meet/tab.ts";

type Line = Read["lines"][number];
type Message = Read["messages"][number];

export function inOrder(tell: { line(l: Line): void; message(m: Message): void }) {
  /** Lines still being revised. */
  const open = new Set<string>();
  /** Messages, each with the lines that were open when it came: it waits until those settle or go on, 1.5 s at most. */
  let held: { message: Message; behind: Set<string> }[] = [];
  return {
    read(lines: Line[], messages: Message[]): void {
      for (const l of lines) {
        tell.line(l);
        if (l.final) open.delete(l.line);
        else open.add(l.line);
        for (const h of held) h.behind.delete(l.line);
      }
      held.push(...messages.map((message) => ({ message, behind: new Set(open) })));
      for (const h of held) if (h.behind.size === 0) tell.message(h.message);
      held = held.filter((h) => h.behind.size > 0);
    },
    /** The call is over: nothing settles any more. */
    end(): void {
      for (const h of held) tell.message(h.message);
    },
  };
}
