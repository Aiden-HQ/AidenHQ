// Community PRs (CONTRIBUTING.md): the CLA check and triage comment, the `cla` mode runs in community.yml on pull_request (no write token); `triage` runs in community-triage.yml from the default branch on a schedule and after each community run, and reconciles every open community PR from the API (the event is never read). PR text is untrusted (matched, never echoed or executed). Triage informs the maintainer; it never approves.
import { readFileSync } from "node:fs";

const API = "https://api.github.com";
const MARKER = "<!-- aidenhq-triage -->";
const LABEL = "community";
const TITLE = /^(feat|fix|docs|chore|test|refactor|perf|ci|build|style|revert)(\([a-z0-9][a-z0-9._/-]*\))?!?: \S/;
const GATE = [/^services\/runner\/src\/(tiers|review)\./, /^kernel\//, /^modules\/apps-platform\/gate\//, /^ops\//, /^scripts\/paperclip-setup\.ts$/, /^\.github\//];

interface Pr { number: number; updated_at?: string; labels?: { name?: string }[]; title: string; body?: string | null; user?: { type?: string }; head: { repo?: { full_name?: string } | null } }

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

// A sweep touches only PRs that have no label yet (a run missed them) or changed since the last sweep window, so a long list of
// settled PRs costs one request per page, not three per PR. The label is added last, so it means the checklist was posted.
const WINDOW_MS = 30 * 60 * 1000;
const due = (pr: Pr) => !pr.labels?.some((l) => l.name === LABEL) || Date.now() - Date.parse(pr.updated_at ?? "") < WINDOW_MS || !pr.updated_at;

// Triage reconciles every open community PR from the API; the event payload (a workflow_run or a schedule) only wakes it and
// is never read, so a PR cannot hide from triage by editing the CLA workflow, and no commit-to-PR association is needed.
async function main(mode?: string) {
  const token = process.env.GITHUB_TOKEN;
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, "utf8"));
  const repo = event.repository.full_name;
  if (mode === "triage") {
    let failed = 0;
    for (let page = 1; ; page++) {
      const batch: Pr[] = await (await gh(`/repos/${repo}/pulls?state=open&per_page=100&page=${page}`, token)).json();
      for (const pr of batch) {
        if (!Number.isSafeInteger(pr.number) || pr.number <= 0 || !due(pr)) continue;
        try {
          await triage(pr, repo, token);
        } catch (e) {
          failed++;
          console.log(`::error::triage of #${pr.number} failed: ${e instanceof Error ? e.message : "unknown"}`);
        }
      }
      if (batch.length < 100) break;
    }
    if (failed) process.exit(1);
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
  if (exempt(pr, repo)) return;
  const files: string[] = [];
  for (let page = 1; ; page++) {
    const batch = await (await gh(`/repos/${repo}/pulls/${pr.number}/files?per_page=100&page=${page}`, token)).json();
    if (!Array.isArray(batch)) throw new Error(`files of #${pr.number} unavailable`);
    files.push(...batch.map((f: { filename: string }) => f.filename));
    if (batch.length < 100) break;
  }
  if ((await gh(`/repos/${repo}/labels/${LABEL}`, token)).status === 404) {
    await gh(`/repos/${repo}/labels`, token, { method: "POST", ...json({ name: LABEL, color: "0e8a16", description: "A pull request from outside the maintainers" }) });
  }

  const text = triageComment({ pr, files });
  let mine: { id: number; body?: string } | undefined;
  for (let page = 1; !mine; page++) {
    const comments = await (await gh(`/repos/${repo}/issues/${pr.number}/comments?per_page=100&page=${page}`, token)).json();
    mine = comments.find((c: { body?: string; user?: { type?: string } }) => c.body?.startsWith(MARKER) && c.user?.type === "Bot");
    if (comments.length < 100) break;
  }
  if (mine?.body !== text) {
    if (mine) await gh(`/repos/${repo}/issues/comments/${mine.id}`, token, { method: "PATCH", ...json({ body: text }) });
    else await gh(`/repos/${repo}/issues/${pr.number}/comments`, token, { method: "POST", ...json({ body: text }) });
  }
  if (!pr.labels?.some((l) => l.name === LABEL)) await gh(`/repos/${repo}/issues/${pr.number}/labels`, token, { method: "POST", ...json({ labels: [LABEL] }) });
  console.log(`labelled ${LABEL} and ${mine ? "updated" : "posted"} the triage comment`);
}

if (process.argv[1] === new URL(import.meta.url).pathname) await main(process.argv[2]);
