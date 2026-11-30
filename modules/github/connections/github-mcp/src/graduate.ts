// github_release_graduate: hand-graduates a distro pre-release when graduate.yml stalled on something other than the candidate (it tests the oldest pending pre-release against latest, so an early failure holds every later release back).
// Checked on GitHub's records, never the caller's words, and again at execution:
//  1. the tag is a published, non-rejected pre-release and the oldest pending one newer than latest;
//  2. its release.yml tag run (named in the notes' `Tested: {"ci_run": …}`) passed at the tag's current commit, `publish` job included;
//  3. the latest completed graduate.yml run since publish failed before the candidate stage: no other release's notes name it, its `reject` job succeeded and opened the "Graduation of <tag> didn't finish" issue naming it, and the candidate isn't marked `graduation: failed` or `graduation: incomplete <run>`.
// Then the release becomes a full release and latest, with a notes line naming the failed run.
import { GitHubRefused } from "./github.js";

type Rest = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
const NAME = /^\d{4}\.\d{1,2}(\.\d+){0,2}$/;
const REJECTED = /^graduation: failed\b/m;
const compare = (a: string, b: string) => {
  const [x, y] = [a, b].map((s) => s.split(".").map(Number));
  for (let i = 0; i < 4; i++) { const d = (x![i] ?? 0) - (y![i] ?? 0); if (d) return Math.sign(d); }
  return 0;
};

async function get(rest: Rest, path: string) {
  const r = await rest("GET", path);
  if (r.status !== 200) throw new Error(`GitHub answered ${r.status} for ${path.split("?")[0]}`);
  return r.body;
}

export async function graduationCheck(rest: Rest, repo: string, tag: string): Promise<{ release: { id: number; body: string }; run: string }> {
  if (!NAME.test(tag)) throw new GitHubRefused(`${tag} isn't a release name (YYYY.MM.DD[.N])`);
  const releases: any[] = [];
  for (let page = 1; page <= 10; page++) {
    const rows = await get(rest, `/repos/${repo}/releases?per_page=100&page=${page}`);
    releases.push(...rows);
    if (rows.length < 100) break;
  }
  const latest = await get(rest, `/repos/${repo}/releases/latest`);
  const pending = releases.filter((r) => !r.draft && r.prerelease === true && NAME.test(r.tag_name) && compare(r.tag_name, latest.tag_name) > 0 && !REJECTED.test(String(r.body ?? ""))).sort((a, b) => compare(a.tag_name, b.tag_name));
  const rel = releases.find((r) => r.tag_name === tag);
  if (!rel || rel.draft || rel.prerelease !== true) throw new GitHubRefused(`${tag} isn't a published pre-release`);
  if (REJECTED.test(String(rel.body ?? ""))) throw new GitHubRefused(`${tag} is marked rejected: its own checks failed graduation`);
  if (pending[0]?.tag_name !== tag) throw new GitHubRefused(`${tag} isn't the next release graduation tests (${pending[0]?.tag_name ?? "none pending"}, after latest ${latest.tag_name})`);
  const ci = /"ci_run"\s*:\s*"https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)"/.exec(String(rel.body ?? ""));
  if (!ci || ci[1]!.toLowerCase() !== repo.toLowerCase()) throw new GitHubRefused(`${tag}'s notes name no release run of ${repo}`);
  const tagRun = await get(rest, `/repos/${repo}/actions/runs/${ci[2]}`);
  if (tagRun.path !== ".github/workflows/release.yml" || tagRun.head_branch !== tag || tagRun.status !== "completed" || tagRun.conclusion !== "success") throw new GitHubRefused(`${tag}'s release run ${ci[2]} isn't a passed release.yml run on the tag`);
  // An annotated tag is followed to its commit: that commit is what the run tested.
  let obj = (await get(rest, `/repos/${repo}/git/ref/tags/${tag}`)).object;
  for (let i = 0; obj?.type === "tag" && i < 5; i++) obj = (await get(rest, `/repos/${repo}/git/tags/${obj.sha}`)).object;
  if (obj?.type !== "commit" || obj.sha !== tagRun.head_sha) throw new GitHubRefused(`${tag} no longer points at the commit its release run tested`);
  const tagJobs: any[] = (await get(rest, `/repos/${repo}/actions/runs/${ci[2]}/jobs?per_page=100`)).jobs ?? [];
  if (tagJobs.find((j) => j.name === "publish")?.conclusion !== "success") throw new GitHubRefused(`${tag}'s release run didn't publish`);
  const def = (await get(rest, `/repos/${repo}`)).default_branch;
  // A run still going may yet judge the candidate itself.
  const runs: any[] = (await get(rest, `/repos/${repo}/actions/workflows/graduate.yml/runs?branch=${encodeURIComponent(def)}&per_page=1`)).workflow_runs ?? [];
  const run = runs[0];
  if (run && run.status !== "completed") throw new GitHubRefused(`graduation run ${run.id} is still ${run.status}: wait for its verdict`);
  if (!run || run.conclusion !== "failure") throw new GitHubRefused("the latest graduation run didn't fail: there is no stall to settle");
  if (Date.parse(run.created_at) < Date.parse(rel.published_at ?? rel.created_at)) throw new GitHubRefused(`the latest graduation run started before ${tag} was published: it never tested it`);
  const jobs: any[] = (await get(rest, `/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`)).jobs ?? [];
  const job = (n: string) => jobs.find((j) => j.name === n);
  // Match the whole run URL: run 900 must not match run 9001.
  const names = (text: unknown) => new RegExp(`${run.html_url.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?![\\w/])`).test(String(text ?? ""));
  if (releases.some((r) => r.id !== rel.id && names(r.body))) throw new GitHubRefused(`graduation run ${run.id} judged another release, not ${tag}`);
  if (String(rel.body ?? "").split("\n").some((l) => l.startsWith("graduation: incomplete ") && names(l))) throw new GitHubRefused(`graduation run ${run.id} reached ${tag}'s own stage and never finished: that is the candidate's, so it gets a fix (or is tested again)`);
  // Only the distro's reject job is a verdict: a failed `select` also fails on the candidate's own assets.
  if (job("reject")?.conclusion !== "success") throw new GitHubRefused(`graduation run ${run.id} recorded no verdict (its reject job didn't run to success, e.g. selection itself failed): ${tag} stays a pre-release`);
  const issues: any[] = await get(rest, `/repos/${repo}/issues?state=all&creator=${encodeURIComponent("github-actions[bot]")}&per_page=100`);
  const mine = issues.filter((i) => !i.pull_request && i.title === `Graduation of ${tag} didn't finish`);
  if (!mine.some((i) => String(i.body ?? "").split("\n").some((l) => l.trim() === `Run: ${run.html_url}`))) throw new GitHubRefused(mine.length
    ? `the "Graduation of ${tag} didn't finish" issue names an earlier run, not ${run.id}: close it, and the next graduation run opens a new one naming itself`
    : `graduation run ${run.id} opened no "Graduation of ${tag} didn't finish" issue: it isn't shown to have failed before ${tag}'s stage`);
  return { release: { id: rel.id, body: String(rel.body ?? "") }, run: run.html_url };
}

export async function graduate(rest: Rest, repo: string, tag: string) {
  const { release, run } = await graduationCheck(rest, repo, tag);
  const body = `${release.body.trimEnd()}\n\ngraduated by hand: ${run} failed before the candidate stage\n`;
  const r = await rest("PATCH", `/repos/${repo}/releases/${release.id}`, { prerelease: false, make_latest: "true", body });
  if (r.status !== 200) throw new Error(`GitHub answered ${r.status} graduating ${tag}`);
  return { graduated: tag, repo, because: run };
}
