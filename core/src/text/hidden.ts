// The bounded vocabulary a stored login is read and searched in: every spelling a page may keep it as, and every piece a
// value wraps a few layers down. The kernel's session check (runtime/box-ops.ts) and the sign-in job's request guard
// (core/image/ui-review/guard.ts, a copy scripts/sync-shared.ts makes) both match against it, so neither has a second list.
// Bounded so a hostile page cannot make the reader walk forever: three layers, and only a piece that is text is compared.

const b64 = (v: string) => [Buffer.from(v).toString("base64"), Buffer.from(v).toString("base64url")].flatMap((x) => [x, x.replace(/=+$/, "")]);

/** Every spelling of one value: as typed, JSON-escaped (once and twice), URL- and form-encoded, Base64 and Base64url (padded and not), and as Basic auth's user:value. */
export function spellings(value: string, user = ""): string[] {
  return [value, JSON.stringify(value).slice(1, -1), JSON.stringify(JSON.stringify(value)).slice(2, -2), encodeURIComponent(value), new URLSearchParams({ v: value }).toString().slice(2), ...b64(value), ...(user ? b64(`${user}:${value}`) : [])];
}

const readable = (b: string) => (b && !/[\x00-\x08\x0e-\x1f]/.test(b) ? [b] : []);
const strings = (j: unknown): string[] => (typeof j === "string" ? [j] : Array.isArray(j) ? j.flatMap(strings) : typeof j === "object" && j !== null ? Object.values(j).flatMap(strings) : []);
const base64ish = (p: string) => /^[A-Za-z0-9+/_-]{2,}={0,2}$/.test(p);

/** `value` and what it wraps a few layers down: percent-decoded, Base64/Base64url (the whole piece or each dotted token part), and every string inside JSON that parses. */
function unwrap(value: string, depth = 0): string[] {
  if (depth > 3) return [value];
  const inner = [
    ...(() => { try { const u = decodeURIComponent(value); return u === value ? [] : [u]; } catch { return []; } })(),
    ...(base64ish(value) ? readable(Buffer.from(value, "base64").toString("utf8")) : []),
    ...value.split(".").filter(base64ish).flatMap((p) => readable(Buffer.from(p, "base64").toString("utf8"))),
    ...(() => { try { return strings(JSON.parse(value)); } catch { return []; } })(),
  ].filter((x) => x !== value);
  return [value, ...inner.flatMap((x) => unwrap(x, depth + 1))];
}

/** Whether `text` keeps one of `hidden`: a piece is a spelling of it whole (any length) or holds one of 4+ characters (a shorter
 * one is everywhere). A piece is the text, each name=value value it is (a query string, a form body) and everything it unwraps to.
 * A decoded `user:password` (Basic auth's credentials) is read too: a short password is matched as the part after the first colon,
 * never as a substring, so it is found without letting unrelated text compose it. */
export function hiddenMatcher(hidden: readonly string[], user = ""): (text: string) => boolean {
  const exact = new Set(hidden.flatMap((v) => spellings(v, user)));
  const forms = hidden.flatMap((v) => spellings(v, user).filter((x) => x.length >= 4));
  const keeps = (piece: string) => unwrap(piece).some((x) => {
    if (exact.has(x) || forms.some((f) => x.includes(f))) return true;
    const colon = x.indexOf(":");
    return colon > 0 && exact.has(x.slice(colon + 1));
  });
  return (text) => [text, ...new URLSearchParams(text).values()].some(keeps);
}
