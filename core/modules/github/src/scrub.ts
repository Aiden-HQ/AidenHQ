import { noInstanceDetails, withoutInstanceDetails } from "@aidenhq/core-sdk";
import { Refused } from "./client.ts";

// The owner-data scrub (ported from the legacy service): a public issue or comment carries nothing naming the owner, their
// hosts or accounts. Two layers: the owner's own terms (owner_name, owner_email and the github_owner_terms setting) and classes of data no product issue needs (emails, IPs outside loopback/documentation/backplane ranges, control-plane and chat ids, credentials).
// scrubText rewrites matches; anything it can't reach (entities, tags, look-alikes) still refuses the whole write.

export const SECRETS: [string, RegExp][] = [
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g],
  ["an API key", /\bsk-[A-Za-z0-9_-]{20,}/g],
  ["a Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ["an AWS key", /\bAKIA[0-9A-Z]{16}\b/g],
  ["a Google key", /\bAIza[0-9A-Za-z_-]{35}/g],
  ["a bot token", /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g],
  ["a JWT", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ["an AidenHQ token", /\bahq[a-z]?_[A-Za-z0-9_.-]{16,}/g],
  // A value an Authorization header names, whatever its length; an unlabelled bearer value only by the scheme's own word.
  ["an authorization value", /(?<=\bAuthorization["']?\s*[:=]\s*["']?)(?!\[redacted\])(?:(?:Bearer|Basic|Token)\s+)?[^\s"'\]]+/gi],
  ["a bearer value", /\bBearer\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]{16,}/g],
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

/** The text as GitHub renders it, for matching: entities decoded, comments, tags and format characters dropped, NFKC folded, Markdown escapes and emphasis removed. */
export function rendered(text: string, keepUnderscores = false): string {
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

export function scrubProblems(raw: string, terms: string[]): string[] {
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

export function scrubText(raw: string, terms: string[]): string {
  let text = raw;
  for (const [, re] of SECRETS) text = text.replace(re, "[redacted]");
  for (const [kind, re] of CLASSES)
    text = text.replace(re, (m) => (kind === "an IPv6 address" && !/[a-f]/i.test(m) && !m.includes("::")) || ALLOWED.some((a) => a.test(m)) ? m : "[redacted]");
  for (const t of terms) text = text.replace(new RegExp(`(?<![A-Za-z0-9])${escape(t)}(?![A-Za-z0-9])`, "gi"), "[redacted]");
  return text;
}

/** The owner's own terms minus the product repo's org and GitHub's host (they name the product) and anything too short to
 *  match safely. */
export function ownerTerms(list: readonly string[], upstream: string): string[] {
  const org = (upstream.split("/")[0] ?? "").toLowerCase();
  return [...new Set(list.map((t) => t.trim()).filter((t) => t.length >= 3 && ![org, "github.com", "www.github.com"].includes(t.toLowerCase())))];
}

/** Credentials out of any public post, whatever the repository: each one becomes `[redacted]` before it is signed. */
const withoutSecrets = (text: string): string => SECRETS.reduce((t, [, re]) => t.replace(new RegExp(re.source, re.flags), "[redacted]"), text);

/** The backstop after `withoutSecrets`: a credential still there (as written or as GitHub renders it) refuses the post. */
function noSecrets(text: string, what: string): void {
  // As written and as GitHub renders it, with and without Markdown's underscores (an escaped `_` displays literally).
  const seen = `${text}\n${rendered(text)}\n${rendered(text, true)}`;
  for (const [kind, re] of SECRETS) if (new RegExp(re.source, re.flags).test(seen)) throw new Refused(`a public ${what} can't carry ${kind}: take it out and try again`);
}

/** The one gate for text posted publicly as the owner: scrubText, then scrubProblems on the raw and rendered text; anything left refuses, naming only kinds, never values (logs carry it). */
export function publicText(body: string, terms: string[], what: string): string {
  const text = scrubText(body, terms);
  const left = scrubProblems(text, terms);
  if (left.length) throw new Refused(`owner data can't go into a public ${what}; take out ${[...new Set(left.map((p) => p.split(":")[0]))].join(", ")} and try again`);
  return text;
}

/** A public post's text before it is signed: the instance's details and any credential taken out. */
export const cleaned = (text: string): string => withoutSecrets(withoutInstanceDetails(text));

/** The plan's backstop for a public post's text: any instance detail or credential still there refuses it. */
export function outside(text: string, what: string): void {
  noInstanceDetails(text, what, (why: string): never => {
    throw new Refused(why);
  });
  noSecrets(text, what);
}
