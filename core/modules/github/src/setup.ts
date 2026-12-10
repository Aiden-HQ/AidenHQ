import { randomBytes } from "node:crypto";
import { RepoInput, z } from "@aidenhq/core-sdk";
import { checkText, publishable } from "./codehost.ts";
import { Refused, request, splitRepo, type GitHub } from "./client.ts";
import { publicTerms } from "./product.ts";
import { publicText } from "./scrub.ts";
import { read, write, type Read, type Write } from "./tool.ts";

// A module's setup PR on the code host (legacy `github.setup`, `modules/github/service/src/setup.ts`): code review's deepsec sets a
// repository up in a run, and the files it means to be committed go up as ONE pull request. One commit adds the allowlisted files
// the default branch lacks (never overwriting one), off the default head the caller read, on a new `aidenhq/setup-<12 hex>` branch
// made in the same request chain as the PR; an earlier setup PR (open, from such a branch of this repository, still at the head
// the check saw) is closed with its branch. Nothing merges. The check (`args`) runs at intent and again right before sending: a
// default branch that moved since refuses it. Its own check is its gate (`tools.gated`): a module files it with no agent and no review.

const SHA = /^[0-9a-f]{40}$/;
const repoArg = RepoInput.describe("owner/repo, or the repository's GitHub address");
const sha = z.string().regex(SHA, "a full commit sha");
const branchName = z.string().regex(/^[\w./-]{1,255}$/, "a branch name");
const SETUP_PREFIX = "aidenhq/setup-";
const SETUP_BRANCH = /^aidenhq\/setup-[0-9a-f]{12}$/;
/** The paths a setup PR may add: deepsec's files (its .gitignore, config, matchers, package and lockfile, repo summary). */
const ALLOWED = [/^\.deepsec\/(?:\.gitignore|deepsec\.config\.ts|generated-matchers\.ts|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/, /^\.deepsec\/data\/[\w.-]+\/INFO\.md$/];
const MAX_FILES = 8;
/** The most the files may weigh, serialised (one request carries them all). */
const SETUP_BYTES = 800_000;
/** The earlier setup PRs one request closes: its requests (4 for the new PR, 2 for each) stay within ten. */
const MAX_SUPERSEDE = 3;

const input = z.object({
  repo: repoArg,
  files: z.record(z.string(), z.string()).describe("path to text, only the allowed setup paths"),
  title: z.string().min(1).max(256),
  body: z.string().min(1).max(60_000),
  // Set by the write's own check: never sent in by a caller.
  base: branchName.optional().describe("set by the check: the default branch"),
  base_head: sha.optional().describe("set by the check: the default branch's head the files were read against"),
  base_tree: sha.optional().describe("set by the check"),
  branch: branchName.optional().describe("set by the check"),
  ref: z.string().optional().describe("set by the check"),
  message: z.string().max(400).optional().describe("set by the check"),
  supersede: z.array(z.strictObject({ number: z.number().int().min(1), ref: z.string(), head: sha })).max(MAX_SUPERSEDE).optional().describe("set by the check"),
});

const Repo = z.looseObject({ default_branch: z.string().min(1) });
const Branch = z.looseObject({ commit: z.looseObject({ sha, commit: z.looseObject({ tree: z.looseObject({ sha }) }) }) });
const Tree = z.looseObject({ truncated: z.boolean().optional(), tree: z.array(z.looseObject({ path: z.string(), type: z.string() })) });
const Pulls = z.array(z.looseObject({ number: z.number().int(), head: z.looseObject({ ref: z.string(), sha, repo: z.looseObject({ full_name: z.string() }).nullable() }), base: z.looseObject({ ref: z.string() }) }));
/** The repository's open PRs, every page up to a bound (a setup PR past the first hundred is still found). */
async function openPulls(gh: GitHub, owner: string, name: string): Promise<z.infer<typeof Pulls>> {
  const all: z.infer<typeof Pulls> = [];
  for (let page = 1; page <= 10; page++) {
    const got = Pulls.parse(await gh.get(`/repos/${owner}/${name}/pulls`, { state: "open", per_page: 100, page }));
    all.push(...got);
    if (got.length < 100) break;
  }
  return all;
}
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const encode = (b: string) => b.split("/").map(encodeURIComponent).join("/");

export const setupWrites: Record<string, Write> = {
  pr_setup: write(
    "A setup pull request for a module: add the setup files the repository's default branch lacks in one commit on a new aidenhq/setup-<sha> branch and open a PR into the default branch (an earlier setup PR is closed). Only deepsec's `.deepsec/` files are allowed, a file the branch already has is never overwritten, and nothing merges. Files a module's own run made: filed by code review with no agent and no review.",
    input,
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      if (!a.base || !a.base_head || !a.base_tree || !a.branch || !a.ref || !a.message) throw new Refused("the setup was not checked: ask for it again");
      const at = `/repos/${owner}/${name}`;
      const tree = Object.entries(a.files).map(([path, content]) => ({ path, mode: "100644", type: "blob", content }));
      const requests = [
        request("POST", `${at}/git/trees`, { base_tree: a.base_tree, tree }),
        // The commit names the tree the first request made, on exactly the head the check read.
        request("POST", `${at}/git/commits`, { message: a.message, tree: { $ref: "0#/sha" }, parents: [a.base_head] }),
        // The branch is made at that commit (it fails if the name exists), so the PR is open on exactly it.
        request("POST", `${at}/git/refs`, { ref: a.ref, sha: { $ref: "1#/sha" } }),
        request("POST", `${at}/pulls`, { title: a.title, body: a.body, head: a.branch, base: a.base }),
      ];
      for (const p of a.supersede ?? []) {
        requests.push(request("PATCH", `${at}/pulls/${p.number}`, { state: "closed" }));
        requests.push(request("DELETE", `${at}/git/refs/heads/${encode(p.ref)}`));
      }
      return { requests };
    },
    async (a, { gh, ctx }, recheck) => {
      const { owner, name } = splitRepo(a.repo);
      const repo = `${owner}/${name}`;
      const paths = Object.keys(a.files);
      if (!paths.length || paths.length > MAX_FILES) throw new Refused(`files is 1 to ${MAX_FILES} paths`);
      for (const p of paths) if (p.length > 500 || p.split("/").some((x) => /^\.+$/.test(x)) || !ALLOWED.some((re) => re.test(p))) throw new Refused(`${p.slice(0, 200)} isn't an allowed setup path`);
      if (Buffer.byteLength(JSON.stringify(a.files)) > SETUP_BYTES) throw new Refused(`the setup files are at most ${SETUP_BYTES} bytes in all`);
      // The install's publish scope: a repository it doesn't let the fleet change (the instance repo, an unlisted one) gets no setup PR.
      await publishable(ctx, repo);
      await checkText(ctx, repo, { title: a.title, body: a.body });
      // The product repo is public: a file that carries owner data (a host, a path, an address) is not committed there.
      const pub = await publicTerms(ctx);
      if (pub.repo === repo.toLowerCase()) for (const [p, text] of Object.entries(a.files)) if (publicText(text, pub.terms, `setup file ${p}`) !== text) throw new Refused(`${p} carries owner data: it was not sent`);
      const def = Repo.parse(await gh.get(`/repos/${owner}/${name}`)).default_branch;
      const head = Branch.parse(await gh.get(`/repos/${owner}/${name}/branches/${encode(def)}`)).commit;
      // The default branch is the one the caller's check read: moved since, nothing is written.
      if (recheck && (a.base !== def || a.base_head !== head.sha)) throw new Refused(`${a.base ?? "the default branch"} at ${a.base_head ? a.base_head.slice(0, 12) : "an unrecorded head"} is the setup's checked base, but ${def} is now at ${head.sha.slice(0, 12)}: ask again`);
      const listed = Tree.parse(await gh.get(`/repos/${owner}/${name}/git/trees/${head.sha}`, { recursive: 1 }));
      if (listed.truncated) throw new Refused(`${repo}'s tree is too large to check which setup files it lacks`);
      const have = new Set(listed.tree.map((e) => e.path));
      // A path under a directory that is a file there can't be added.
      for (const p of paths) {
        const parts = p.split("/").slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join("/"));
        const blocker = parts.find((d) => listed.tree.some((e) => e.path === d && e.type !== "tree"));
        if (blocker) throw new Refused(`${blocker} is a file on ${def}, so nothing can be added under it`);
      }
      const missing = paths.filter((p) => !have.has(p)).sort();
      if (!missing.length) throw new Refused(`nothing to add: ${def} already has every setup file`);
      const files = Object.fromEntries(missing.map((p) => [p, a.files[p] ?? ""]));
      const open = await openPulls(gh, owner, name);
      const earlier = open
        .filter((p) => p.base.ref === def && SETUP_BRANCH.test(p.head.ref) && p.head.repo !== null && same(p.head.repo.full_name, repo))
        .map((p) => ({ number: p.number, ref: p.head.ref, head: p.head.sha }));
      // Only the PRs the first check saw, still open at the head it saw: anything else changed since and stays.
      const saw = recheck ? earlier.filter((p) => a.supersede?.some((s) => s.number === p.number && s.head === p.head)) : earlier;
      // A new name for each request, kept by its recheck: a branch an earlier failed request left never blocks this one.
      const branch = recheck && a.branch && SETUP_BRANCH.test(a.branch) ? a.branch : `${SETUP_PREFIX}${randomBytes(6).toString("hex")}`;
      return { ...a, files, base: def, base_head: head.sha, base_tree: head.commit.tree.sha, branch, ref: `refs/heads/${branch}`, message: `Add the setup files (${missing.join(", ")})`, supersede: saw.slice(0, MAX_SUPERSEDE) };
    },
  ),
};

const Blob = z.looseObject({ content: z.string(), encoding: z.string() });
const TreeWithSize = z.looseObject({ truncated: z.boolean().optional(), tree: z.array(z.looseObject({ path: z.string(), type: z.string(), sha, size: z.number().optional() })) });
/** The most one setup file may weigh when read back. */
const FILE_MAX = 2_000_000;

export const setupReads: Record<string, Read> = {
  setup_pending: read(
    "The repository's open setup pull request (a branch aidenhq/setup-<12 hex> of this repository, opened by `pr_setup`): its number, branch, tip and the allowed setup files it holds, or `pr: null` when none is open. A setup PR not merged yet is how a module sees what setup is already waiting.",
    z.object({ repo: repoArg }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const repo = `${owner}/${name}`;
      const open = await openPulls(gh, owner, name);
      // Into the default branch only: one retargeted elsewhere is no longer the repository's setup PR.
      const def = Repo.parse(await gh.get(`/repos/${owner}/${name}`)).default_branch;
      const found = open.find((p) => p.base.ref === def && SETUP_BRANCH.test(p.head.ref) && p.head.repo !== null && same(p.head.repo.full_name, repo));
      if (!found) return { pr: null };
      const tip = found.head.sha;
      const listed = TreeWithSize.parse(await gh.get(`/repos/${owner}/${name}/git/trees/${tip}`, { recursive: 1 }));
      const files: Record<string, string> = {};
      for (const e of listed.tree) {
        if (e.type !== "blob" || (e.size ?? 0) > FILE_MAX || !ALLOWED.some((re) => re.test(e.path))) continue;
        const blob = Blob.parse(await gh.get(`/repos/${owner}/${name}/git/blobs/${e.sha}`));
        if (blob.encoding === "base64") files[e.path] = Buffer.from(blob.content, "base64").toString("utf8");
      }
      return { pr: { number: found.number, branch: found.head.ref, tip, files } };
    },
  ),
};
