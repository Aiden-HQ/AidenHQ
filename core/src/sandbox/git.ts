import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TreeEntry } from "../kinds/index.ts";
import { repoParts, type CodeHost } from "./codehost.ts";
import { repairMerge, type RepairAsk, type RepairMerge } from "./repair.ts";

// The kernel's bare cache of each repo a session uses (`<dir>/git/<owner>/<repo>.git`), fetched with a read token
// handed to git through GIT_ASKPASS from the environment, never on argv or in a log. Boxes get bundles made from it.
/** Where a branch an agent run uploaded waits for `code.publish`: one ref per run and branch (a digest, so no two names collide). */
export const stagedRef = (sandbox: string, branch: string) => `refs/aidenhq/box/${sandbox}/${createHash("sha256").update(branch).digest("hex")}`;

const STAGED = /^refs\/aidenhq\/box\/[a-z0-9_-]{1,64}\/[0-9a-f]{64}$/;

export type GitCache = {
  // `want`: a commit the session is pinned to that no branch may hold (a PR's head), fetched by its sha if missing.
  // `anonymous`: read without the code host's credential (a public repository outside the install's orgs).
  fetch(repo: string, want?: string, o?: { anonymous?: boolean }): Promise<{ head: string; defaultBranch: string }>;
  // A bundle file of `refs` (full ref names that exist in the cache, plus `HEAD`), and `extra` commits reachable under
  // their own refs; without the objects `have` already holds. The caller removes the file once sent.
  bundle(repo: string, refs: string[], o?: { have?: string; extra?: string[] }): Promise<{ file: string; done(): void }>;
  has(repo: string, ref: string): Promise<boolean>;
  // The commit a ref names, or undefined.
  resolve(repo: string, ref: string): Promise<string | undefined>;
  // The tree a commit holds, or undefined.
  treeOf(repo: string, sha: string): Promise<string | undefined>;
  // Whether a commit is on one of the repo's own branches: a commit fetched only by its sha (a fork's PR head) is not.
  reachable(repo: string, sha: string): Promise<boolean>;
  readFile(repo: string, sha: string, path: string): Promise<Buffer | undefined>;
  // A regular file at `sha` (already fetched): `absent` when the commit has no entry there; a link, a folder, a
  // submodule, a file over `max` bytes or a failed read throws.
  blob(repo: string, sha: string, path: string, max: number): Promise<Buffer | "absent">;
  // A commit's full message (the cache holds it), or undefined.
  message(repo: string, sha: string): Promise<string | undefined>;
  // Every entry under the folder `dir` at `sha` (fetched first if the cache lacks it), with its path inside `dir`, its
  // git mode, and its size and bytes when it is a regular file; undefined when the commit has no such folder. Past
  // `maxBytes` of files in all, no bytes are read.
  tree(repo: string, sha: string, dir: string, maxBytes: number): Promise<TreeEntry[] | undefined>;
  // A tar of the tree at `sha` under `prefix` (no `.git`), fetched by its sha if missing. A box context carries regular files
  // only, so a symbolic link is a file holding its target and a submodule a file holding `Subproject commit <sha>` (git
  // diff's words): inert data that still shows a change to either. The caller removes the file once used.
  archive(repo: string, sha: string, prefix: string): Promise<{ file: string; done(): void }>;
  // An app build's context: a tar of the folder `dir` at `sha` as git stores it (links kept as links, a submodule an empty
  // folder, as a checkout without submodules), the commit fetched by its sha if missing. Undefined when the commit has no such
  // folder; refused past `max` bytes of files. The caller removes the file once used.
  appContext(repo: string, sha: string, dir: string, max: number): Promise<{ file: string; done(): void } | undefined>;
  // The commit a pull request's head names on the remote now (`refs/pull/<n>/head`; the local code host's
  // `refs/changes/<n>/head`), null when it has none.
  prHead(repo: string, pr: number): Promise<string | null>;
  // A session's final state bundle, fetched into `refs/aidenhq/push/<id>` (outside refs/heads, so a fetch never prunes it):
  // the commit it holds, or undefined when the bundle does not apply. `dropRef` releases it once the push is decided.
  importBundle(repo: string, file: string, id: string): Promise<string | undefined>;
  dropRef(repo: string, id: string): Promise<void>;
  // A branch an agent run's computer uploaded (`aidenhq publish`): a bundle of exactly one ref, `refs/aidenhq/publish/<sha>`,
  // fetched into `ref` (a `stagedRef`) for `code.publish`. The commit it holds, or undefined when the bundle is not that or
  // does not apply.
  stage(repo: string, file: string, ref: string): Promise<string | undefined>;
  // Drops a staged ref while it still holds `sha` (a later upload of the branch is kept).
  unstage(repo: string, ref: string, sha: string): Promise<void>;
  // Drops every staged branch (`stagedRef`), in every cached repo, whose box `alive` does not name: a run's bundles went with its
  // workspace in legacy, so a box whose volume is reclaimed keeps none.
  sweepStaged(alive: (sandbox: string) => Promise<boolean>): Promise<void>;
  // Whether `head` descends from `base` (both full shas).
  descends(repo: string, base: string, head: string): Promise<boolean>;
  // The merge base of `head` and the cached branch `onto`, or null when the branch does not exist or shares nothing.
  mergeBase(repo: string, head: string, onto: string): Promise<string | null>;
  // Whether `from..head` holds a merge from `onto` that brings commits `from` lacks: the push merged the default branch,
  // so its diff against `from` would count upstream files it only carries.
  mergedDefault(repo: string, from: string, head: string, onto: string): Promise<boolean>;
  // The tree of merging `b` into `a` in the cache, without a worktree (conflict markers kept), or null when git cannot.
  mergeTree(repo: string, a: string, b: string): Promise<string | null>;
  // The merge base of two commits (each fetched by its sha if missing), or null when they share nothing.
  commonBase(repo: string, a: string, b: string): Promise<string | null>;
  // What `head` changes against each of `from` (commits; null: the empty tree): the paths, and the unified diff with
  // every file's content (a binary one as a base85 patch), each path once from the first base that changes it, cut past
  // `max` characters and never buffered past that. A failed diff throws.
  publishes(repo: string, head: string, from: (string | null)[], max: number): Promise<{ files: string[]; diff: string; cut: boolean }>;
  // What `head` changes against `from` (null: the empty tree) in these paths only, as text (a binary file's bytes included, NUL
  // dropped), cut past `max` characters. A failed diff throws.
  diffOf(repo: string, head: string, from: string | null, paths: string[], max: number): Promise<{ diff: string; cut: boolean }>;
  // The remote's tip of exactly this branch, null when it has none.
  remoteTip(repo: string, branch: string): Promise<string | null>;
  // Pushes `sha` onto the branch only while the remote still holds `expected` there (null: the branch must not exist).
  // The caller has checked `sha` descends from `expected`, so the update is a fast-forward of exactly the tip it checked.
  // `rejected`: the remote refused it and took nothing; `lost`: no definite answer.
  // One commit on `base` whose tree is base's with the folder `dir` replaced by exactly `files` (path inside `dir` to
  // text, mode 100644): the same inputs always give the same commit (author and committer `who`, dated one second after
  // `base`).
  commitFolder(repo: string, base: string, dir: string, files: Record<string, string>, message: string, who: { name: string; email: string }): Promise<string>;
  // One commit on `base` whose tree is base's with each edit applied: a path to its new text (mode 100644), or to null to remove
  // it. Deterministic like `commitFolder` (author and committer `who`, dated one second after `base`).
  commitEdits(repo: string, base: string, edits: Record<string, string | null>, message: string, who: { name: string; email: string }): Promise<string>;
  // `notAfter`: a push still queued then is not started (rejected, nothing sent). `gate`: run inside the repo's queue just
  // before git; a reason refuses the push with nothing sent.
  push(repo: string, sha: string, branch: string, token: string, expected: string | null, notAfter: number, gate?: () => Promise<string | undefined>): Promise<"pushed" | { refused: string } | { rejected: string; signatures?: true } | { lost: string }>;
  // A conflict repair's merge of `head` and `base` with a check's kept files over it (repair.ts), both fetched first, and only
  // while `base` is still on the history of the branch `baseRef`: a base force-pushed away is never merged in.
  repairMerge(repo: string, baseRef: string, a: RepairAsk): Promise<RepairMerge>;
};

export const SHA = /^[0-9a-f]{40}$/;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const GIT_MS = 10 * 60_000;
const ASKPASS = `#!/bin/sh\ncase "$1" in Username*) echo x-access-token ;; *) printf '%s\\n' "$AIDENHQ_GIT_TOKEN" ;; esac\n`;

export function gitCache(dir: string, codeHost: CodeHost): GitCache {
  const root = join(dir, "git");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const askpass = join(root, ".askpass");
  writeFileSync(askpass, ASKPASS, { mode: 0o700 });
  const tmp = join(root, ".tmp");
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  // One fetch per repo at a time; bundles of the same repo wait for it.
  const locks = new Map<string, Promise<unknown>>();
  const serial = <T>(repo: string, f: () => Promise<T>): Promise<T> => {
    const prev = locks.get(repo) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(f);
    locks.set(repo, next);
    return next;
  };
  const pathOf = (repo: string) => {
    const [owner, name] = repoParts(repo);
    return join(root, owner, `${name}.git`);
  };
  const env = (token = "") => ({
    PATH: process.env.PATH ?? "",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: askpass,
    AIDENHQ_GIT_TOKEN: token,
  });
  const git = async (repo: string, args: string[], token?: string, extra: Record<string, string> = {}, input?: Buffer): Promise<{ code: number; out: Buffer; err: string }> => {
    // A transfer with no progress for two minutes aborts itself, and git is killed at the deadline; a helper still holding a pipe
    // after that is not waited for, so one stall never holds the repo's queue.
    const p = Bun.spawn(["git", "--git-dir", pathOf(repo), "-c", "credential.helper=", "-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=120", ...args], {
      stdin: input ?? "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...env(token), ...extra },
      timeout: GIT_MS,
      killSignal: "SIGKILL",
    });
    const readers = [p.stdout.getReader(), p.stderr.getReader()];
    const drain = async (r: ReadableStreamDefaultReader<Uint8Array>) => {
      const parts: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await r.read();
        if (done) return Buffer.concat(parts);
        parts.push(value);
      }
    };
    const both = Promise.all(readers.map(drain));
    const code = await p.exited;
    const drained = await Promise.race([both, Bun.sleep(5_000).then(() => undefined)]);
    if (!drained) {
      for (const r of readers) void r.cancel().catch(() => undefined);
      return { code: code === 0 ? -1 : code, out: Buffer.alloc(0), err: "git's output did not end after it exited" };
    }
    return { code, out: drained[0] ?? Buffer.alloc(0), err: (drained[1] ?? Buffer.alloc(0)).toString("utf8") };
  };
  const ok = async (repo: string, args: string[], token?: string, extra?: Record<string, string>): Promise<string> => {
    const r = await git(repo, args, token, extra);
    // git's own words, with any token it might echo removed.
    if (r.code !== 0) throw new Error(`git ${args[0]} on ${repo} failed: ${(token ? r.err.replaceAll(token, "***") : r.err).trim().slice(0, 300)}`);
    return r.out.toString("utf8").trim();
  };
  // A command's stdout up to `max` characters: past that git is killed, so nothing larger is ever held. A failure throws.
  const capped = async (repo: string, args: string[], max: number): Promise<{ text: string; cut: boolean }> => {
    const p = Bun.spawn(["git", "--git-dir", pathOf(repo), "-c", "credential.helper=", ...args], { stdout: "pipe", stderr: "ignore", env: env(), timeout: GIT_MS, killSignal: "SIGKILL" });
    const parts: Uint8Array[] = [];
    let size = 0;
    let over = false;
    // A UTF-8 character is at most four bytes: this many bytes always hold `max` characters.
    const limit = max * 4 + 4;
    for await (const c of p.stdout) {
      parts.push(c);
      size += c.byteLength;
      if (size > limit) {
        over = true;
        p.kill("SIGKILL");
        break;
      }
    }
    const code = await p.exited;
    if (!over && code !== 0) throw new Error(`git ${args[0]} on ${repo} failed (exit ${code})`);
    const text = Buffer.concat(parts).toString("utf8");
    return text.length > max || over ? { text: text.slice(0, max), cut: true } : { text, cut: false };
  };
  const has = async (repo: string, rev: string) => (await git(repo, ["rev-parse", "--verify", "-q", `${rev}^{commit}`])).code === 0;

  // The push refs this process holds (imported, not yet dropped), by repo. A ref a dead kernel left behind is in no set:
  // the first fetch of a repo after a start deletes every push ref not held.
  const held = new Map<string, Set<string>>();
  const pruned = new Set<string>();
  const prunePushRefs = async (repo: string) => {
    if (pruned.has(repo)) return;
    const listed = await git(repo, ["for-each-ref", "--format=%(refname)", "refs/aidenhq/push/"]);
    if (listed.code !== 0) return;
    let clean = true;
    for (const ref of listed.out.toString("utf8").split("\n").filter(Boolean)) {
      if (!held.get(repo)?.has(ref.slice("refs/aidenhq/push/".length)) && (await git(repo, ["update-ref", "-d", ref])).code !== 0) clean = false;
    }
    // A ref git could not delete is tried again on the next fetch.
    if (clean) pruned.add(repo);
  };

  const anonymousHead = async (repo: string): Promise<string> => {
    const out = await ok(repo, ["ls-remote", "--symref", "--", codeHost.remote(repo), "HEAD"]);
    const m = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(out);
    if (!m?.[1]) throw new Error(`${repo} names no default branch`);
    return m[1];
  };
  const fetchRepo = (repo: string, want?: string, o: { anonymous?: boolean } = {}) =>
    serial(repo, async () => {
      mkdirSync(pathOf(repo), { recursive: true, mode: 0o700 });
      await ok(repo, ["init", "-q", "--bare"]);
      await prunePushRefs(repo);
      // Anonymous: the remote's own HEAD names the default branch, and no credential is sent.
      const token = o.anonymous ? undefined : (await codeHost.as(repo, "read")).token;
      const defaultBranch = o.anonymous ? await anonymousHead(repo) : await codeHost.defaultBranch(repo);
      if (defaultBranch.startsWith("-") || (await git(repo, ["check-ref-format", `refs/heads/${defaultBranch}`])).code !== 0) throw new Error(`${repo}'s default branch has a name git refuses`);
      await ok(repo, ["fetch", "-q", "--prune", "--no-tags", "--", codeHost.remote(repo), "+refs/heads/*:refs/heads/*"], token);
      if (want && SHA.test(want) && !(await has(repo, want))) await git(repo, ["fetch", "-q", "--no-tags", "--", codeHost.remote(repo), want], token);
      await ok(repo, ["symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`]);
      return { head: await ok(repo, ["rev-parse", "HEAD"]), defaultBranch };
    });

  return {
    fetch: fetchRepo,
    has: (repo, ref) => has(repo, ref),
    async resolve(repo, ref) {
      const r = await git(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
      const sha = r.out.toString("utf8").trim();
      return r.code === 0 && SHA.test(sha) ? sha : undefined;
    },
    async treeOf(repo, sha) {
      if (!SHA.test(sha)) return undefined;
      const r = await git(repo, ["rev-parse", "--verify", "-q", `${sha}^{tree}`]);
      const tree = r.out.toString("utf8").trim();
      return r.code === 0 && SHA.test(tree) ? tree : undefined;
    },
    async reachable(repo, sha) {
      if (!SHA.test(sha)) return false;
      const r = await git(repo, ["for-each-ref", "--count=1", "--contains", sha, "--format=%(refname)", "refs/heads/"]);
      return r.code === 0 && r.out.toString("utf8").trim() !== "";
    },
    bundle: (repo, refs, o = {}) =>
      serial(repo, async () => {
        const extra = (o.extra ?? []).filter((s) => SHA.test(s));
        // A commit that is not on any bundled ref travels under its own ref, so the box can check it out.
        for (const s of extra) await ok(repo, ["update-ref", `refs/aidenhq/base/${s}`, s]);
        const all = [...refs, ...extra.map((s) => `refs/aidenhq/base/${s}`)];
        let exclude: string[] = [];
        if (o.have && SHA.test(o.have) && (await has(repo, o.have))) {
          // git leaves out a ref with nothing new past the exclusion, so an exclusion is used only when every ref keeps a
          // commit: first the box's commit, then its parents (a ref at the box's tip travels again), else the whole history.
          const parents = (await ok(repo, ["rev-list", "--parents", "-n", "1", o.have])).split(" ").slice(1);
          for (const ex of [[`^${o.have}`], parents.map((p) => `^${p}`)]) {
            if (!ex.length) continue;
            let keeps = true;
            for (const r of all) {
              if (!keeps || Number(await ok(repo, ["rev-list", "--count", r, ...ex])) > 0) continue;
              // An extra commit the box already holds needs no ref of its own.
              keeps = !refs.includes(r) && (await git(repo, ["merge-base", "--is-ancestor", r, o.have])).code === 0;
            }
            if (keeps) {
              exclude = ex;
              break;
            }
          }
        }
        const d = mkdtempSync(join(tmp, "b-"));
        const file = join(d, "repo.bundle");
        await ok(repo, ["bundle", "create", "-q", file, ...all, ...exclude]);
        return { file, done: () => rmSync(d, { recursive: true, force: true }) };
      }),
    async tree(repo, sha, dir, maxBytes) {
      if (!SHA.test(sha) || dir.startsWith("-") || dir.startsWith("/") || dir.split("/").includes("..")) return undefined;
      if (!(await has(repo, sha))) await fetchRepo(repo, sha);
      // `dir` "" is the whole tree.
      const prefix = dir === "" ? "" : `${dir.replace(/\/+$/, "")}/`;
      const listed = await git(repo, ["--literal-pathspecs", "ls-tree", "-r", "-l", "-z", "--full-tree", sha, ...(prefix ? ["--", prefix] : [])]);
      if (listed.code !== 0) throw new Error(`git ls-tree on ${repo} failed: ${listed.err.trim().slice(0, 300)}`);
      const lines = listed.out.toString("utf8").split("\0").filter(Boolean);
      if (!lines.length) return undefined;
      const listedEntries = lines.map((line) => {
        const tab = line.indexOf("\t");
        const [mode = "", type = "", oid = "", size = ""] = line.slice(0, tab).split(/ +/);
        return { path: line.slice(tab + 1).slice(prefix.length), mode, oid, file: type === "blob" && (mode === "100644" || mode === "100755"), size: Number(size) };
      });
      const total = listedEntries.reduce((n, e) => n + (e.file ? e.size : 0), 0);
      const out: TreeEntry[] = [];
      for (const e of listedEntries) {
        if (!e.file) out.push({ path: e.path, mode: e.mode });
        else if (total > maxBytes) out.push({ path: e.path, mode: e.mode, size: e.size });
        else {
          const blob = await git(repo, ["cat-file", "blob", e.oid]);
          if (blob.code !== 0) throw new Error(`git cat-file on ${repo} failed: ${blob.err.trim().slice(0, 300)}`);
          out.push({ path: e.path, mode: e.mode, size: e.size, bytes: blob.out });
        }
      }
      return out;
    },
    archive: async (repo, sha, prefix) => {
      if (!SHA.test(sha)) throw new Error(`${sha} is not a full commit sha`);
      if (!(await has(repo, sha))) await fetchRepo(repo, sha);
      // The commit's own bytes: the repo's `.gitattributes` may not drop a file from the archive or rewrite one (info/attributes
      // outranks every in-tree attribute).
      mkdirSync(join(pathOf(repo), "info"), { recursive: true });
      writeFileSync(join(pathOf(repo), "info", "attributes"), "* -export-ignore -export-subst -ident -text -eol -filter -working-tree-encoding\n");
      const tree = await git(repo, ["ls-tree", "-r", "-z", "--full-tree", sha]);
      if (tree.code !== 0) throw new Error(`git ls-tree on ${repo} failed: ${tree.err.trim().slice(0, 300)}`);
      const special = tree.out
        .toString("utf8")
        .split("\0")
        .flatMap((e) => {
          const [meta = "", path = ""] = [e.slice(0, e.indexOf("\t")), e.slice(e.indexOf("\t") + 1)];
          const [mode, , oid = ""] = meta.split(" ");
          return mode === "120000" || mode === "160000" ? [{ path, link: mode === "120000", oid }] : [];
        });
      const d = mkdtempSync(join(tmp, "a-"));
      const file = join(d, "tree.tar");
      try {
        await ok(repo, ["archive", "--format=tar", `--prefix=${prefix}`, "-o", file, sha, "--", ".", ...special.map((x) => `:(top,literal,exclude)${x.path}`)]);
        if (special.length) {
          const x = join(d, "x");
          for (const e of special) {
            const at = join(x, prefix, e.path);
            mkdirSync(dirname(at), { recursive: true });
            const target = e.link ? await git(repo, ["cat-file", "blob", e.oid]) : undefined;
            if (target && target.code !== 0) throw new Error(`git cat-file on ${repo} failed: ${target.err.trim().slice(0, 300)}`);
            writeFileSync(at, target ? target.out : `Subproject commit ${e.oid}\n`);
          }
          writeFileSync(join(d, "list"), special.map((e) => `${prefix}${e.path}\0`).join(""));
          const p = Bun.spawn(["tar", "-rf", file, "-C", x, "--null", "-T", join(d, "list")], { stdout: "ignore", stderr: "pipe", env: { PATH: process.env.PATH ?? "", COPYFILE_DISABLE: "1" } });
          const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
          if (code !== 0) throw new Error(`the tree's links could not be added: ${err.trim().slice(0, 300)}`);
        }
      } catch (e) {
        rmSync(d, { recursive: true, force: true });
        throw e;
      }
      return { file, done: () => rmSync(d, { recursive: true, force: true }) };
    },
    appContext: async (repo, sha, dir, max) => {
      if (!SHA.test(sha)) throw new Error(`${sha} is not a full commit sha`);
      if (!(await has(repo, sha))) await fetchRepo(repo, sha);
      const tree = `${sha}:${dir === "." ? "" : dir}`;
      if ((await git(repo, ["cat-file", "-t", tree])).out.toString("utf8").trim() !== "tree") return undefined;
      // The commit's own bytes, whatever its `.gitattributes` say (info/attributes outranks them).
      mkdirSync(join(pathOf(repo), "info"), { recursive: true });
      writeFileSync(join(pathOf(repo), "info", "attributes"), "* -export-ignore -export-subst -ident -text -eol -filter -working-tree-encoding\n");
      const sizes = await git(repo, ["ls-tree", "-r", "-l", "-z", tree]);
      if (sizes.code !== 0) throw new Error(`git ls-tree on ${repo} failed: ${sizes.err.trim().slice(0, 300)}`);
      // Each entry's bytes and its tar header and padding: what the archive will hold.
      const entries = sizes.out.toString("utf8").split("\0").filter(Boolean);
      const total = entries.reduce((n, e) => n + (Number(e.split("\t")[0]?.trim().split(/\s+/)[3]) || 0) + 1024, 0);
      if (total > max) throw new Error(`${repo}'s ${dir} at ${sha.slice(0, 12)} holds ${entries.length} files of ${total} bytes, more than a build context may (${max})`);
      const d = mkdtempSync(join(tmp, "c-"));
      const file = join(d, "context.tar");
      try {
        await ok(repo, ["archive", "--format=tar", "-o", file, tree]);
      } catch (e) {
        rmSync(d, { recursive: true, force: true });
        throw e;
      }
      return { file, done: () => rmSync(d, { recursive: true, force: true }) };
    },
    async prHead(repo, pr) {
      const want = repo.startsWith("local/") ? `refs/changes/${pr}/head` : `refs/pull/${pr}/head`;
      const { token } = await codeHost.as(repo, "read");
      const out = await ok(repo, ["ls-remote", "--", codeHost.remote(repo), want], token);
      for (const line of out.split("\n")) {
        const [sha, name] = line.split("\t");
        if (name === want && sha && SHA.test(sha)) return sha;
      }
      return null;
    },
    importBundle: (repo, file, id) =>
      serial(repo, async () => {
        if (!/^[a-z0-9_-]{1,64}$/.test(id)) return undefined;
        const ref = `refs/aidenhq/push/${id}`;
        const r = await git(repo, ["fetch", "-q", "--no-tags", file, `+HEAD:${ref}`]);
        if (r.code !== 0) return undefined;
        const sha = (await git(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])).out.toString("utf8").trim();
        if (SHA.test(sha)) held.set(repo, (held.get(repo) ?? new Set()).add(id));
        return SHA.test(sha) ? sha : undefined;
      }),
    stage: (repo, file, ref) =>
      serial(repo, async () => {
        if (!STAGED.test(ref)) return undefined;
        const heads = await git(repo, ["bundle", "list-heads", file]);
        const [only, ...more] = heads.out.toString("utf8").split("\n").filter(Boolean);
        const [sha = "", name] = (only ?? "").split(" ");
        if (heads.code !== 0 || more.length || !SHA.test(sha) || name !== `refs/aidenhq/publish/${sha}`) return undefined;
        // The box's objects are checked as they come in: a malformed one refuses the whole upload.
        if ((await git(repo, ["-c", "fetch.fsckObjects=true", "fetch", "-q", "--no-tags", file, `+${name}:${ref}`])).code !== 0) return undefined;
        return (await git(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])).out.toString("utf8").trim() === sha ? sha : undefined;
      }),
    unstage: (repo, ref, sha) =>
      serial(repo, async () => {
        if (STAGED.test(ref) && SHA.test(sha)) await git(repo, ["update-ref", "-d", ref, sha]);
      }),
    async sweepStaged(alive) {
      const dirs = (path: string, hidden: boolean) => {
        try {
          return readdirSync(path, { withFileTypes: true }).filter((e) => e.isDirectory() && (hidden || !e.name.startsWith(".")));
        } catch {
          return [];
        }
      };
      for (const owner of dirs(root, false)) {
        for (const dir of dirs(join(root, owner.name), true)) {
          if (!dir.name.endsWith(".git")) continue;
          const repo = `${owner.name}/${dir.name.slice(0, -4)}`;
          try {
            repoParts(repo);
          } catch {
            continue;
          }
          await serial(repo, async () => {
            const listed = await git(repo, ["for-each-ref", "--format=%(refname)", "refs/aidenhq/box/"]);
            if (listed.code !== 0) return;
            for (const ref of listed.out.toString("utf8").split("\n").filter((r) => STAGED.test(r))) if (!(await alive(ref.split("/")[3] ?? ""))) await git(repo, ["update-ref", "-d", ref]);
          });
        }
      }
    },
    dropRef: (repo, id) =>
      serial(repo, async () => {
        if (/^[a-z0-9_-]{1,64}$/.test(id)) await git(repo, ["update-ref", "-d", `refs/aidenhq/push/${id}`]);
        held.get(repo)?.delete(id);
      }),
    async descends(repo, base, head) {
      return SHA.test(base) && SHA.test(head) && (await git(repo, ["merge-base", "--is-ancestor", base, head])).code === 0;
    },
    async commonBase(repo, a, b) {
      if (!SHA.test(a) || !SHA.test(b)) return null;
      for (const sha of [a, b]) if (!(await has(repo, sha))) await fetchRepo(repo, sha);
      const mb = (await git(repo, ["merge-base", a, b])).out.toString("utf8").trim();
      return SHA.test(mb) ? mb : null;
    },
    async mergeBase(repo, head, onto) {
      if (!SHA.test(head) || !(await has(repo, `refs/heads/${onto}`))) return null;
      const mb = (await git(repo, ["merge-base", head, `refs/heads/${onto}`])).out.toString("utf8").trim();
      return SHA.test(mb) ? mb : null;
    },
    async mergedDefault(repo, from, head, onto) {
      const ontoRef = `refs/heads/${onto}`;
      if (!SHA.test(from) || !SHA.test(head) || !(await has(repo, ontoRef))) return false;
      const merges = (await ok(repo, ["rev-list", "--merges", "--parents", `${from}..${head}`])).split("\n").filter(Boolean);
      for (const line of merges) {
        // The non-first parents are the merged sides; one already in `from` brought commits it already has.
        for (const parent of line.trim().split(" ").slice(2)) {
          if (!SHA.test(parent)) continue;
          if ((await git(repo, ["merge-base", "--is-ancestor", parent, ontoRef])).code !== 0) continue;
          if ((await git(repo, ["merge-base", "--is-ancestor", parent, from])).code !== 0) return true;
        }
      }
      return false;
    },
    async mergeTree(repo, a, b) {
      if (!SHA.test(a) || !SHA.test(b) || !(await has(repo, a)) || !(await has(repo, b))) return null;
      // A conflicted merge exits 1 but still writes its tree (with conflict markers), so the review sees the resolution.
      const r = await git(repo, ["merge-tree", "--write-tree", "--no-messages", a, b]);
      const tree = r.out.toString("utf8").trim().split("\n")[0] ?? "";
      return (r.code === 0 || r.code === 1) && SHA.test(tree) ? tree : null;
    },
    async publishes(repo, head, from, max) {
      if (!SHA.test(head) || from.some((f) => f !== null && !SHA.test(f))) throw new Error("not a commit");
      const files = new Set<string>();
      let diff = "";
      let cut = false;
      for (const f of from) {
        // No renames: a file moved counts at both paths.
        const changed = (await ok(repo, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", f ?? EMPTY_TREE, head])).split("\0").filter(Boolean);
        const fresh = changed.filter((p) => !files.has(p));
        for (const p of changed) files.add(p);
        if (cut || !fresh.length) continue;
        const room = max - diff.length;
        // `--binary`: a binary file travels whole as a base85 patch, so the diff stays lossless and NUL-free (it is stored
        // in the write's jsonb args).
        const d = await capped(repo, ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--binary", f ?? EMPTY_TREE, head, "--", ...fresh], room);
        diff += d.text;
        cut = d.cut;
      }
      return { files: [...files], diff, cut };
    },
    async diffOf(repo, head, from, paths, max) {
      if (!SHA.test(head) || (from !== null && !SHA.test(from)) || paths.some((p) => p.includes("\0"))) throw new Error("not a commit");
      const d = await capped(repo, ["diff", "--no-ext-diff", "--no-textconv", "--text", "--no-renames", "--no-color", from ?? EMPTY_TREE, head, "--", ...paths], max);
      return { diff: d.text.replaceAll("\0", ""), cut: d.cut };
    },
    async remoteTip(repo, branch) {
      const { token } = await codeHost.as(repo, "read");
      const want = `refs/heads/${branch}`;
      const out = await ok(repo, ["ls-remote", "--", codeHost.remote(repo), want], token);
      // ls-remote matches by suffix: only the exact ref counts.
      for (const line of out.split("\n")) {
        const [sha, name] = line.split("\t");
        if (name === want && sha && SHA.test(sha)) return sha;
      }
      return null;
    },
    commitFolder: (repo, base, dir, files, message, who) =>
      serial(repo, async () => {
        if (!SHA.test(base) || !/^[\w.-]+(\/[\w.-]+)*$/.test(dir)) throw new Error("not a commit or folder");
        const d = mkdtempSync(join(tmp, "c-"));
        try {
          const index = { GIT_INDEX_FILE: join(d, "index") };
          await ok(repo, ["read-tree", base], undefined, index);
          // A path the folder already had as an executable stays one (as commitEdits keeps it).
          const staged = await ok(repo, ["ls-files", "--stage", "-z", "--", dir], undefined, index);
          const executable = new Set(staged.split("\0").flatMap((l) => (/^100755 [0-9a-f]+ \d\t/.test(l) ? [l.slice(l.indexOf("\t") + 1)] : [])));
          await ok(repo, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", dir], undefined, index);
          for (const [rel, text] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
            const f = join(d, "blob");
            writeFileSync(f, text);
            const oid = await ok(repo, ["hash-object", "-w", "--no-filters", f]);
            await ok(repo, ["update-index", "--add", "--cacheinfo", `${executable.has(`${dir}/${rel}`) ? "100755" : "100644"},${oid},${dir}/${rel}`], undefined, index);
          }
          const tree = await ok(repo, ["write-tree"], undefined, index);
          const at = `${Number(await ok(repo, ["log", "-1", "--format=%ct", base])) + 1} +0000`;
          const id = { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_AUTHOR_DATE: at, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email, GIT_COMMITTER_DATE: at };
          const msg = join(d, "msg");
          writeFileSync(msg, message);
          return await ok(repo, ["commit-tree", tree, "-p", base, "-F", msg], undefined, id);
        } finally {
          rmSync(d, { recursive: true, force: true });
        }
      }),
    commitEdits: (repo, base, edits, message, who) =>
      serial(repo, async () => {
        if (!SHA.test(base)) throw new Error("not a commit");
        const d = mkdtempSync(join(tmp, "e-"));
        try {
          const index = { GIT_INDEX_FILE: join(d, "index") };
          await ok(repo, ["read-tree", base], undefined, index);
          const sorted = Object.entries(edits).sort(([a], [b]) => (a < b ? -1 : 1));
          // Removals first, so a directory replaced by a file of its name (or the other way) never collides in the index.
          for (const [path] of sorted.filter(([, text]) => text === null)) await ok(repo, ["rm", "-q", "--cached", "--ignore-unmatch", "--", path], undefined, index);
          for (const [path, text] of sorted) {
            if (text === null) continue;
            // An existing file keeps its mode (an executable script stays one).
            const had = await ok(repo, ["ls-files", "--stage", "--", path], undefined, index);
            const mode = /^100755 /.test(had) ? "100755" : "100644";
            const f = join(d, "blob");
            writeFileSync(f, text);
            const oid = await ok(repo, ["hash-object", "-w", "--no-filters", f]);
            await ok(repo, ["update-index", "--add", "--cacheinfo", `${mode},${oid},${path}`], undefined, index);
          }
          const tree = await ok(repo, ["write-tree"], undefined, index);
          const at = `${Number(await ok(repo, ["log", "-1", "--format=%ct", base])) + 1} +0000`;
          const id = { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_AUTHOR_DATE: at, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email, GIT_COMMITTER_DATE: at };
          const msg = join(d, "msg");
          writeFileSync(msg, message);
          return await ok(repo, ["commit-tree", tree, "-p", base, "-F", msg], undefined, id);
        } finally {
          rmSync(d, { recursive: true, force: true });
        }
      }),
    push: (repo, sha, branch, token, expected, notAfter, gate) =>
      serial(repo, async () => {
        if (!SHA.test(sha) || (expected !== null && !SHA.test(expected))) return { rejected: "not a commit" };
        if (Date.now() > notAfter) return { rejected: "waited too long to start" };
        // A gate that fails or answers late sends nothing: git starts only within the window.
        const stop = gate ? await gate().catch((e: unknown) => `the last check before sending failed, so nothing was pushed: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`) : undefined;
        if (stop) return { refused: stop };
        if (Date.now() > notAfter) return { rejected: "waited too long to start" };
        const ref = `refs/heads/${branch}`;
        const r = await git(repo, ["push", "--porcelain", `--force-with-lease=${ref}:${expected ?? ""}`, "--", codeHost.remote(repo), `${sha}^{commit}:${ref}`], token);
        const said = (r.out.toString("utf8") + r.err).replaceAll(token || "\u0000", "***");
        if (r.code === 0) return "pushed";
        // Only the ref's porcelain line with an explicit refusal is definite; `[remote failure]` and the rest are not.
        const refused = said.split("\n").some((l) => {
          const [flag, refs, summary] = l.split("\t");
          return flag === "!" && refs?.endsWith(`:${ref}`) && /^\[(rejected|remote rejected)\]/.test(summary ?? "");
        });
        // `signatures`: the remote's refusal names a signed-commits rule, read before the words are cut for display.
        if (refused) return { rejected: said.trim().slice(0, 300), ...(/verified signatures|signed commits|required_signatures/i.test(said) ? { signatures: true as const } : {}) };
        return { lost: said.trim().slice(0, 300) || `git push exited ${r.code}` };
      }),
    async repairMerge(repo, baseRef, a) {
      if (!SHA.test(a.head) || !SHA.test(a.base)) return { kind: "refused", why: "the repair names a head or base that isn't a full commit sha: nothing was changed" };
      if (baseRef.startsWith("-") || (await git(repo, ["check-ref-format", `refs/heads/${baseRef}`])).code !== 0) return { kind: "refused", why: `\`${baseRef}\` isn't a branch name git takes: nothing was changed` };
      // Every branch as the remote has it now, and the head by its sha (a PR's head may be on no branch of the cache yet).
      await fetchRepo(repo, a.head);
      if (!(await has(repo, a.base))) await fetchRepo(repo, a.base);
      const tip = await git(repo, ["rev-parse", "--verify", "-q", `refs/heads/${baseRef}^{commit}`]);
      if (tip.code !== 0) return { kind: "refused", why: `\`${baseRef}\` is gone: nothing was changed` };
      if ((await git(repo, ["merge-base", "--is-ancestor", a.base, tip.out.toString("utf8").trim()])).code !== 0) return { kind: "refused", why: `${a.base.slice(0, 12)} is no longer on \`${baseRef}\`: nothing was changed` };
      return repairMerge((args, o) => git(repo, args, undefined, o?.env ?? {}, o?.input), tmp, a);
    },
    async message(repo, sha) {
      if (!SHA.test(sha)) return undefined;
      const r = await git(repo, ["log", "-1", "--format=%B", sha]);
      return r.code === 0 ? r.out.toString("utf8") : undefined;
    },
    async blob(repo, sha, path, max) {
      if (!SHA.test(sha) || path.startsWith("-") || path.includes("\0")) throw new Error(`${path.slice(0, 80)} is not a plain path`);
      if (!(await has(repo, sha))) throw new Error(`${repo} has no commit ${sha.slice(0, 12)} in the cache: fetch it first`);
      // NUL-separated and literal: a path git would quote, or one with glob characters, is matched as written.
      const entry = (await ok(repo, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", sha, "--", path])).split("\0").find((l) => l.endsWith(`\t${path}`));
      if (!entry) return "absent";
      const [mode = "", type = "", oid = ""] = entry.split("\t")[0]?.split(" ") ?? [];
      if (type !== "blob" || !(mode === "100644" || mode === "100755")) throw new Error(`${path} is not a regular file at ${sha.slice(0, 12)}`);
      if (Number(await ok(repo, ["cat-file", "-s", oid])) > max) throw new Error(`${path} is over ${max} bytes`);
      const r = await git(repo, ["cat-file", "blob", oid]);
      if (r.code !== 0) throw new Error(`reading ${path} at ${sha.slice(0, 12)} failed`);
      return r.out;
    },
    async readFile(repo, sha, path) {
      // `<sha>:<path>` names the blob whatever the path starts with (a leading dash cannot read as an option).
      if (!SHA.test(sha)) return undefined;
      const r = await git(repo, ["cat-file", "blob", `${sha}:${path}`]);
      return r.code === 0 ? r.out : undefined;
    },
  };
}
