import canonicalize from "canonicalize";

/** RFC 8785 (JCS) canonical JSON: the one input of every digest a worker, adapter or the core takes over JSON. */
export function canonicalJson(v: unknown): string {
  const s = canonicalize(v);
  if (s === undefined) throw new Error("canonicalJson: the value has no JSON form");
  return s;
}
