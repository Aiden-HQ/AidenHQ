// A credential echoed back by a vendor (a debug endpoint, an error page) never reaches an agent: every string in an
// answer, and every key, has the credential's values replaced.

/** The shortest credential the kernel holds. A shorter value would match ordinary text (and an MCP answer's own field
 *  names), so redacting it would garble answers and keeping it would leave it unredacted: a shorter key is refused where
 *  it is configured, and one stored earlier is not sent. */
const MIN_CREDENTIAL = 8;

/** The values worth hiding among the headers a call was signed with: each whole value and its last word (the token in
 *  `Bearer <token>`; a declared header prefix ends with a space), every one at least MIN_CREDENTIAL long. */
export const secretsOf = (headers: Record<string, string> | undefined, more: (string | undefined)[] = []): string[] =>
  [...more, ...Object.values(headers ?? {}).flatMap((v) => [v, v.split(" ").at(-1) ?? ""])].filter((s): s is string => s !== undefined && s.length >= MIN_CREDENTIAL);

/** Why a key is refused, or undefined when it can be held: its token (the last word, after a pasted `Bearer `) is
 *  what a vendor echoes, so that is what must be long enough to redact. */
export const tooShort = (value: string): string | undefined =>
  (value.split(" ").at(-1) ?? "").length < MIN_CREDENTIAL ? `a key is at least ${MIN_CREDENTIAL} characters: a shorter one could not be kept out of what the vendor answers` : undefined;

/** One text with every secret replaced: as sent, URL-encoded, and JSON-escaped (an undecoded body may escape `/` too). */
export const redactText = (t: string, secrets: readonly string[]): string =>
  secrets.reduce((x, s) => {
    const json = JSON.stringify(s).slice(1, -1);
    return [s, encodeURIComponent(s), json, json.replaceAll("/", "\\/")].reduce((y, form) => y.split(form).join("<redacted>"), x);
  }, t);

/** A decoded answer with every string and key redacted, and a number that is a secret replaced: it stays valid JSON. */
export function redactValue(v: unknown, secrets: readonly string[]): unknown {
  if (!secrets.length) return v;
  if (typeof v === "string") return redactText(v, secrets);
  if (typeof v === "number") return secrets.includes(String(v)) ? "<redacted>" : v;
  if (Array.isArray(v)) return v.map((x) => redactValue(x, secrets));
  if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [redactText(k, secrets), redactValue(x, secrets)]));
  return v;
}
