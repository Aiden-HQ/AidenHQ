import { plainWords } from "./address.ts";

// Is the owner in the call? Only their own "I'm here" tap proves which participant they are; from then on that participant's `ref` in
// the latest list says it. A name alone proves nothing, and a list that can't be read is empty here: not there.

export type Person = { ref?: string | undefined; name: string };
/** `partial`: Meet draws only some of the people it counts, so somebody missing may still be there. */
export type Seen = { people: Person[]; partial: boolean };
/** `unsure`: the owner may be there, and nothing yet says so for certain. */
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

export function presence(seen: Seen, owner: string, ref: string | undefined): Presence {
  if (ref !== undefined && seen.people.some((p) => p.ref === ref)) return "there";
  return seen.partial || named(seen.people, owner).length ? "unsure" : "away";
}
