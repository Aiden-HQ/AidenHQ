import { plainWords } from "./address.ts";

// Is the owner in the call? Someone with their name is there now, and they tapped "I'm here" during this stay. A name alone proves
// nothing, and a list that can't be read means not there.

export type Person = { ref?: string | undefined; name: string };
/** `id`: this stay, which a tap must name. `named`: everyone in the call under the owner's name. `asked`: when "Are you on this call?" went out for this stay. */
export type Stay = { id: number; named: string[]; here: boolean; asked?: number | undefined };
export type Presence = "there" | "unsure" | "away";

export const idOf = (p: Person): string => p.ref ?? p.name;

/** "Sam" and "Sam Owner" are the same name: the tap is the proof, so a looser match costs at most one question to the owner. */
function sameName(a: string, b: string): boolean {
  const [x, y] = [plainWords(a), plainWords(b)];
  return x.length > 0 && y.length > 0 && (x.every((w) => y.includes(w)) || y.every((w) => x.includes(w)));
}

/** The stay after the list of people changed. Any one of that name leaving ends it, as nobody can tell which of them was the owner. */
export function stayed(stay: Stay, people: Person[] | null, owner: string): Stay {
  const named = (people ?? []).filter((p) => sameName(p.name, owner)).map(idOf);
  const left = [...named];
  const allStill = stay.named.every((id) => {
    const i = left.indexOf(id);
    if (i >= 0) left.splice(i, 1);
    return i >= 0;
  });
  if (!allStill || !stay.named.length) return { id: stay.id + 1, named, here: false };
  return { ...stay, named, asked: left.length ? undefined : stay.asked };
}

export const presence = (stay: Stay): Presence => (!stay.named.length ? "away" : stay.here ? "there" : "unsure");
