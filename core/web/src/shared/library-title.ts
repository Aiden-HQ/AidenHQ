// "pr-digest" → "PR digest": sentence case, with the short words people write in capitals (PR, CI, CRM). The kernel has no twin of it.
import { cap } from "../format";

export const titleOf = (name: string) => cap(name.replace(/[-_]/g, " ")).replace(/\b(prs?|ai|ci|crm|cto|ceo|api)\b/gi, (m) => m.toUpperCase());

/** Connections by the names their products go by. One with no tile needs nothing from a person (it signs in with another's credential), so it is named only when nothing else is. */
export const productNames = (names: string[], tiles: { name: string; title: string }[]) => {
  const known = names.flatMap((n) => tiles.find((t) => t.name === n)?.title ?? []);
  return [...new Set(known.length ? known : names.map(titleOf))];
};

export const andList = (words: string[]) => (words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : (words[0] ?? ""));
