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

// A secret as a JSON string may spell it: each character as itself or as any escape JSON allows for it (`\"`, `\\`, `\/`,
// `\n` and the other short escapes, `\uXXXX` in either case), so a serializer that escapes only some characters (`/`, `</`,
// `<>&`) is matched too.
const SHORT: Record<string, string> = { '"': '"', "\\": "\\\\", "/": "\\/", "\b": "b", "\f": "f", "\n": "n", "\r": "r", "\t": "t" };
const jsonSpelling = (s: string): RegExp =>
  new RegExp(
    s
      .split("")
      .map((c) => {
        const lit = c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
        const hex = [...c.charCodeAt(0).toString(16).padStart(4, "0")].map((d) => (/[a-f]/.test(d) ? `[${d}${d.toUpperCase()}]` : d)).join("");
        const short = SHORT[c] === undefined ? "" : `|\\\\${SHORT[c]}`;
        return `(?:${lit}${short}|\\\\u${hex})`;
      })
      .join(""),
    "g",
  );

type Cut = (t: string) => string;
// Each secret's patterns are built once per answer, not once per string in it.
const cutter = (secrets: readonly string[]): Cut => {
  // An empty value (a cleared secret) would match everywhere.
  const each = secrets.filter((s) => s !== "").map((s) => ({ url: encodeURIComponent(s), json: jsonSpelling(s) }));
  return (t) => each.reduce((x, { url, json }) => x.split(url).join("<redacted>").replace(json, "<redacted>"), t);
};

/** One text with every secret replaced: as sent, URL-encoded, and in any JSON-escaped spelling (an undecoded body). */
export const redactText = (t: string, secrets: readonly string[]): string => cutter(secrets)(t);

/** A decoded answer with every string and key redacted, and a number that is a secret replaced: it stays valid JSON. */
export function redactValue(v: unknown, secrets: readonly string[]): unknown {
  if (!secrets.some((s) => s !== "")) return v;
  const cut = cutter(secrets);
  const walk = (x: unknown): unknown => {
    if (typeof x === "string") return cut(x);
    if (typeof x === "number") return secrets.includes(String(x)) ? "<redacted>" : x;
    if (Array.isArray(x)) return x.map(walk);
    if (typeof x === "object" && x !== null) return Object.fromEntries(Object.entries(x).map(([k, y]) => [cut(k), walk(y)]));
    return x;
  };
  return walk(v);
}

/** An answer's text as the vendor sent it: a JSON body is redacted as a value (a number that is a secret included) and
 *  stays JSON; any other text, or JSON that held no secret once decoded, is redacted as text. */
export function redactBody(t: string, secrets: readonly string[]): string {
  if (!secrets.some((s) => s !== "")) return t;
  let v: unknown;
  try {
    v = JSON.parse(t);
  } catch {
    return redactText(t, secrets);
  }
  const out = JSON.stringify(redactValue(v, secrets));
  return out === JSON.stringify(v) ? redactText(t, secrets) : out;
}
