// An app's own repository as the owner's Claude reads it (build_kit with `module`, propose_module's `app_base`): the default branch's
// head and its files, and a proposed tree as the change set against it, through the code host's typed read ops (`head`, `snapshot`) under apps-platform's literal `codehost:` grant.
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshots } from "./checkbox.ts";
import type { Answer } from "./codehost.ts";
import { maskSecrets } from "./mask-secrets.ts";
import { loadInputs } from "../../scripts/compiler/inputs.ts";

type Ask = (module: string, op: string, body: Record<string, unknown>) => Promise<Answer>;
const MODULE = "apps-platform";
/** One file's bound in a proposal (module-proposal.ts PROPOSAL_LIMITS.file). */
const FILE_MAX = 400_000;
/** A credential file by its name (an env file, a key, a netrc, a secrets or credentials config), whatever its text looks like; source is judged by its text. */
const SECRET_FILE = /(^|\/)(\.env[^/]*|[^/]*\.env|\.npmrc|\.netrc|\.git-credentials|[^/]*\.(pem|key|p12|pfx|jks)|id_(rsa|dsa|ecdsa|ed25519)|(secrets?|credentials)\.(json|ya?ml|toml|ini|txt))$/i;
/** What the upload command leaves out (board mcp.ts build_kit), so never served and never deleted for its absence. */
const LEFT_OUT = /(^|\/)(node_modules|dist|\.git|\.aidenhq|test-results)(\/|$)/;

/** `product`: the kernel's product files (the applied product), whose app starter a new app starts from and is seeded with. */
export function createAppRepo(ask: Ask, product: string) {
  /** The default branch's head, or undefined when the repository isn't there (yet). */
  async function head(repo: string): Promise<string | undefined> {
    const res = await ask(MODULE, "head", { repo }).catch((e: { status?: number }) => (e.status === 404 ? undefined : Promise.reject(e)));
    if (!res) return undefined;
    let text = "";
    for await (const c of res) text += c;
    const sha = (res.statusCode ?? 200) < 300 ? String((JSON.parse(text || "{}") as { sha?: unknown }).sha ?? "") : "";
    return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
  }
  /** The repository's files at `at` (default: its head now), so a check and its diff read the same commit. */
  async function tree<T>(repo: string, fn: (dir: string, sha: string) => T, at?: string): Promise<T> {
    const sha = at ?? (await head(repo));
    if (!sha) throw Object.assign(new Error(`${repo} isn't on GitHub (or has no commits)`), { status: 404 });
    const dir = mkdtempSync(join(tmpdir(), "aidenhq-app-repo-"));
    try {
      await snapshots(ask)(MODULE)(repo, sha, dir);
      return fn(dir, sha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const walk = (root: string, rel = ""): string[] =>
    readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) => {
      const at = rel ? `${rel}/${e.name}` : e.name;
      return e.isDirectory() ? walk(root, at) : e.isFile() ? [at] : [];
    });
  /**
   * The files the owner's Claude gets of a tree (its download) and so may change or remove: text up to the proposal's file
   * bound, and nothing named or written like a credential. A file outside this is never served and never deleted for its absence.
   */
  const served = (dir: string): Map<string, string> => {
    const out = new Map<string, string>();
    for (const path of walk(dir)) {
      if (SECRET_FILE.test(path) || LEFT_OUT.test(path) || lstatSync(join(dir, path)).size > FILE_MAX) continue;
      const text = readFileSync(join(dir, path), "utf8");
      if (!text.includes("\0") && !text.includes("\uFFFD") && maskSecrets(text) === text) out.set(path, text);
    }
    return out;
  };
  /**
   * The app starter a new app starts from: the applied product's starter folder less what its `.gitattributes` export-ignores (plain
   * paths), exactly what the code host's `git archive` seeds a new repository with at `seed`, the applied product's commit. Read from
   * the files, not git: a hosted kernel's image has the product's files and names its commit (inputs.ts).
   */
  const starter = () => {
    const seed = loadInputs(product).revision;
    const root = join(product, "modules/apps-platform/starter");
    if (!seed || !existsSync(root)) throw Object.assign(new Error("this kernel doesn't know its product's commit or app starter"), { status: 503 });
    const ignored = readFileSync(join(root, ".gitattributes"), "utf8").split("\n").flatMap((l) => (/\sexport-ignore\b/.test(l) ? [l.trim().split(/\s+/)[0]!] : []));
    const files = served(root);
    for (const p of files.keys()) if (ignored.some((i) => p === i || p.startsWith(`${i}/`))) files.delete(p);
    return { seed, files };
  };
  const list = (m: Map<string, string>) => [...m].map(([path, text]) => ({ path, text })).sort((a, b) => (a.path < b.path ? -1 : 1));
  /** A tree as a change set against what the proposer started from: the files it adds or changes, and the served ones it left out. */
  const diff = (had: Map<string, string>, files: Record<string, string>) => ({ files: Object.entries(files).filter(([p, t]) => had.get(p) !== t), delete: [...had.keys()].filter((p) => !Object.hasOwn(files, p)) });
  return {
    head,
    /** The app/ folder the owner's Claude downloads and the commit it came from (`base`): the repository at its default branch's head when it exists, else the app starter at its seed. */
    start: async (repo?: string) => {
      if (repo && (await head(repo))) return tree(repo, (dir, sha) => ({ base: sha, files: list(served(dir)) }));
      const s = starter();
      return { base: s.seed, files: list(s.files) };
    },
    /**
     * A proposed whole tree as a change set against `base`, the commit its download came from: the repository's head (an existing app),
     * or the app starter's seed (a new app: `seed` names the commit the code host seeds the new repository from). Anything else (the
     * head moved, a new product changed the starter) is refused for a fresh download. Files the download never served are kept.
     */
    changes: async (repo: string, base: string, files: Record<string, string>): Promise<{ files: [string, string][]; delete: string[]; seed?: string }> => {
      const at = await head(repo);
      if (at === base) return tree(repo, (dir) => diff(served(dir), files), base);
      const s = starter();
      if (s.seed === base) return { ...diff(s.files, files), seed: s.seed };
      throw Object.assign(new Error(`${repo} is at ${at ?? "nothing yet"} and the app starter at ${s.seed}, not ${base}: download it again with build_kit and propose against that`), { status: 409 });
    },
  };
}
