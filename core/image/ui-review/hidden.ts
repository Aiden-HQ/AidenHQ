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

/**
 * Whether the values, kept in order or in reverse order, spell out one of `hidden` across a few of them: a value gives a prefix,
 * a suffix or its whole text (never a slice out of the middle, so unrelated tokens do not compose a short password), a piece of
 * two or more characters, and unrelated entries between the pieces are skipped. A page may store the second half of a password
 * before the first, so a sequence is read both ways. Bounded by `budget` characters read; a sequence the reader cannot afford
 * answers `true`, so the caller refuses rather than lets an unread one through.
 */
export function reassembles(values: readonly string[], hidden: readonly string[], user = "", budget = 2_000_000): boolean {
  const spent = { left: budget };
  const backwards = [...values].reverse();
  return [...new Set(hidden.flatMap((v) => spellings(v, user)))].some((f) => spelledBy(f, values, spent) || spelledBy(f, backwards, spent) || spent.left <= 0);
}

function spelledBy(f: string, values: readonly string[], spent: { left: number }): boolean {
  let reach = [0];
  for (const v of values) {
    spent.left -= v.length;
    if (spent.left <= 0) return true;
    const next = [...reach];
    for (const p of reach) {
      // A page that split the value across entries writes each entry's piece whole; a piece may also open or close its entry.
      // A slice out of an entry's middle is the per-value check's job, so random token characters cannot compose a password here.
      for (let a = 0; a < v.length; a++) {
        if (v[a] !== f[p]) continue;
        let k = 1;
        while (p + k < f.length && a + k < v.length && f[p + k] === v[a + k]) k++;
        if (!(a === 0 && k === v.length) && !((a === 0 || a + k === v.length) && k >= 2)) continue;
        if (p + k === f.length) return true;
        if (!next.includes(p + k)) next.push(p + k);
      }
    }
    reach = next;
  }
  return reach.includes(f.length);
}
