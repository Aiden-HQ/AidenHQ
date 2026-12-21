import { z } from "zod";

const Obj = z.record(z.string(), z.unknown());

/**
 * The repositories a setting's value lists at a JSON pointer (`""` is the whole value): a text names one, an array holds `owner/name`
 * strings or `{ repo }` objects, an object is keyed by `owner/name`. Names as written: the caller checks their shape.
 */
export function reposAt(value: unknown, pointer: string): string[] {
  let at: unknown = value;
  for (const part of pointer.split("/").slice(1)) at = Obj.safeParse(at).data?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  const names = typeof at === "string" ? [at] : Array.isArray(at) ? at.map((e) => (typeof e === "object" && e !== null && "repo" in e ? e.repo : e)) : typeof at === "object" && at !== null ? Object.keys(at) : [];
  return names.filter((r): r is string => typeof r === "string").map((r) => r.trim()).filter(Boolean);
}
