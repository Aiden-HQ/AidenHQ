// An app's own repository as the owner's Claude reads it (build_kit with `module`, propose_module's `app_base`): the default branch's
// head and its files, through the code host's typed read ops (`head`, `snapshot`) under apps-platform's literal `codehost:` grant.
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { snapshots } from "./checkbox.ts";
import type { Answer } from "./codehost.ts";
import { maskSecrets } from "./mask-secrets.ts";

type Ask = (module: string, op: string, body: Record<string, unknown>) => Promise<Answer>;
const BRANCH = "main";
const MODULE = "apps-platform";

export function createAppRepo(ask: Ask) {
  /** The default branch's head, or undefined when the repository isn't there (yet). */
  async function head(repo: string): Promise<string | undefined> {
    const res = await ask(MODULE, "head", { repo, ref: BRANCH }).catch((e: { status?: number }) => (e.status === 404 ? undefined : Promise.reject(e)));
    if (!res) return undefined;
    let text = "";
    for await (const c of res) text += c;
    const sha = (res.statusCode ?? 200) < 300 ? String((JSON.parse(text || "{}") as { sha?: unknown }).sha ?? "") : "";
    return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
  }
  async function tree<T>(repo: string, fn: (dir: string, sha: string) => T): Promise<T> {
    const sha = await head(repo);
    if (!sha) throw Object.assign(new Error(`${repo} isn't on GitHub (or has no ${BRANCH} branch)`), { status: 404 });
    const dir = mkdtempSync(join(tmpdir(), "aidenhq-app-repo-"));
    try {
      await snapshots(ask)(MODULE)(repo, sha, dir);
      return fn(dir, sha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const walk = (root: string, rel = ""): { path: string; bytes: number }[] =>
    readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) => {
      const at = rel ? `${rel}/${e.name}` : e.name;
      return e.isDirectory() ? walk(root, at) : e.isFile() ? [{ path: at, bytes: lstatSync(join(root, at)).size }] : [];
    });
  return {
    head,
    files: (repo: string) => tree(repo, (dir, sha) => ({ head: sha, files: walk(dir).sort((a, b) => (a.path < b.path ? -1 : 1)) })),
    file: (repo: string, path: string) => tree(repo, (dir, sha) => {
      const abs = resolve(dir, path);
      if (!abs.startsWith(dir + sep) || !lstatSync(abs, { throwIfNoEntry: false })?.isFile()) throw Object.assign(new Error(`${path.slice(0, 120)} isn't a file of ${repo}`), { status: 404 });
      const text = readFileSync(abs, "utf8");
      if (text.includes("\0")) throw Object.assign(new Error(`${path.slice(0, 120)} is binary`), { status: 422 });
      // The repository may hold what was never meant to leave it: a file with a credential in it isn't served.
      if (maskSecrets(text) !== text) throw Object.assign(new Error(`${path.slice(0, 120)} holds what looks like a credential: not served`), { status: 422 });
      return { head: sha, path, text };
    }),
  };
}
