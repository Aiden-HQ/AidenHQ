import { RepoInput, z, type HostApi } from "@aidenhq/core-sdk";
import { Refused, request, splitRepo, UNTRUSTED } from "./client.ts";
import { discover, discoveryFile, DISCOVERY_FILES } from "./discover.ts";
import { read, write, type Ctx, type Read, type Write } from "./tool.ts";

// Ship's conflict repair on the code host (legacy github `repair` effect). Ship runs its `ship-repair` check (a model token, no
// credential) over the PR's head and its base's tip; what the check kept is untrusted (the repo's generators are the PR's own
// code). `pr_repair_plan` reads what the check needs: the PR, its base's live tip and the generated paths discovered on that
// base. `pr_apply_repair` turns the kept files into one merge commit of the head and that base tip on the PR's branch: the
// kernel makes the merge in its git cache and lays the kept files over it only on generated paths and conflicted paths
// (`codehost.repair_merge`); GitHub then gets that exact tree as a commit with both parents, and the branch moves only from the
// head it names (a fast-forward). Never on a fork's branch. A destructive write gated by its own check (`tools.gated`), made
// at intent and again right before sending: Ship makes it with no agent and no review.

const SHA = /^[0-9a-f]{40}$/;
const sha = z.string().regex(SHA, "a full commit sha");
const repoArg = RepoInput.describe("owner/repo, or the repository's GitHub address");
const number = z.number().int().min(1).max(9_999_999_999);
// A branch name GitHub takes: no spaces, no `..`, no leading `-` or `/`.
const branchArg = z.string().min(1).max(255).regex(/^(?!-|\/)(?!.*\.\.)[^\s~^:?*[\\]+$/, "a branch name");
const Entry = z.strictObject({ path: z.string().min(1).max(4096), mode: z.string().regex(/^[0-7]{6}$/), sha: sha.nullable(), content: z.string().optional() });
const Change = z.strictObject({ path: z.string(), mode: z.string(), sha: sha.nullable() });
// The most new binary files one repair writes: each is its own upload, and a write sends at most ten requests (the tree, the
// commit and the branch move take three). Text travels inside the tree request.
const MAX_BINARY = 7;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
// `ignoreBOM`: a leading byte-order mark stays in the text, so the blob GitHub makes from it is the bytes the kernel hashed.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** A blob's text when GitHub's tree API can carry it as content (UTF-8 with no NUL), else undefined. */
function textOf(b64: string): string | undefined {
  try {
    const t = utf8.decode(Buffer.from(b64, "base64"));
    return t.includes("\0") ? undefined : t;
  } catch {
    // ignore: bytes that aren't UTF-8 go up as a base64 blob
    return undefined;
  }
}

const Pull = z.looseObject({
  state: z.string(),
  title: z.string().nullish(),
  body: z.string().nullish(),
  head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullable() }),
  base: z.looseObject({ ref: z.string() }),
});
const RefAnswer = z.looseObject({ object: z.looseObject({ sha: z.string() }) });
const TreeAnswer = z.looseObject({ tree: z.array(z.looseObject({ path: z.string(), type: z.string(), sha: z.string() })) });
const Blob = z.looseObject({ content: z.string() });
const CommitAnswer = z.looseObject({ tree: z.looseObject({ sha: z.string() }), parents: z.array(z.looseObject({ sha: z.string() })) });
const encodeRef = (b: string) => b.split("/").map(encodeURIComponent).join("/");

async function tipOf(c: Ctx, owner: string, name: string, branch: string): Promise<string> {
  return RefAnswer.parse(await c.gh.get(`/repos/${owner}/${name}/git/ref/heads/${encodeRef(branch)}`)).object.sha;
}

const planInput = z.object({ repo: repoArg, number });
const applyInput = z.object({
  repo: repoArg,
  number,
  head: sha.describe("the PR's head the check repaired"),
  base: sha.describe("the base tip the check merged in"),
  base_ref: branchArg.describe("the PR's base branch"),
  globs: z.array(z.string().min(1).max(300)).max(200).describe("the generated paths of the repair's plan"),
  ci_regenerates: z.boolean().optional().describe("the repo's CI regenerates the generated paths"),
  entries: z.array(Entry).max(100_000).describe("the check's kept entries"),
  // Set by the write's own check: never sent in by a caller.
  branch: branchArg.optional().describe("set by the repair's check"),
  tree: sha.optional().describe("set by the repair's check"),
  base_tree: sha.optional().describe("set by the repair's check"),
  changes: z.array(Change).optional().describe("set by the repair's check"),
  // A blob's bytes ride here only when the check's entries don't carry them (git's own merge of a file made it).
  upload: z.array(z.strictObject({ sha, content: z.string().optional() })).optional().describe("set by the repair's check"),
  message: z.string().max(400).optional().describe("set by the repair's check"),
  for_ci: z.number().int().min(0).optional().describe("set by the repair's check"),
});
type Apply = z.infer<typeof applyInput>;

const Merge = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("noop"), why: z.string() }),
  z.object({ kind: z.literal("refused"), why: z.string() }),
  z.object({ kind: z.literal("ok"), tree: sha, baseTree: sha, changes: z.array(Change), upload: z.array(z.strictObject({ sha, content: z.string() })), forCi: z.number().int().min(0), resolved: z.array(z.string()) }),
]);
const HostRefusal = z.object({ kind: z.literal("refused"), why: z.string() });

/** The kernel's verdict on a module's own write changing `repo`: refused with its words, or nothing. */
async function publishable(ctx: HostApi, repo: string): Promise<void> {
  const r = await ctx.host("codehost.publish_check", { repo });
  const no = HostRefusal.safeParse(r);
  if (no.success) throw new Refused(no.data.why);
  if (!z.object({ ok: z.literal(true) }).safeParse(r).success) throw new Refused(`the publish check for ${repo} gave no answer: nothing was sent`);
}

export const repairReads: Record<string, Read> = {
  pr_repair_plan: read(
    "What Ship's conflict repair check needs for an open pull request: its title and description (`intent`), its head, whether it comes from a fork, its base branch and that branch's live tip (never GitHub's stale `base.sha`), and the plan discovered on that tip (the target branch's own files, never the PR's): generated paths from `.gitattributes` `linguist-generated` and the known lockfiles, the command that regenerates them, and what discovery couldn't settle.",
    planInput,
    async (a, c) => {
      const { owner, name } = splitRepo(a.repo);
      const pr = Pull.parse(await c.gh.get(`/repos/${owner}/${name}/pulls/${a.number}`));
      const base = await tipOf(c, owner, name, pr.base.ref);
      const listed = TreeAnswer.parse(await c.gh.get(`/repos/${owner}/${name}/git/trees/${base}`, { recursive: 1 }));
      const files = listed.tree.filter((e) => e.type === "blob" && discoveryFile(e.path)).slice(0, DISCOVERY_FILES);
      const texts: Record<string, string> = {};
      for (const f of files) texts[f.path] = Buffer.from(Blob.parse(await c.gh.get(`/repos/${owner}/${name}/git/blobs/${f.sha}`)).content, "base64").toString("utf8");
      const d = discover(texts);
      return {
        untrusted: UNTRUSTED,
        state: pr.state,
        // What the PR is for, the model's context when the check resolves a conflict (the author's words: data).
        intent: `${pr.title ?? ""}\n\n${pr.body ?? ""}`.trim(),
        head: pr.head.sha,
        fork: !pr.head.repo || !same(pr.head.repo.full_name, `${owner}/${name}`),
        base_ref: pr.base.ref,
        base,
        globs: d.globs,
        commands: d.commands,
        ambiguous: d.ambiguous,
      };
    },
  ),
};

/** The plan's tree entries over the base's tree, and the uploads binary blobs need first (text rides in the tree). A blob's
 *  bytes come from the check's entries, else from the upload that carries them. */
function treeOf(changes: z.infer<typeof Change>[], upload: { sha: string; content?: string | undefined }[], entries: { sha: string | null; content?: string | undefined }[]): { blobs: { sha: string; b64: string }[]; tree: Record<string, unknown>[] } {
  const content = new Map<string, string>();
  for (const e of entries) if (e.sha && e.content !== undefined) content.set(e.sha, e.content);
  for (const u of upload) if (u.content !== undefined) content.set(u.sha, u.content);
  const up = new Set(upload.map((u) => u.sha));
  const blobs: { sha: string; b64: string }[] = [];
  const tree = changes.map((c) => {
    const type = c.mode === "160000" ? "commit" : "blob";
    const b64 = c.sha && up.has(c.sha) ? content.get(c.sha) : undefined;
    if (c.sha === null || b64 === undefined) return { path: c.path, mode: c.mode, type, sha: c.sha };
    const text = textOf(b64);
    if (text !== undefined) return { path: c.path, mode: c.mode, type, content: text };
    if (!blobs.some((b) => b.sha === c.sha)) blobs.push({ sha: c.sha, b64 });
    return { path: c.path, mode: c.mode, type, sha: c.sha };
  });
  return { blobs, tree };
}

export const repairWrites: Record<string, Write> = {
  pr_apply_repair: write(
    "Ship's conflict repair: write the files Ship's `ship-repair` check kept as one merge commit of the PR's head and its base's tip onto the PR's branch. Only generated paths and the paths git couldn't merge take the check's files; everything else is git's own merge. The branch moves only from the head you name, never on a fork. Refused when the PR moved, was closed or retargeted, merges cleanly (`noop:`), or the check's files reach past those paths.",
    applyInput,
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      if (!a.branch || !a.tree || !a.base_tree || !a.changes || !a.upload || !a.message) throw new Refused("the repair was not checked: ask for it again");
      const { blobs, tree: entries } = treeOf(a.changes, a.upload, a.entries);
      const at = `/repos/${owner}/${name}/git`;
      const requests = [
        ...blobs.map((b) => request("POST", `${at}/blobs`, { content: b.b64, encoding: "base64" })),
        request("POST", `${at}/trees`, { base_tree: a.base_tree, tree: entries }),
        // The commit names the tree the kernel checked, not the tree request's answer: a tree GitHub built otherwise makes no commit.
        request("POST", `${at}/commits`, { message: a.message, tree: a.tree, parents: [a.head, a.base] }),
      ];
      // Only a fast-forward: the new commit's first parent is the head, so a branch that moved past it refuses the move and
      // nothing else changes. (REST keeps the whole write on the repository, where the install's GitHub App may send it.)
      requests.push(request("PATCH", `${at}/refs/heads/${encodeRef(a.branch)}`, { sha: { $ref: `${requests.length - 1}#/sha` }, force: false }));
      return { requests };
    },
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      const repo = `${owner}/${name}`;
      await publishable(ctx, repo);
      const pr = Pull.parse(await gh.get(`/repos/${owner}/${name}/pulls/${a.number}`));
      if (pr.state !== "open") throw new Refused(`scope: ${repo}#${a.number} is ${pr.state}: nothing was changed`);
      if (pr.base.ref !== a.base_ref) throw new Refused(`scope: ${repo}#${a.number}'s base changed to \`${pr.base.ref}\`: nothing was changed`);
      if (pr.head.sha !== a.head) throw new Refused(`head-moved: ${repo}#${a.number} is at \`${pr.head.sha.slice(0, 12)}\`, not \`${a.head.slice(0, 12)}\`: nothing was changed`);
      // A fork's branch is another account's repository: the repair never writes there.
      if (!pr.head.repo || !same(pr.head.repo.full_name, repo)) throw new Refused(`fork: ${repo}#${a.number}'s head is in another repository, where Ship's repair never writes: nothing was changed`);
      const m = Merge.parse(await ctx.host("codehost.repair_merge", { repo, head: a.head, base: a.base, base_ref: a.base_ref, entries: a.entries, globs: a.globs, ci_regenerates: a.ci_regenerates === true }));
      if (m.kind === "noop") throw new Refused(`noop: ${repo}#${a.number} ${m.why}`);
      if (m.kind === "refused") throw new Refused(`refused: ${repo}#${a.number}: ${m.why}`);
      // One copy of each blob's bytes: the entries' own, else the upload's.
      const given = new Set(a.entries.flatMap((e) => (e.sha && e.content !== undefined ? [e.sha] : [])));
      const upload = m.upload.map((u) => (given.has(u.sha) ? { sha: u.sha } : u));
      // The conflicts the check's model resolved are named, so a reviewer sees what this merge decided (cut to the message's room).
      const named = m.resolved.map((p) => p.replace(/[\r\n]/g, "")).join(", ");
      const said = named ? `Conflicts resolved by Ship's repair: ${named.length > 200 ? `${named.slice(0, 200)}…` : named}.` : "Generated files and lockfiles regenerated by Ship's repair.";
      const checked = { ...a, repo, branch: pr.head.ref, tree: m.tree, base_tree: m.baseTree, changes: m.changes, upload, message: `Merge branch '${a.base_ref}' into ${pr.head.ref}\n\n${said}`.slice(0, 400), for_ci: m.forCi };
      if (treeOf(m.changes, upload, a.entries).blobs.length > MAX_BINARY) throw new Refused(`refused: ${repo}#${a.number}: the repair writes more than ${MAX_BINARY} new binary files, more than one write carries: nothing was changed`);
      return checked;
    },
  ),
};

const Proof = z.looseObject({ repo: repoArg, head: sha, base: sha, branch: branchArg.optional(), tree: sha.optional() });
/** A repair whose answer was lost: the branch at a commit of exactly the checked tree on the head and the base is it; still at
 *  the head, it never landed (the move is one fast-forward from the head); anything else is unknown. */
export async function proveRepair(args: unknown, c: Ctx): Promise<{ state: "delivered"; result: unknown } | { state: "failed" | "unknown" }> {
  const a = Proof.safeParse(args);
  if (!a.success || !a.data.branch || !a.data.tree) return { state: "unknown" };
  const { owner, name } = splitRepo(a.data.repo);
  const tip = await tipOf(c, owner, name, a.data.branch);
  if (tip === a.data.head) return { state: "failed" };
  const commit = CommitAnswer.parse(await c.gh.get(`/repos/${owner}/${name}/git/commits/${tip}`));
  const ours = commit.tree.sha === a.data.tree && commit.parents.map((p) => p.sha).join(",") === `${a.data.head},${a.data.base}`;
  return ours ? { state: "delivered", result: { sha: tip } } : { state: "unknown" };
}
