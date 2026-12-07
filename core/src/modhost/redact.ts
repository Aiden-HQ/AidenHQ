// A credential echoed back by a vendor (a debug endpoint, an error page) never reaches an agent: every string in an
// answer, and every key, has the credential's values replaced. Values shorter than 8 characters are left alone, since
// they would match ordinary text.

/** The values worth hiding among the headers a call was signed with: each whole value and its last word (the token in
 *  `Bearer <token>`). */
export const secretsOf = (headers: Record<string, string> | undefined, more: (string | undefined)[] = []): string[] =>
  [...more, ...Object.values(headers ?? {}).flatMap((v) => [v, v.split(" ").at(-1) ?? ""])].filter((s): s is string => s !== undefined && s.length >= 8);

/** One text with every secret (and its URL-encoded form) replaced. */
export const redactText = (t: string, secrets: readonly string[]): string => secrets.reduce((x, s) => x.split(s).join("<redacted>").split(encodeURIComponent(s)).join("<redacted>"), t);

/** A decoded answer with every string and key redacted, and a number that is a secret replaced: it stays valid JSON. */
export function redactValue(v: unknown, secrets: readonly string[]): unknown {
  if (!secrets.length) return v;
  if (typeof v === "string") return redactText(v, secrets);
  if (typeof v === "number") return secrets.includes(String(v)) ? "<redacted>" : v;
  if (Array.isArray(v)) return v.map((x) => redactValue(x, secrets));
  if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [redactText(k, secrets), redactValue(x, secrets)]));
  return v;
}
