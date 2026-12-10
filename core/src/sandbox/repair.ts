import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// A conflict repair's merge, made in the kernel's git cache (legacy github `repairPr`): git's own merge of a PR's head with
// its base, with the files a repair check kept laid over it. The check box ran the repo's generators, which are the PR's own
// code, and a model resolved its text conflicts, so what it kept is untrusted: its files are taken only on generated paths
// (`globs`) and on paths git couldn't merge, as regular files or symlinks, never under `.github/` unless they are the base's
// own, and every conflict must end on such a path. The PR's CI and code review judge the head it makes. The answer is the tree that merge commit holds and how it differs from the base's tree, which the code host
// writes onto the PR's branch.

// The lockfiles a package manager rewrites: taken only where git couldn't merge them, even when a glob names them.
export const REPAIR_LOCKS = ["bun.lock", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "go.sum", "Cargo.lock", "poetry.lock", "uv.lock"];

/** A glob as the repair's plan writes it: `*` within a folder, `**` across folders, `**\/` any folders or none. A leading `!`
 *  is an exclusion (see `generatedPath`). */
export const globRe = (glob: string) =>
  new RegExp(`^${glob.split("**/").map((part) => part.split("**").map((p) => p.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*")).join("(?:.*/)?")}$`);

const SHA = /^[0-9a-f]{40}$/;
/** Whether the plan's globs name a path generated: one glob matches it and no exclusion (`!<glob>`) does. */
const generatedPath = (globs: string[]) => {
  const on = globs.filter((g) => !g.startsWith("!")).map(globRe);
  const off = globs.filter((g) => g.startsWith("!")).map((g) => globRe(g.slice(1)));
  return (p: string) => on.some((re) => re.test(p)) && !off.some((re) => re.test(p));
};
// A path the check kept, the mode and blob it ends as (null: removed) and its bytes when the base lacks that blob.
export const KeptEntry = z.strictObject({
  path: z.string().min(1).max(4096),
  mode: z.string().regex(/^[0-7]{6}$/),
  sha: z.string().regex(SHA).nullable(),
  content: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/).optional(),
});
export type KeptEntry = z.infer<typeof KeptEntry>;

export type RepairAsk = { head: string; base: string; entries: KeptEntry[]; globs: string[]; ciRegenerates: boolean };
// `changes`: every path where the merge's tree differs from the base's (removals first), as GitHub's tree API takes them over
// the base's tree; `upload`: each blob of the result neither the head's nor the base's tree holds (what the check made, and what
// git's own merge of a file made), with its bytes, since GitHub may not have it; `forCi`: conflicted generated paths whose base
// side stands for the repo's CI to regenerate; `resolved`: the conflicted paths the check resolved that are neither generated
// nor lockfiles (its model's resolutions, named in the merge commit's message).
export type RepairMerge =
  | { kind: "noop"; why: string }
  | { kind: "refused"; why: string }
  | { kind: "ok"; tree: string; baseTree: string; changes: { path: string; mode: string; sha: string | null }[]; upload: { sha: string; content: string }[]; forCi: number; resolved: string[] };

/** One git run in the repo's cache: argv, extra environment (an index of its own) and stdin; its exit code and output. */
type GitRun = (args: string[], o?: { env?: Record<string, string>; input?: Buffer }) => Promise<{ code: number; out: Buffer; err: string }>;

const plain = (p: string) => !/[\x00-\x1f\x7f]/.test(p) && !p.startsWith("/") && !p.split("/").some((x) => !x || x === "." || x === "..");
const name = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** The merge of `head` and `base` with the kept entries laid over it, in a throwaway index; both commits are in the cache. */
export async function repairMerge(git: GitRun, tmp: string, a: RepairAsk): Promise<RepairMerge> {
  const ok = async (args: string[], o?: Parameters<GitRun>[1]) => {
    const r = await git(args, o);
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.err.trim().slice(0, 300)}`);
    return r.out.toString("utf8");
  };
  const nul = (s: string) => s.split("\0").filter(Boolean);
  // git's own merge: its tree, then the paths it couldn't merge (exit 1 is "conflicts", still a tree).
  const merged = await git(["merge-tree", "--write-tree", "--no-messages", "--name-only", "-z", a.head, a.base]);
  if (merged.code !== 0 && merged.code !== 1) throw new Error(`git merge-tree failed: ${merged.err.trim().slice(0, 300)}`);
  const [tree, ...conflicted] = nul(merged.out.toString("utf8"));
  if (!tree || !SHA.test(tree)) throw new Error("git merge-tree gave no tree");
  // A head that merges the base cleanly needs no repair: GitHub's conflict state was stale (as right after a push).
  if (merged.code === 0) return { kind: "noop", why: `the head merges ${a.base.slice(0, 12)} with no conflict: nothing to repair` };
  const generated = generatedPath(a.globs);
  // A path git couldn't merge (the repair resolved or regenerated it), or a generated path (the plan's globs) other than a
  // lockfile, which is taken only where it conflicted (its package manager rewrote it).
  const allowed = (p: string) => conflicted.includes(p) || (!REPAIR_LOCKS.includes(name(p)) && generated(p));
  const refuse = (why: string): RepairMerge => ({ kind: "refused", why: `the repair ${why}: nothing was changed` });
  const d = mkdtempSync(join(tmp, "r-"));
  try {
    const env = { GIT_INDEX_FILE: join(d, "index") };
    // Each tree listed once (a repair names every path the base changed): path to its mode and object.
    const listing = async (t: string) => {
      const out = new Map<string, { mode: string; sha: string }>();
      for (const line of nul(await ok(["ls-tree", "-r", "-z", "--full-tree", t]))) {
        const tab = line.indexOf("\t");
        const [mode = "", , sha = ""] = line.slice(0, tab).split(" ");
        out.set(line.slice(tab + 1), { mode, sha });
      }
      return out;
    };
    const inMerge = await listing(tree);
    const inBase = await listing(a.base);
    await ok(["read-tree", tree], { env });
    const taken = new Set<string>();
    for (const e of a.entries) {
      if (!plain(e.path)) return refuse("kept a path that isn't a plain repo path");
      if (e.sha !== null && !["100644", "100755", "120000"].includes(e.mode)) return refuse(`kept \`${e.path}\` as mode ${e.mode} (only files and symlinks)`);
      const { mode, sha } = inMerge.get(e.path) ?? {};
      const ours = inBase.get(e.path);
      const baseOwn = e.sha === null ? ours === undefined : ours?.sha === e.sha && ours.mode === e.mode;
      // A conflict under .github/ resolves only to the base's own entry, whatever git's provisional merge holds there.
      if (e.path.startsWith(".github/") && conflicted.includes(e.path) && !baseOwn) return refuse(`changed \`${e.path}\` under .github/`);
      // The check's box holds a symlink as a file of its target and a submodule as a file `Subproject commit <sha>`: that
      // file as it was laid is no change, so git's merge stands there. Any other change to a submodule can't be written.
      if (mode === "120000" && e.sha === sha && e.mode === "100644") continue;
      if (mode === "160000") {
        const placeholder = (await ok(["hash-object", "--stdin"], { input: Buffer.from(`Subproject commit ${sha}\n`) })).trim();
        if (e.sha === placeholder && e.mode === "100644") continue;
        if (!(e.sha === sha && e.mode === mode)) return refuse(`changed the submodule \`${e.path}\``);
      }
      // As git's merge has it: nothing to write, but on a generated path or a lockfile it is the repair's decision (a conflict
      // it resolved to that same side).
      if (e.sha === (sha ?? null) && (e.sha === null || e.mode === mode)) {
        if (allowed(e.path)) taken.add(e.path);
        continue;
      }
      if (!allowed(e.path)) return refuse(`changed \`${e.path}\`, which is neither a generated path nor one git couldn't merge`);
      // A resolved source path keeps what it is in git's merge: the check's box sees a symlink as a plain file, so a mode change
      // there would turn a link into a file.
      if (!generated(e.path) && mode !== undefined && e.sha !== null && e.mode !== mode) return refuse(`kept \`${e.path}\` as mode ${e.mode} where the merge has ${mode}`);
      // A symlink only where git's merge already has one: a new link could point outside the repo.
      if (e.mode === "120000" && mode !== "120000") return refuse(`kept \`${e.path}\` as a symlink where the merge has none`);
      if (e.path.startsWith(".github/") && !baseOwn) return refuse(`changed \`${e.path}\` under .github/`);
      if (e.sha === null) {
        await ok(["update-index", "-z", "--index-info"], { env, input: Buffer.from(`0 ${"0".repeat(40)}\t${e.path}\0`) });
        taken.add(e.path);
        continue;
      }
      if (e.content !== undefined) {
        if ((await ok(["hash-object", "-w", "--no-filters", "--stdin"], { input: Buffer.from(e.content, "base64") })).trim() !== e.sha) return refuse(`kept \`${e.path}\` whose content isn't ${e.sha.slice(0, 12)}`);
      } else if ((await git(["cat-file", "-t", e.sha])).out.toString("utf8").trim() !== "blob") return refuse(`named \`${e.path}\` by a blob neither side has`);
      await ok(["update-index", "--add", "--cacheinfo", `${e.mode},${e.sha},${e.path}`], { env });
      taken.add(e.path);
    }
    const left = conflicted.filter((p) => !taken.has(p));
    if (left.length) return refuse(`left conflicts on paths it may not write (${left.length})`);
    // A result whose tree is the head's still records the base as its second parent, which is what resolves the conflict.
    const final = (await ok(["write-tree"], { env })).trim();
    const baseTree = (await ok(["rev-parse", `${a.base}^{tree}`])).trim();
    // The raw record is `:<old mode> <new mode> <old sha> <new sha> <status>` then the path.
    const recs = nul(await ok(["diff-tree", "-r", "-z", "--no-renames", baseTree, final]));
    const changes: { path: string; mode: string; sha: string | null }[] = [];
    for (let i = 0; i + 1 < recs.length; i += 2) {
      const [, newMode = "", , newSha = ""] = recs[i]!.replace(/^:/, "").split(" ");
      const gone = newMode === "000000";
      changes.push({ path: recs[i + 1]!, mode: gone ? recs[i]!.replace(/^:/, "").split(" ")[0]! : newMode, sha: gone ? null : newSha });
    }
    // Removals first: a path that turns from a folder into a file is free before the file lands.
    changes.sort((x, y) => Number(x.sha !== null) - Number(y.sha !== null));
    const forCi = a.ciRegenerates ? conflicted.filter((p) => taken.has(p) && generated(p)).length : 0;
    const known = new Set([...inBase.values(), ...(await listing(a.head)).values()].map((x) => x.sha));
    const upload: { sha: string; content: string }[] = [];
    for (const c of changes) {
      if (!c.sha || c.mode === "160000" || known.has(c.sha) || upload.some((u) => u.sha === c.sha)) continue;
      const blob = await git(["cat-file", "blob", c.sha]);
      if (blob.code !== 0) throw new Error(`git cat-file failed: ${blob.err.trim().slice(0, 300)}`);
      upload.push({ sha: c.sha, content: blob.out.toString("base64") });
    }
    const resolved = conflicted.filter((p) => taken.has(p) && !generated(p) && !REPAIR_LOCKS.includes(name(p)));
    return { kind: "ok", tree: final, baseTree, changes, upload, forCi, resolved };
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}
