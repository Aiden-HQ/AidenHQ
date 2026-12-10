// Community PRs (CONTRIBUTING.md): the CLA check and triage comment, the `cla` mode runs in community.yml on pull_request (no write token); `triage` runs in community-triage.yml on workflow_run from the default branch, looks the PR up by head sha and re-fetches it. PR text is untrusted (matched, never echoed or executed). Triage informs the maintainer; it never approves.
import { readFileSync } from "node:fs";

const API = "https://api.github.com";
const MARKER = "<!-- aidenhq-triage -->";
const LABEL = "community";
const TITLE = /^(feat|fix|docs|chore|test|refactor|perf|ci|build|style|revert)(\([a-z0-9][a-z0-9._/-]*\))?!?: \S/;
const GATE = [/^services\/runner\/src\/(tiers|review)\./, /^kernel\//, /^modules\/apps-platform\/gate\//, /^ops\//, /^scripts\/paperclip-setup\.ts$/, /^\.github\//];

interface Pr { number: number; title: string; body?: string | null; user?: { type?: string }; head: { repo?: { full_name?: string } | null } }

const strip = (body?: string | null) => (body ?? "").replace(/<!--[\s\S]*?-->/g, "");

// The CLA box is the signature (CLA.md): ticked in the PR body.
const claTicked = (body?: string | null) => /^\s*[-*]\s*\[[xX]\][^\n]*CLA\.md/m.test(strip(body));

// Maintainers (same-repo branches, write access) and bots sign nothing here.
export const exempt = (pr: Pr, base: string) => pr.user?.type === "Bot" || pr.head.repo?.full_name === base;

export const section = (body: string | null | undefined, name: string) => {
  const m = strip(body).match(new RegExp(`^##\\s+${name}\\s*\\n([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, "mi"));
  return (m?.[1] ?? "").trim();
};

function triageComment({ pr, files }: { pr: Pr; files: string[] }) {
  const body = pr.body ?? "";
  const gate = files.filter((f: string) => GATE.some((re) => re.test(f)));
  const rows = [
    [TITLE.test(pr.title), "Title is a Conventional Commit"],
    [claTicked(body), "CLA box ticked"],
    [section(body, "Origin") !== "", "Origin named (instance and agent, or `human`)"],
    [section(body, "Evidence") !== "", "Evidence given"],
    [section(body, "Why") !== "", "Why given"],
    [gate.length === 0, gate.length ? `Touches gate or CI files (${gate.length}): extra maintainer review` : "Touches no gate or CI files"],
  ];
  return `${MARKER}
**Community PR triage.** This is an automatic checklist, not a review and not an approval. Only the maintainer merges.

${rows.map(([ok, text]) => `- [${ok ? "x" : " "}] ${text}`).join("\n")}

Fork PRs run CI on GitHub-hosted runners. The maintainer reviews this separately; unchecked boxes above are what to fix first.`;
}

async function gh(path: string, token: string | undefined, init: RequestInit = {}) {
  const res = await fetch(`${API}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", ...init.headers } });
  if (!res.ok && res.status !== 404) throw new Error(`${init.method ?? "GET"} ${path}: ${res.status}`);
  return res;
}
const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { "content-type": "application/json" } });

// workflow_run.pull_requests is empty for forks, so find the PRs by the head sha the run tested, and re-fetch each: the event
// payload is never the source of a PR's fields. Only open PRs of this repo whose current head is that sha qualify; two PRs
// can share one (a branch aimed at two bases), so all of them are triaged.
async function findPrs(event: { workflow_run?: { head_sha?: string } }, repo: string, token?: string): Promise<Pr[]> {
  const sha = event.workflow_run?.head_sha;
  if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw new Error("workflow_run.head_sha missing or malformed");
  const found = await gh(`/repos/${repo}/commits/${sha}/pulls?per_page=100`, token);
  if (found.status === 404) return [];
  const prs: Pr[] = [];
  for (const c of await found.json()) {
    const n = Number(c?.number);
    if (!Number.isSafeInteger(n) || n <= 0) continue;
    const fresh = await (await gh(`/repos/${repo}/pulls/${n}`, token)).json();
    if (fresh.state === "open" && fresh.head?.sha === sha && fresh.base?.repo?.full_name === repo) prs.push(fresh);
  }
  return prs;
}

async function main(mode?: string) {
  const token = process.env.GITHUB_TOKEN;
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, "utf8"));
  const repo = event.repository.full_name;
  if (mode === "triage") {
    const prs = await findPrs(event, repo, token);
    if (!prs.length) return console.log("no open pull request at this commit: nothing to do");
    for (const pr of prs) await triage(pr, repo, token);
    return;
  }
  const pr = event.pull_request;
  if (exempt(pr, repo)) return console.log("maintainer or bot PR: nothing to do");

  if (mode === "cla") {
    if (claTicked(pr.body)) return console.log("CLA box ticked");
    console.log("::error::Tick the CLA box in the PR description (you agree to CLA.md), then this check re-runs.");
    process.exit(1);
  }
}

async function triage(pr: Pr, repo: string, token?: string) {
  if (exempt(pr, repo)) return console.log("maintainer or bot PR: nothing to do");
  const files: string[] = [];
  for (let page = 1; ; page++) {
    const batch = await (await gh(`/repos/${repo}/pulls/${pr.number}/files?per_page=100&page=${page}`, token)).json();
    files.push(...batch.map((f: { filename: string }) => f.filename));
    if (batch.length < 100) break;
  }
  if ((await gh(`/repos/${repo}/labels/${LABEL}`, token)).status === 404) {
    await gh(`/repos/${repo}/labels`, token, { method: "POST", ...json({ name: LABEL, color: "0e8a16", description: "A pull request from outside the maintainers" }) });
  }
  await gh(`/repos/${repo}/issues/${pr.number}/labels`, token, { method: "POST", ...json({ labels: [LABEL] }) });

  const text = triageComment({ pr, files });
  const comments = await (await gh(`/repos/${repo}/issues/${pr.number}/comments?per_page=100`, token)).json();
  const mine = comments.find((c: { body?: string; user?: { type?: string } }) => c.body?.startsWith(MARKER) && c.user?.type === "Bot");
  if (mine) await gh(`/repos/${repo}/issues/comments/${mine.id}`, token, { method: "PATCH", ...json({ body: text }) });
  else await gh(`/repos/${repo}/issues/${pr.number}/comments`, token, { method: "POST", ...json({ body: text }) });
  console.log(`labelled ${LABEL} and ${mine ? "updated" : "posted"} the triage comment`);
}

if (process.argv[1] === new URL(import.meta.url).pathname) await main(process.argv[2]);
