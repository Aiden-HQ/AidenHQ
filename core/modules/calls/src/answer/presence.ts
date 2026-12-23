import { plainWords } from "./address.ts";

// Is the owner in the call? Only their own "I'm here" tap proves which participant they are; from then on that participant's `ref` in
// the latest list says it. A name alone proves nothing, and a list that can't be read is empty here: not there.

export type Person = { ref?: string | undefined; name: string };
/** `unsure`: someone has the owner's name, and nothing yet says it is them. */
export type Presence = "there" | "unsure" | "away";

export const idOf = (p: Person): string => p.ref ?? p.name;

/** "Sam" and "Sam Owner" are the same name: the tap is the proof, so a looser match only costs a question to the owner. */
function sameName(a: string, b: string): boolean {
  const [x, y] = [plainWords(a), plainWords(b)];
  return x.length > 0 && y.length > 0 && (x.every((w) => y.includes(w)) || y.every((w) => x.includes(w)));
}

export const named = (people: Person[], owner: string): Person[] => people.filter((p) => sameName(p.name, owner));

export const presence = (people: Person[], owner: string, ref: string | undefined): Presence =>
  ref !== undefined && people.some((p) => p.ref === ref) ? "there" : named(people, owner).length ? "unsure" : "away";
