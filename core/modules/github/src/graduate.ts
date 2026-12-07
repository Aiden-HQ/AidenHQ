import { z, type PlanResult } from "@aidenhq/core-sdk";
import { HttpError, Refused, request, type GitHub } from "./client.ts";

// github_release_graduate: hand-graduates a distro pre-release when graduate.yml stalled on something other than the
// candidate (it tests the oldest pending pre-release against latest, so an early failure holds every later release back).
// Checked on GitHub's records, never the caller's words:
//  1. the tag is a published, non-rejected pre-release and the oldest pending one newer than latest;
//  2. its release.yml tag run (named in the notes' `Tested: {"ci_run": …}`) passed at the tag's current commit, `publish` included;
//  3. the latest completed graduate.yml run since publish failed before the candidate stage: no other release's notes name it,
//     its `reject` job succeeded and opened the "Graduation of <tag> didn't finish" issue naming it.
// Then the plan makes the release full and latest with a notes line naming the failed run, closes the issues it settles and
// publishes the product repo's release. Ported from the legacy github-mcp graduate.ts; a repeat call finishes what is missing.

const MAX_REQUESTS = 10;
const NAME = /^v?\d{4}\.\d{1,2}(\.\d+){0,2}$/;
const REJECTED = /^graduation: failed\b/m;
const BY_HAND = /^graduated by hand: (\S+)/m;
const compare = (a: string, b: string) => {
  const v = Number(a.startsWith("v")) - Number(b.startsWith("v"));
  if (v) return v;
  const [x = [], y = []] = [a, b].map((s) => s.replace(/^v/, "").split(".").map(Number));
  for (let i = 0; i < 4; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
};

const Release = z.object({ id: z.number(), tag_name: z.string(), draft: z.boolean(), prerelease: z.boolean(), body: z.string().nullish(), published_at: z.string().nullish(), created_at: z.string(), html_url: z.string().optional() });
const Run = z.object({ id: z.number(), path: z.string().optional(), head_branch: z.string().nullish(), head_sha: z.string().optional(), status: z.string(), conclusion: z.string().nullable(), created_at: z.string(), html_url: z.string() });
const Jobs = z.object({ jobs: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })) });
const Ref = z.object({ object: z.object({ type: z.string(), sha: z.string() }) });
const RepoInfo = z.object({ default_branch: z.string(), private: z.boolean().optional() });
const Issue = z.object({ number: z.number(), title: z.string(), body: z.string().nullish(), pull_request: z.unknown().optional(), user: z.object({ login: z.string() }).nullish() });

type Out = ReturnType<typeof request>;
const get = <S extends z.ZodType>(gh: GitHub, path: string, schema: S, query?: Record<string, string | number>): Promise<z.infer<S>> => gh.get(path, query).then((b) => schema.parse(b));
const missing = async <T>(f: () => Promise<T>): Promise<T | undefined> => {
  try {
    return await f();
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  }
};

/** The tag's own release run, named in its notes, passed at the tag's current commit and published. */
async function tested(gh: GitHub, repo: string, tag: string, body: string): Promise<void> {
  const ci = /"ci_run"\s*:\s*"https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)"/.exec(body);
  if (!ci || (ci[1] ?? "").toLowerCase() !== repo.toLowerCase()) throw new Refused(`${tag}'s notes name no release run of ${repo}`);
  const tagRun = await get(gh, `/repos/${repo}/actions/runs/${ci[2]}`, Run);
  if (tagRun.path !== ".github/workflows/release.yml" || tagRun.head_branch !== tag || tagRun.status !== "completed" || tagRun.conclusion !== "success") throw new Refused(`${tag}'s release run ${ci[2]} isn't a passed release.yml run on the tag`);
  let obj = (await get(gh, `/repos/${repo}/git/ref/tags/${tag}`, Ref)).object;
  for (let i = 0; obj.type === "tag" && i < 5; i++) obj = (await get(gh, `/repos/${repo}/git/tags/${obj.sha}`, Ref)).object;
  if (obj.type !== "commit" || obj.sha !== tagRun.head_sha) throw new Refused(`${tag} no longer points at the commit its release run tested`);
  const jobs = await get(gh, `/repos/${repo}/actions/runs/${ci[2]}/jobs`, Jobs, { per_page: 100 });
  if (jobs.jobs.find((j) => j.name === "publish")?.conclusion !== "success") throw new Refused(`${tag}'s release run didn't publish`);
}

async function allReleases(gh: GitHub, repo: string): Promise<z.infer<typeof Release>[]> {
  const out: z.infer<typeof Release>[] = [];
  for (let page = 1; page <= 10; page++) {
    const rows = await get(gh, `/repos/${repo}/releases`, z.array(Release), { per_page: 100, page });
    out.push(...rows);
    if (rows.length < 100) break;
  }
  return out;
}

async function graduationCheck(gh: GitHub, repo: string, tag: string): Promise<{ release: { id: number; body: string }; run: string }> {
  if (!NAME.test(tag)) throw new Refused(`${tag} isn't a release name ([v]YYYY.MM.DD[.N])`);
  const releases = await allReleases(gh, repo);
  const latest = await get(gh, `/repos/${repo}/releases/latest`, Release);
  const pending = releases.filter((r) => !r.draft && r.prerelease && NAME.test(r.tag_name) && compare(r.tag_name, latest.tag_name) > 0 && !REJECTED.test(r.body ?? "")).sort((a, b) => compare(a.tag_name, b.tag_name));
  const rel = releases.find((r) => r.tag_name === tag);
  if (!rel || rel.draft || !rel.prerelease) throw new Refused(`${tag} isn't a published pre-release`);
  if (REJECTED.test(rel.body ?? "")) throw new Refused(`${tag} is marked rejected: its own checks failed graduation`);
  if (pending[0]?.tag_name !== tag) throw new Refused(`${tag} isn't the next release graduation tests (${pending[0]?.tag_name ?? "none pending"}, after latest ${latest.tag_name})`);
  await tested(gh, repo, tag, rel.body ?? "");
  const def = (await get(gh, `/repos/${repo}`, RepoInfo)).default_branch;
  // A run still going may yet judge the candidate itself.
  const run = (await get(gh, `/repos/${repo}/actions/workflows/graduate.yml/runs`, z.object({ workflow_runs: z.array(Run) }), { branch: def, per_page: 1 })).workflow_runs[0];
  if (run && run.status !== "completed") throw new Refused(`graduation run ${run.id} is still ${run.status}: wait for its verdict`);
  if (!run || run.conclusion !== "failure") throw new Refused("the latest graduation run didn't fail: there is no stall to settle");
  if (Date.parse(run.created_at) < Date.parse(rel.published_at ?? rel.created_at)) throw new Refused(`the latest graduation run started before ${tag} was published: it never tested it`);
  const jobs = (await get(gh, `/repos/${repo}/actions/runs/${run.id}/jobs`, Jobs, { per_page: 100 })).jobs;
  // Match the whole run URL: run 900 must not match run 9001.
  const names = (text: unknown) => new RegExp(`${run.html_url.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?![\\w/])`).test(String(text ?? ""));
  if (releases.some((r) => r.id !== rel.id && names(r.body))) throw new Refused(`graduation run ${run.id} judged another release, not ${tag}`);
  if ((rel.body ?? "").split("\n").some((l) => l.startsWith("graduation: incomplete ") && names(l))) throw new Refused(`graduation run ${run.id} reached ${tag}'s own stage and never finished: that is the candidate's, so it gets a fix (or is tested again)`);
  // Only the distro's reject job is a verdict: a failed `select` also fails on the candidate's own assets.
  if (jobs.find((j) => j.name === "reject")?.conclusion !== "success") throw new Refused(`graduation run ${run.id} recorded no verdict (its reject job didn't run to success, e.g. selection itself failed): ${tag} stays a pre-release`);
  const issues = await get(gh, `/repos/${repo}/issues`, z.array(Issue), { state: "all", creator: "github-actions[bot]", per_page: 100 });
  const mine = issues.filter((i) => !i.pull_request && i.title === `Graduation of ${tag} didn't finish`);
  if (!mine.some((i) => (i.body ?? "").split("\n").some((l) => l.trim() === `Run: ${run.html_url}`))) {
    throw new Refused(mine.length ? `the "Graduation of ${tag} didn't finish" issue names an earlier run, not ${run.id}: close it, and the next graduation run opens a new one naming itself` : `graduation run ${run.id} opened no "Graduation of ${tag} didn't finish" issue: it isn't shown to have failed before ${tag}'s stage`);
  }
  return { release: { id: rel.id, body: rel.body ?? "" }, run: run.html_url };
}

/** The open issues graduation opened that a graduated `tag` settles. Each is bound to its own tag: a newer candidate's issue stays open. */
const closable = (issues: z.infer<typeof Issue>[], tag: string) =>
  issues.filter((i) => !i.pull_request && /^github-actions(\[bot\])?$/.test(i.user?.login ?? "") &&
    ((/^Graduation of (\S+) didn't finish$/.test(i.title) && compare(i.title.split(" ")[2] ?? "", tag) <= 0) || (/^Release (\S+) failed graduation$/.test(i.title) && compare(i.title.split(" ")[1] ?? "", tag) < 0) ||
      (/^Graduation stalled: \S+ waiting since /.test(i.title) && compare(i.title.split(" ")[2] ?? "", tag) <= 0)));

/** What the product's release rests on, checked before anything is written: the tag's kernel from the manifest at the tag, no product tag on another commit, no private distro notes going to a public repo. */
async function productCheck(gh: GitHub, repo: string, tag: string, product: string, publishNotes: boolean): Promise<{ kernel: string; page?: string }> {
  const there = await missing(() => get(gh, `/repos/${product}/releases/tags/${tag}`, Release));
  if (there) return { kernel: "", page: there.html_url ?? `${product}@${tag}` };
  const file = await get(gh, `/repos/${repo}/contents/releases/${tag}.json`, z.object({ content: z.string() }), { ref: tag });
  const manifest = z.object({ kernel: z.string(), release: z.string() }).parse(JSON.parse(Buffer.from(file.content, "base64").toString("utf8")));
  if (!/^[0-9a-f]{40}$/.test(manifest.kernel) || manifest.release !== tag) throw new Refused(`${tag}.json names no kernel commit for ${tag}`);
  const ref = await missing(() => get(gh, `/repos/${product}/git/ref/tags/${tag}`, Ref));
  if (ref) {
    let obj = ref.object;
    for (let i = 0; obj.type === "tag" && i < 5; i++) obj = (await get(gh, `/repos/${product}/git/tags/${obj.sha}`, Ref)).object;
    if (obj.sha !== manifest.kernel) throw new Refused(`${product} already has a tag ${tag} on ${obj.sha.slice(0, 12)}, not the release's kernel ${manifest.kernel.slice(0, 12)}`);
  }
  const [distro, dest] = await Promise.all([get(gh, `/repos/${repo}`, RepoInfo), get(gh, `/repos/${product}`, RepoInfo)]);
  if (distro.private && !dest.private && !publishNotes) throw new Refused(`${repo} is private and ${product} is public: its release notes would be published to everyone. Pass publish_notes to authorize that, or graduate without the mirror`);
  return { kernel: manifest.kernel };
}

/**
 * Everything the distro's graduate workflow does after a passing test, as one plan: the release made full and latest, the
 * graduation issues it settles closed, and the product repo's release. A release this tool already graduated (the "graduated
 * by hand" line) finishes whatever of that is missing.
 */
export async function graduate(gh: GitHub, repo: string, tag: string, product: string | undefined, publishNotes: boolean): Promise<PlanResult> {
  if (!product) throw new Refused("no product repo is configured (the github_product_repo setting): graduation publishes the product's release too");
  if (!NAME.test(tag)) throw new Refused(`${tag} isn't a release name ([v]YYYY.MM.DD[.N])`);
  const requests: Out[] = [];
  const there = await missing(() => get(gh, `/repos/${repo}/releases/tags/${tag}`, Release));
  const handRun = there && !there.prerelease ? BY_HAND.exec(there.body ?? "")?.[1] : undefined;
  let body: string;
  let run: string;
  if (there && handRun) {
    body = there.body ?? "";
    run = handRun;
    // The marker is in editable notes: the tag must still be the one whose release run passed, at the commit it tested.
    await tested(gh, repo, tag, body);
  } else {
    const checked = await graduationCheck(gh, repo, tag);
    run = checked.run;
    body = `${checked.release.body.trimEnd()}\n\ngraduated by hand: ${run} failed before the candidate stage\n`;
  }
  const mirror = await productCheck(gh, repo, tag, product, publishNotes);
  if (!handRun) requests.push(request("PATCH", `/repos/${repo}/releases/${(await missing(() => get(gh, `/repos/${repo}/releases/tags/${tag}`, Release)))?.id}`, { prerelease: false, make_latest: "true", body }));
  // A repeat call after a newer release took over leaves that release's issues alone.
  const stillLatest = !handRun || (await get(gh, `/repos/${repo}/releases/latest`, Release)).tag_name === tag;
  if (stillLatest) {
    // One write holds at most ten requests: the release and its mirror come first, and the issues it settles are closed as
    // many as fit (a repeat call finishes the rest, as it finishes anything missing).
    const room = Math.max(0, Math.floor((MAX_REQUESTS - requests.length - (mirror.page ? 0 : 1)) / 2));
    for (const i of closable(await get(gh, `/repos/${repo}/issues`, z.array(Issue), { state: "open", creator: "github-actions[bot]", per_page: 100 }), tag).slice(0, room)) {
      requests.push(request("POST", `/repos/${repo}/issues/${i.number}/comments`, { body: `${tag} graduated by hand: ${run}` }), request("PATCH", `/repos/${repo}/issues/${i.number}`, { state: "closed", state_reason: "completed" }));
    }
  }
  if (!mirror.page) {
    // The distro release's body is the notes, the install line, the compare link and its own marks: the product release carries the notes and the compare link.
    const notes = `${body.split("\n").filter((l) => !/^(Install: `curl |Tested: |graduated by hand: |graduation: )/.test(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
    const latest = handRun ? stillLatest : true;
    requests.push(request("POST", `/repos/${product}/releases`, { tag_name: tag, name: `AidenHQ ${tag}`, target_commitish: mirror.kernel, body: notes, make_latest: String(latest) }));
  }
  if (!requests.length) throw new Refused(`${tag} is already graduated and mirrored`);
  return { requests };
}
