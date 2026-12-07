import { noInstanceDetails, withoutInstanceDetails } from "@aidenhq/core-sdk";
import { Refused } from "./client.ts";
import { scrubProblems, scrubText, SECRETS } from "./public-issue-scrub.ts";

// The owner-data scrub of a public product issue lives in public-issue-scrub.ts (one copy, shared with the kernel and github-mcp:
// scripts/sync-shared.ts). This file adds the core's own refusal gate.

export { cutText, ownerTerms, productPublic, REPORT_MAX, scrubModule, scrubProblems, scrubText, SECRETS } from "./public-issue-scrub.ts";

// A public post's credentials: the product issue's list, plus an Authorization header's value (whatever its length), an
// unlabelled bearer value and the core's own token shapes.
const POST_SECRETS: [string, RegExp][] = [
  ...SECRETS,
  // The whole value of an Authorization header, whatever its scheme, to the end of its line or quote.
  ["an authorization value", /(?<=\bAuthorization["']?\s*[:=]\s*["']?)(?!\[redacted\])[^\s"'][^\n"']*/gi],
  ["a bearer value", /\bBearer\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]{16,}/g],
  ["an AidenHQ token", /\bahq[a-z]?_[A-Za-z0-9_.-]{16,}/g],
];

/** Credentials out of any public post, whatever the repository: each one becomes `[redacted]` before it is signed. */
export const withoutSecrets = (text: string): string => POST_SECRETS.reduce((t, [, re]) => t.replace(new RegExp(re.source, re.flags), "[redacted]"), text);

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
// Roughly what GitHub shows: entities decoded (a few rounds, for nested ones), comments, tags, invisible characters and
// Markdown escapes gone (an escaped `_` shows plainly).
const shown = (raw: string): string => {
  let text = raw;
  for (let i = 0; i < 3; i++) text = text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));?/gi, (m, d, h, n) => (d ? String.fromCodePoint(Math.min(+d, 0x10ffff)) : h ? String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff)) : (ENTITIES[String(n).toLowerCase()] ?? m)));
  return shownMarkup(text);
};
const shownMarkup = (text: string): string => text.replace(/<!--[\s\S]*?(?:-->|$)/g, "").replace(/<\/?[a-z][^>]*>/gi, "").replace(/\p{Cf}/gu, "").normalize("NFKC").replace(/\\(?=[!-\/:-@[-`{-~])/g, "");

/** The backstop after `withoutSecrets`: a credential still there (as written or as GitHub shows it) refuses the post. */
export function noSecrets(text: string, what: string): void {
  const seen = `${text}\n${shown(text)}`;
  for (const [kind, re] of POST_SECRETS) if (new RegExp(re.source, re.flags).test(seen)) throw new Refused(`a public ${what} can't carry ${kind}: take it out and try again`);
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
