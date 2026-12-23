import { plainWords } from "./address.ts";

// Is the owner in the call? Only their own "Yes, that's me" tap proves which participant they are; from then on that participant's `ref` in
// the latest list says it. A name alone proves nothing, and a list that can't be read is empty here: not there.

export type Person = { ref?: string | undefined; name: string };
/** `unsure`: someone has the owner's name, and nothing yet says it is them. */
export type Presence = "there" | "unsure" | "away";

export const idOf = (p: Person): string => p.ref ?? p.name;

/**
 * Who may be the owner: those with their exact name, else a looser match ("Sam" for "Sam Owner"), since the tap is the proof and a
 * loose match only costs them a question. A colleague called "Sam" is never taken for a "Sam Owner" who is there too.
 */
export function named(people: Person[], owner: string): Person[] {
  const own = plainWords(owner);
  const words = new Map(people.map((p) => [p, plainWords(p.name)]));
  const like = (is: (theirs: string[]) => boolean) => people.filter((p) => is(words.get(p) ?? []));
  const exact = like((w) => w.length > 0 && w.join(" ") === own.join(" "));
  return exact.length ? exact : like((w) => w.length > 0 && own.length > 0 && (w.every((x) => own.includes(x)) || own.every((x) => w.includes(x))));
}

export const presence = (people: Person[], owner: string, ref: string | undefined): Presence =>
  ref !== undefined && people.some((p) => p.ref === ref) ? "there" : named(people, owner).length ? "unsure" : "away";
