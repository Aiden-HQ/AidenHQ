// What a public GitHub thread must not carry: a tailnet host, a home path or an address of the instance. One scan for
// every module's public post (the legacy kernel's `instance-details` check, ported): `withoutInstanceDetails` takes the
// details out of text a module posts, and `instanceDetailsIn` is the check that refuses what is left.

type Span = { at: number; text: string };

/** Where the text names the instance, each span trimmed of trailing punctuation. */
function scan(text: string, versions = new Set<string>()): Span[] {
  const found = [
    // An IPv6 address, by shape: eight groups (never a MAC address, six groups, or a clock time), or a compressed form that holds
    // a digit (`2001:db8::1`, `fd12::34`; never a scoped name like `DB::Feed`); loopback (`::1`) is not. A compressed form in
    // brackets (`[fdab::abcd]:443`) is an address whatever its digits.
    ...text.matchAll(/(?<![\w:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}(?::[0-9a-f]{1,4}){1,7}|(?:[0-9a-f]{1,4}:){1,7}:|::(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})(?!\w|:[\w:])/gi),
  ].filter((m) => !/^(?:0{0,4}:){1,7}0{0,3}1$/.test(m[0]) && (/\d/.test(m[0]) || text[(m.index ?? 0) - 1] === "[" || !m[0].includes("::")));
  const rest = [
    // Hosts are the tailnet's MagicDNS names (`*.ts.net`), the only host shape an instance has: a bare short name is ordinary text.
    ...text.matchAll(/\b[\w-]+(?:\.[\w-]+)*\.ts\.net\b/gi),
    // A home path runs to the end of the user's folder name, spaces and non-ASCII letters included.
    ...text.matchAll(/(?<![\w])[A-Za-z]:\\Users\\[^\\\r\n]+(?:\\\S*)?/g),
    ...text.matchAll(/(?<![\w.~])\/(?:home|Users|root)(?![\w-])(?:\/[^\s/]+(?:\/\S*)?)?/g),
    ...[...text.matchAll(/(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?!\w|\.\d)/g)]
      .filter((m) => m[0].split(".").every((o) => Number(o) <= 255))
      .filter((m) => !/^(127\.|0\.0\.0\.0$)/.test(m[0]) && !(versions.has(m[0]) && !addressShaped(text, m.index ?? 0, m[0].length))),
  ];
  return [...found, ...rest].map((m) => ({ at: m.index ?? 0, text: m[0].replace(/[`'"),.\\]+$/, "") })).filter((x) => x.text);
}

export function instanceDetailsIn(text: string, versions = new Set<string>()): string[] {
  return [...new Set(scan(text, versions).map((x) => x.text))];
}

/** Whether a quad is used as an address rather than a number (URL host, host:port, or bare host after a scheme or `@`). */
function addressShaped(text: string, at: number, length: number): boolean {
  const before = text.slice(Math.max(0, at - 8), at);
  const after = text.slice(at + length, at + length + 2);
  return /(?:\/\/|@)$/.test(before) || /^:\d/.test(after);
}

/** Text as GitHub receives it: invisible format and control characters dropped, so none can hide a match. */
const normal = (t: string) => t.replace(/[^\P{Cc}\n\t]|\p{Cf}/gu, "");

/** What a caller's own public text may keep (the product's documentation and backplane addresses). */
type Keep = (found: string) => boolean;

/** The text with instance details removed, each matched span replaced (a version that merely contains an address's digits is left alone), repeated until none is left (a removed host can expose a path), by a marker shorter than any match so no field outgrows its limit. */
export function withoutInstanceDetails(text: string, keep: Keep = () => false): string {
  let out = normal(text);
  for (let i = 0; i < 3; i++) {
    const spans = scan(out).filter((x) => !keep(x.text)).sort((a, b) => b.at - a.at);
    if (!spans.length) break;
    // From the end, so earlier offsets hold; a span inside one already replaced is skipped.
    let floor = out.length;
    for (const x of spans) {
      if (x.at + x.text.length > floor) continue;
      out = `${out.slice(0, x.at)}[x]${out.slice(x.at + x.text.length)}`;
      floor = x.at;
    }
  }
  return out;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** The text as GitHub displays it: entities decoded, comments and tags dropped, Markdown escapes and emphasis removed, so a name split by formatting still reads whole. */
function rendered(text: string): string {
  let t = text;
  for (let i = 0; i < 3; i++) t = t.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));?/gi, (m, d, h, n) => (d ? String.fromCodePoint(Math.min(+d, 0x10ffff)) : h ? String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff)) : (ENTITIES[n.toLowerCase()] ?? m)));
  return t
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .normalize("NFKC")
    .replace(/\\(?=[!-/:-@[-`{-~])/g, "")
    .replace(/[*_~`]/g, "");
}

/** Refuses text that still names the instance, as written or as GitHub displays it (the backstop after `withoutInstanceDetails`); returns the text unchanged. */
export function noInstanceDetails(text: string, what: string, refuse: (why: string) => never, keep: Keep = () => false): string {
  const written = normal(text);
  const left = [...new Set([...instanceDetailsIn(written), ...instanceDetailsIn(rendered(written))])].filter((f) => !keep(f));
  return left.length ? refuse(`instance details in a GitHub ${what}: ${left.slice(0, 8).join(", ")}. A GitHub thread is outside the instance; leave out its hosts, addresses and paths.`) : text;
}
