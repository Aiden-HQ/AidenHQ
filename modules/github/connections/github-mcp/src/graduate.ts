// github_release_graduate: hand-graduates a distro pre-release when graduate.yml stalled on something other than the candidate (it tests the oldest pending pre-release against latest, so an early failure holds every later release back).
// Checked on GitHub's records, never the caller's words, and again at execution:
//  1. the tag is a published, non-rejected pre-release and the oldest pending one newer than latest;
//  2. its release.yml tag run (named in the notes' `Tested: {"ci_run": …}`) passed at the tag's current commit, `publish` job included;
//  3. the latest completed graduate.yml run since publish failed before the candidate stage: no other release's notes name it, its `reject` job succeeded and opened the "Graduation of <tag> didn't finish" issue naming it, and the candidate isn't marked `graduation: failed` or `graduation: incomplete <run>`.
// Then the release becomes a full release and latest, with a notes line naming the failed run, and what the distro's promote and mirror steps do is done too: the issues it settles are closed and the product repo gets its release (a repeat call finishes whatever is missing).
// A last resort: the default is to fix what broke graduation (the harness, the baseline) and run graduate again; this is for an emergency or when the owner asks.
import { GitHubNeed } from "./client.js";
import { GitHubRefused } from "./github.js";

type Rest = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
// A release name as the kernel's scripts/compiler/release.ts reads it (a package of its own: a copy).
const NAME = /^v?\d{4}\.\d{1,2}(\.\d+){0,2}$/;
const REJECTED = /^graduation: failed\b/m;
const compare = (a: string, b: string) => {
  const v = Number(a.startsWith("v")) - Number(b.startsWith("v"));
  if (v) return v;
  const [x, y] = [a, b].map((s) => s.replace(/^v/, "").split(".").map(Number));
  for (let i = 0; i < 4; i++) { const d = (x![i] ?? 0) - (y![i] ?? 0); if (d) return Math.sign(d); }
  return 0;
};

async function get(rest: Rest, path: string) {
  const r = await rest("GET", path);
  if (r.status !== 200) throw new Error(`GitHub answered ${r.status} for ${path.split("?")[0]}`);
  return r.body;
}

/**
 * The tag's own release run, named in its notes, passed at the tag's current commit and published: the provenance a graduation
 * rests on. Read from GitHub's records, so edited notes alone never stand in for it (a resume checks it again).
 */
async function tested(rest: Rest, repo: string, tag: string, body: string) {
  const ci = /"ci_run"\s*:\s*"https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)"/.exec(body);
  if (!ci || ci[1]!.toLowerCase() !== repo.toLowerCase()) throw new GitHubRefused(`${tag}'s notes name no release run of ${repo}`);
  const tagRun = await get(rest, `/repos/${repo}/actions/runs/${ci[2]}`);
  if (tagRun.path !== ".github/workflows/release.yml" || tagRun.head_branch !== tag || tagRun.status !== "completed" || tagRun.conclusion !== "success") throw new GitHubRefused(`${tag}'s release run ${ci[2]} isn't a passed release.yml run on the tag`);
  // An annotated tag is followed to its commit: that commit is what the run tested.
  let obj = (await get(rest, `/repos/${repo}/git/ref/tags/${tag}`)).object;
  for (let i = 0; obj?.type === "tag" && i < 5; i++) obj = (await get(rest, `/repos/${repo}/git/tags/${obj.sha}`)).object;
  if (obj?.type !== "commit" || obj.sha !== tagRun.head_sha) throw new GitHubRefused(`${tag} no longer points at the commit its release run tested`);
  const tagJobs: any[] = (await get(rest, `/repos/${repo}/actions/runs/${ci[2]}/jobs?per_page=100`)).jobs ?? [];
  if (tagJobs.find((j) => j.name === "publish")?.conclusion !== "success") throw new GitHubRefused(`${tag}'s release run didn't publish`);
}

export async function graduationCheck(rest: Rest, repo: string, tag: string): Promise<{ release: { id: number; body: string }; run: string }> {
  if (!NAME.test(tag)) throw new GitHubRefused(`${tag} isn't a release name ([v]YYYY.MM.DD[.N])`);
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
  await tested(rest, repo, tag, String(rel.body ?? ""));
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

type Product = { repo: string; rest: Rest };
/** Explicit authorization to publish a private distro's notes on a public product repo. */
type Options = { publishNotes?: boolean };
const BY_HAND = /^graduated by hand: (\S+)/m;
const tagOrder = (a: string, b: string) => compare(a, b);
/** The open issues graduation opened that a graduated `tag` settles (the distro's promote step): cuts it couldn't judge, older rejected cuts, this or an older cut's stall. Each is bound to its own tag: a newer candidate's issue stays open for its own graduation. */
const closable = (issues: any[], tag: string) => issues.filter((i) => !i.pull_request && /^github-actions(\[bot\])?$/.test(i.user?.login ?? "") &&
  ((/^Graduation of (\S+) didn't finish$/.test(i.title) && tagOrder(i.title.split(" ")[2], tag) <= 0) || (/^Release (\S+) failed graduation$/.test(i.title) && tagOrder(i.title.split(" ")[1], tag) < 0) ||
    (/^Graduation stalled: \S+ waiting since /.test(i.title) && tagOrder(i.title.split(" ")[2], tag) <= 0)));

async function closeIssues(rest: Rest, repo: string, tag: string, run: string) {
  const issues = await get(rest, `/repos/${repo}/issues?state=open&creator=${encodeURIComponent("github-actions[bot]")}&per_page=100`);
  for (const i of closable(issues, tag)) {
    const c = await rest("POST", `/repos/${repo}/issues/${i.number}/comments`, { body: `${tag} graduated by hand: ${run}` });
    if (c.status !== 201) throw new Error(`GitHub answered ${c.status} commenting on #${i.number}`);
    const r = await rest("PATCH", `/repos/${repo}/issues/${i.number}`, { state: "closed", state_reason: "completed" });
    if (r.status !== 200) throw new Error(`GitHub answered ${r.status} closing #${i.number}`);
  }
}

/**
 * What the product's release will rest on, checked before the distro release is promoted or its issues closed: the tag's kernel
 * from the manifest at the tag, no product tag on another commit, and no private distro notes going to a public product repo.
 */
async function productCheck(rest: Rest, repo: string, tag: string, product: Product, o: Options = {}): Promise<{ kernel: string; page?: string }> {
  // A release already there is success: nothing is written, so nothing needs checking.
  const there = await product.rest("GET", `/repos/${product.repo}/releases/tags/${tag}`);
  if (there.status === 200) return { kernel: "", page: there.body.html_url ?? `${product.repo}@${tag}` };
  if (there.status !== 404) throw new GitHubRefused(`GitHub answered ${there.status} for ${product.repo}'s release ${tag}`);
  const file = JSON.parse(Buffer.from((await get(rest, `/repos/${repo}/contents/releases/${tag}.json?ref=${tag}`)).content, "base64").toString("utf8"));
  const kernel = String(file.kernel ?? "");
  if (!/^[0-9a-f]{40}$/.test(kernel) || file.release !== tag) throw new GitHubRefused(`${tag}.json names no kernel commit for ${tag}`);
  const ref = await product.rest("GET", `/repos/${product.repo}/git/ref/tags/${tag}`);
  if (ref.status === 200) {
    let obj = ref.body.object;
    for (let i = 0; obj?.type === "tag" && i < 5; i++) obj = (await get(product.rest, `/repos/${product.repo}/git/tags/${obj.sha}`)).object;
    if (obj?.sha !== kernel) throw new GitHubRefused(`${product.repo} already has a tag ${tag} on ${String(obj?.sha).slice(0, 12)}, not the release's kernel ${kernel.slice(0, 12)}`);
  } else if (ref.status !== 404) throw new GitHubRefused(`GitHub answered ${ref.status} for ${product.repo}'s tag ${tag}`);
  // The distro's notes are what the product release publishes: a private distro's notes go to a public repo only when asked for.
  const [distro, dest] = await Promise.all([get(rest, `/repos/${repo}`), get(product.rest, `/repos/${product.repo}`)]);
  if (distro.private && !dest.private && !o.publishNotes) throw new GitHubRefused(`${repo} is private and ${product.repo} is public: its release notes would be published to everyone. Pass publish_notes to authorize that, or graduate without the mirror`);
  return { kernel };
}

/** The product repo's release for a graduated `tag` (the distro's mirror step): the tag's kernel commit, the distro release's notes and compare link, latest while it is the distro's latest. Already there is success. */
async function mirror(rest: Rest, repo: string, tag: string, body: string, product: Product, o: Options = {}): Promise<string> {
  const checked = await productCheck(rest, repo, tag, product, o);
  if (checked.page) return checked.page;
  const kernel = checked.kernel;
  // The distro release's body is the notes, the install line, the compare link and its own marks: the product release carries the notes and the compare link.
  const notes = body.split("\n").filter((l) => !/^(Install: `curl |Tested: |graduated by hand: |graduation: )/.test(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
  const latest = (await get(rest, `/repos/${repo}/releases/latest`)).tag_name === tag;
  const r = await product.rest("POST", `/repos/${product.repo}/releases`, { tag_name: tag, name: `AidenHQ ${tag}`, target_commitish: kernel, body: notes, make_latest: String(latest) });
  if (r.status !== 201) throw new Error(`GitHub answered ${r.status} publishing ${product.repo}'s release ${tag}`);
  return r.body.html_url ?? `${product.repo}@${tag}`;
}

/**
 * Everything the distro's graduate workflow does after a passing test, so a hand graduation is never half done: the release is made
 * full and latest, the graduation issues it settles are closed, and the product repo gets its release. Called again on a release this
 * tool already graduated (the latest, with its "graduated by hand" line), it finishes whatever of that is missing.
 */
export async function graduate(rest: Rest, repo: string, tag: string, product: Product, o: Options = {}) {
  if (!product.repo) throw new GitHubRefused("no product repo is configured (settings.product_repo): graduation publishes the product's release too");
  let release: { id: number; body: string };
  let run: string;
  // A release this tool already graduated is found by its own tag, whatever became latest since.
  const there = NAME.test(tag) ? await rest("GET", `/repos/${repo}/releases/tags/${tag}`) : undefined;
  const handRun = there?.status === 200 && there.body.prerelease === false ? BY_HAND.exec(String(there.body.body ?? ""))?.[1] : undefined;
  if (handRun) {
    release = { id: there!.body.id, body: String(there!.body.body) };
    run = handRun;
    // The marker is in editable notes: the tag must still be the one whose release run passed, at the commit it tested.
    await tested(rest, repo, tag, release.body);
    await productCheck(rest, repo, tag, product, o);
  } else {
    ({ release, run } = await graduationCheck(rest, repo, tag));
    await productCheck(rest, repo, tag, product, o);
    const body = `${release.body.trimEnd()}\n\ngraduated by hand: ${run} failed before the candidate stage\n`;
    const r = await rest("PATCH", `/repos/${repo}/releases/${release.id}`, { prerelease: false, make_latest: "true", body });
    if (r.status !== 200) throw new Error(`GitHub answered ${r.status} graduating ${tag}`);
    release = { id: release.id, body };
  }
  try {
    // A repeat call after a newer release took over leaves that release's issues alone.
    if (!handRun || (await get(rest, `/repos/${repo}/releases/latest`)).tag_name === tag) await closeIssues(rest, repo, tag, run);
    const page = await mirror(rest, repo, tag, release.body, product, o);
    return { graduated: tag, repo, because: run, product_release: page };
  } catch (e) {
    if (e instanceof GitHubNeed || e instanceof GitHubRefused) throw e;
    throw new Error(`${tag} is a full release, but finishing it failed: ${(e as Error).message}. Call again to finish what is missing.`);
  }
}
