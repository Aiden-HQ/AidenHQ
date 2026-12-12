// Community PRs (CONTRIBUTING.md): the CLA check, run by community.yml on pull_request (no write token). PR text is untrusted
// (matched, never echoed or executed).
import { readFileSync } from "node:fs";

export const TITLE = /^(feat|fix|docs|chore|test|refactor|perf|ci|build|style|revert)(\([a-z0-9][a-z0-9._/-]*\))?!?: \S/;

interface Pr { user?: { type?: string }; body?: string | null; head: { repo?: { full_name?: string } | null } }

const strip = (body?: string | null) => (body ?? "").replace(/<!--[\s\S]*?-->/g, "");

// The CLA box is the signature (CLA.md): ticked in the PR body.
const claTicked = (body?: string | null) => /^\s*[-*]\s*\[[xX]\][^\n]*CLA\.md/m.test(strip(body));

// Maintainers (same-repo branches, write access) and bots sign nothing here.
const exempt = (pr: Pr, base: string) => pr.user?.type === "Bot" || pr.head.repo?.full_name === base;

function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, "utf8"));
  const pr: Pr = event.pull_request;
  if (exempt(pr, event.repository.full_name)) return console.log("maintainer or bot PR: nothing to do");
  if (claTicked(pr.body)) return console.log("CLA box ticked");
  console.log("::error::Tick the CLA box in the PR description (you agree to CLA.md), then this check re-runs.");
  process.exit(1);
}

if (process.argv[1] === new URL(import.meta.url).pathname) main();
