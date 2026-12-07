import { Refused } from "./client.ts";
import { scrubProblems, scrubText } from "./public-issue-scrub.ts";

// The owner-data scrub of a public product issue lives in public-issue-scrub.ts (one copy, shared with the kernel and github-mcp:
// scripts/sync-shared.ts). This file adds the core's own refusal gate.

export { cutText, ownerTerms, productPublic, REPORT_MAX, scrubModule, scrubProblems, scrubText, SECRETS } from "./public-issue-scrub.ts";

/** The one gate for text posted publicly as the owner: scrubText, then scrubProblems on the raw and rendered text; anything left refuses, naming only kinds, never values (logs carry it). */
export function publicText(body: string, terms: string[], what: string): string {
  const text = scrubText(body, terms);
  const left = scrubProblems(text, terms);
  if (left.length) throw new Refused(`owner data can't go into a public ${what}; take out ${[...new Set(left.map((p) => p.split(":")[0]))].join(", ")} and try again`);
  return text;
}
