import { createHmac } from "node:crypto";
import { GitHubRefused } from "./github.js";
import { ownerTerms as termsOf, scrubProblems, scrubText } from "./public-issue-scrub.js";

// The owner-data scrub of a public product issue lives in public-issue-scrub.ts (one copy, shared with the kernel and the core
// GitHub module: scripts/sync-shared.ts). This file adds what only the connector holds: the origin ids and the refusal gate.

export { cutText, productPublic, REPORT_MAX, scrubModule, scrubProblems, scrubText, SECRETS } from "./public-issue-scrub.js";

/** The connector reads its terms from one comma-separated environment setting (compile's `owner_terms`). */
export const ownerTerms = (list: string, upstream: string): string[] => termsOf(list.split(","), upstream);

/** Opaque, stable ids for the instance and agent, keyed by github_origin_key (used for nothing else); throws without a key, so nothing is filed. */
export function originIds(secret: string, agent: string): { instance: string; agent: string } {
  if (secret.length < 16) throw new Error("no origin key (github_origin_key) is mounted, so nothing is filed upstream; the next apply generates it");
  const id = (s: string) => createHmac("sha256", secret).update(s).digest("hex").slice(0, 12);
  return { instance: id("aidenhq-instance"), agent: id(`aidenhq-agent:${agent}`) };
}

/** The one gate for text posted publicly as the owner: scrubText, then scrubProblems on the raw and rendered text; anything left refuses, naming only kinds, never values (logs carry it). */
export function publicText(body: string, terms: string[], what: string): string {
  const text = scrubText(body, terms);
  const left = scrubProblems(text, terms);
  if (left.length) throw new GitHubRefused(`owner data can't go into a public ${what}; take out ${[...new Set(left.map((p) => p.split(":")[0]))].join(", ")} and try again`);
  return text;
}
