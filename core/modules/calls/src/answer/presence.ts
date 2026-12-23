import { plainWords } from "./address.ts";

// Is the owner in the call? Only their own "Yes, that's me" tap proves which participant they are; from then on that participant's `ref` in
// the latest list says it, and in later calls the Google account picture they had. A name alone proves nothing, and a list that can't be
// read is empty here: not there.

/** `photo`: the picture of their Google account, which Google serves and no other account has. */
export type Person = { ref?: string | undefined; name: string; photo?: string | undefined };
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

/** How the owner is known: the participant they said they are, and the picture they had then. */
export type Known = { ref?: string | undefined; photo?: string | undefined };
/** The participants known to be the owner: one for each device they are on. */
const theirs = (people: Person[], owner: string, k: Known): Person[] => {
  const pictured = k.photo === undefined ? [] : named(people, owner).filter((p) => p.photo === k.photo);
  return people.filter((p) => (k.ref !== undefined && p.ref === k.ref) || pictured.includes(p));
};

export const presence = (people: Person[], owner: string, k: Known): Presence => (theirs(people, owner, k).length ? "there" : named(people, owner).length ? "unsure" : "away");

/** Whether the owner said it: only where the page ties the words to their device, never by the name. */
export const byOwner = (p: Person, people: Person[], owner: string, k: Known): boolean => p.ref !== undefined && theirs(people, owner, k).some((x) => x.ref === p.ref);
