// The owner-data scrub of a public product issue: one implementation for the kernel (which rewrites a legacy report before the
// reviewer reads it), github-mcp (which files it) and the core GitHub module (which files it in the new core). Two layers: the
// owner's own terms (compile's owner_terms) and classes of data no product issue needs (emails, IPs outside loopback and
// documentation ranges, control-plane and chat ids, credentials). `scrubText` rewrites matches; anything it cannot reach
// (entities, tags, look-alikes) still refuses the whole write.
// No imports: each consumer holds a byte-identical copy (scripts/sync-shared.ts), so no two of them can drift apart.

/** The product-issue tool's field maxima: what its schema files, and what a rewrite may never grow a field past. */
export const REPORT_MAX = { title: 256, body: 20_000, reproduction: 4_000, log: 8_000 } as const;

export const SECRETS: [string, RegExp][] = [
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g],
  ["an API key", /\bsk-[A-Za-z0-9_-]{20,}/g],
  ["a Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ["an AWS key", /\bAKIA[0-9A-Z]{16}\b/g],
  ["a Google key", /\bAIza[0-9A-Za-z_-]{35}/g],
  ["a bot token", /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g],
  ["a JWT", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  // The key is the body under the header, so the whole block goes, to its END or the end.
  ["a private key", /-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----\n?|$)/g],
];
const CLASSES: [string, RegExp][] = [
  ["an email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g],
  // A sentence's full stop may follow (`on 10.0.0.5.`); a further `.digit` means a longer dotted number (a version), not an IP.
  ["an IP address", /(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?!\w|\.\d)/g],
  // Full or compressed (`fe80::1`, `::1`, `2001:db8::`).
  ["an IPv6 address", /(?<![\w:])(?:[0-9a-f]{1,4}(?::[0-9a-f]{0,4}){3,7}|[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6}::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?|::[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})(?![\w:])/gi],
  ["an id (uuid)", /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi],
  ["a Slack id", /\b[UCGWDT]0[A-Z0-9]{7,11}\b/g],
  ["a chat id", /(?<![\w-])-100\d{9,}\b/g],
];
// Product-public values that look like the classes above: documentation addresses, loopback, the product's own backplane.
const ALLOWED = [/@example\.(com|org|net)$/i, /^127\./, /^0\.0\.0\.0$/, /^10\.231\./, /^192\.0\.2\./, /^198\.51\.100\./, /^203\.0\.113\./];
/** Whether a value is product-public (a documentation address, loopback, the product's backplane). */
export const productPublic = (value: string): boolean => ALLOWED.some((a) => a.test(value));
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const REDACTED = "[redacted]";

/** The text as GitHub renders it, for matching: entities decoded, comments, tags and format characters dropped, NFKC folded, Markdown escapes and emphasis removed. */
function rendered(text: string, keepUnderscores = false): string {
  let t = text;
  for (let i = 0; i < 3; i++) // nested entities (a numeric entity inside an entity) decode in a few rounds
    t = t.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));?/gi, (m, d, h, n) => (d ? String.fromCodePoint(Math.min(+d, 0x10ffff)) : h ? String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff)) : (ENTITIES[n.toLowerCase()] ?? m)));
  return t
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/\p{Cf}/gu, "")
    .normalize("NFKC")
    .replace(/\\(?=[!-\/:-@[-`{-~])/g, "")
    .replace(keepUnderscores ? /[*~`]/g : /[*_~`]/g, "");
}

export function scrubProblems(raw: string, terms: readonly string[]): string[] {
  const out = new Set<string>();
  const text = `${raw}\n${rendered(raw)}\n${rendered(raw, true)}`; // an escaped underscore displays literally, so a name with one is matched both ways
  for (const [kind, re] of SECRETS) for (const m of text.matchAll(re)) out.add(`${kind}: ${m[0].slice(0, 4)}…`);
  for (const [kind, re] of CLASSES)
    for (const m of text.matchAll(re)) {
      if (kind === "an IPv6 address" && !/[a-f]/i.test(m[0]) && !m[0].includes("::")) continue; // a time, not an address
      if (!ALLOWED.some((a) => a.test(m[0]))) out.add(`${kind}: ${m[0]}`);
    }
  for (const t of terms) if (new RegExp(`(?<![A-Za-z0-9])${escape(t)}(?![A-Za-z0-9])`, "i").test(text)) out.add(`this instance's own name or host: ${t}`);
  return [...out];
}

export function scrubText(raw: string, terms: readonly string[]): string {
  let text = raw;
  for (const [, re] of SECRETS) text = text.replace(re, REDACTED);
  for (const [kind, re] of CLASSES)
    text = text.replace(re, (m) => (kind === "an IPv6 address" && !/[a-f]/i.test(m) && !m.includes("::")) || ALLOWED.some((a) => a.test(m)) ? m : REDACTED);
  for (const t of terms) text = text.replace(new RegExp(`(?<![A-Za-z0-9])${escape(t)}(?![A-Za-z0-9])`, "gi"), REDACTED);
  return text;
}

/** `text` cut to `max` characters, never leaving half a `[redacted]` marker behind: a rewrite can grow a field past the limit
 *  its schema sets, and a field over that limit is refused at the far end instead of filed. */
export function cutText(text: string, max: number): string {
  const limit = Math.max(1, max);
  if (text.length <= limit) return text;
  let cut = text.slice(0, limit);
  for (let n = Math.min(REDACTED.length - 1, cut.length); n > 0; n--) if (cut.endsWith(REDACTED.slice(0, n))) return cut.slice(0, cut.length - n);
  return cut;
}

/** The product-issue tool's `module` schema: a slug, not prose, so a rewrite of that field must stay a slug. */
const MODULE = /^[a-z][a-z0-9-]{0,63}$/;

/** A module slug that carries an owner term as a whole word is rewritten to a schema-valid stand-in: `[redacted]` would fail
 *  the module schema, so a structured field keeps its format and the report still files. */
export function scrubModule(value: string, terms: readonly string[]): string {
  if (!MODULE.test(value)) return value;
  return terms.some((t) => new RegExp(`(?<![A-Za-z0-9])${escape(t)}(?![A-Za-z0-9])`, "i").test(value)) ? "redacted" : value;
}

/** The owner's own terms minus the product repo's org and GitHub's host (they name the product) and anything too short to
 *  match safely. */
export function ownerTerms(list: readonly string[], upstream: string): string[] {
  const org = (upstream.split("/")[0] ?? "").toLowerCase();
  return [...new Set(list.map((t) => t.trim()).filter((t) => t.length >= 3 && ![org, "github.com", "www.github.com"].includes(t.toLowerCase())))];
}
