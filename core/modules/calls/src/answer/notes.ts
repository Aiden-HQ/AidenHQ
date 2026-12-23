import { called, sentences } from "./address.ts";
import { notesOf } from "./words.ts";

// "<name>, pause notes" and "resume notes", decided line by line as the lines are kept, so nothing said in between is.

/** `kept`: the part of the line that is on the record: up to a pause, and from a resume. */
type NotesAsk = { on: boolean; kept: string };

/** `bare`: the same person has just said the name and nothing else. "name": this line is only that. */
export function notesAsk(line: string, name: string, others: string[], bare: boolean): NotesAsk | "name" | undefined {
  const all = sentences(line.replace(/\s+/g, " ").trim());
  const c = called(all.join(" "), name, others);
  if (c && !c.rest) return "name";
  const wish = c ? c.rest : bare ? all.join(" ") : "";
  const on = notesOf(wish);
  if (on === undefined) return undefined;
  if (on) return { on, kept: wish };
  const from = c ? sentences(c.text) : all;
  // "Aiden? Pause notes." asks in its second sentence.
  const asked = c && !called(from[0] ?? "", name, others)?.rest ? 2 : 1;
  return { on, kept: [...all.slice(0, all.length - from.length), ...from.slice(0, asked)].join(" ") };
}
