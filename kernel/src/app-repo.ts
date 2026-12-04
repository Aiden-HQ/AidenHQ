// An app's own repository as the owner's Claude reads it (build_kit with `module`, propose_module's `app_base`): the default branch's
// head and its files, and a proposed tree as the change set against it, through the code host's typed read ops (`head`, `snapshot`) under apps-platform's literal `codehost:` grant.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshots } from "./checkbox.ts";
import type { Answer } from "./codehost.ts";
import { maskSecrets } from "./mask-secrets.ts";

type Ask = (module: string, op: string, body: Record<string, unknown>) => Promise<Answer>;
const BRANCH = "main";
const MODULE = "apps-platform";
/** One file's bound in a proposal (module-proposal.ts PROPOSAL_LIMITS.file). */
const FILE_MAX = 400_000;
/** A file whose name says it holds a secret (an env file, a key, a credentials file), whatever its text looks like. */
const SECRET_FILE = /(^|\/)(\.env[^/]*|[^/]*\.env|\.npmrc|\.netrc|\.git-credentials|[^/]*\.(pem|key|p12|pfx|jks)|id_(rsa|dsa|ecdsa|ed25519)|credentials[^/]*|[^/]*secrets?\.[^/]+)$/i;

/** `product`: the kernel's product checkout (the applied product), whose app starter a new app starts from and is seeded with. */
export function createAppRepo(ask: Ask, product: string) {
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
      if (SECRET_FILE.test(path) || lstatSync(join(dir, path)).size > FILE_MAX) continue;
      const text = readFileSync(join(dir, path), "utf8");
      if (!text.includes("\0") && !text.includes("\uFFFD") && maskSecrets(text) === text) out.set(path, text);
    }
    return out;
  };
  /**
   * The app starter a new app starts from: `git archive` of the applied product's starter, so its `.gitattributes` leaves out what an
   * app never carries, exactly as the code host seeds a new repository at `seed`.
   */
  const starter = () => {
    let seed: string;
    try { seed = execFileSync("git", ["-C", product, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { throw Object.assign(new Error("the app starter is read from the product's git checkout, and this kernel has none"), { status: 503 }); }
    const dir = mkdtempSync(join(tmpdir(), "aidenhq-starter-"));
    try {
      execFileSync("tar", ["-x", "-C", dir], { input: execFileSync("git", ["-C", product, "archive", "--format=tar", `${seed}:modules/apps-platform/starter`], { maxBuffer: 64 << 20 }), maxBuffer: 64 << 20 });
      return { seed, files: served(dir) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const list = (m: Map<string, string>) => [...m].map(([path, text]) => ({ path, text })).sort((a, b) => (a.path < b.path ? -1 : 1));
  /** A tree as a change set against what the proposer started from: the files it adds or changes, and the served ones it left out. */
  const diff = (had: Map<string, string>, files: Record<string, string>) => ({ files: Object.entries(files).filter(([p, t]) => had.get(p) !== t), delete: [...had.keys()].filter((p) => !Object.hasOwn(files, p)) });
  return {
    head,
    /** The app/ folder the owner's Claude downloads: the repository at its default branch's head when it exists (`head`), else the app starter (`seed`). */
    start: async (repo?: string) => {
      if (repo && (await head(repo))) return tree(repo, (dir, sha) => ({ head: sha, files: list(served(dir)) }));
      const s = starter();
      return { seed: s.seed, files: list(s.files) };
    },
    /**
     * A proposed whole tree as a change set: against `base`, the head the proposer downloaded (a moved head is refused), or, with no
     * base, against the app starter (`seed` names the commit the code host seeds the new repository from). Files the download never
     * served are kept.
     */
    changes: async (repo: string, base: string | undefined, files: Record<string, string>): Promise<{ files: [string, string][]; delete: string[]; seed?: string }> => {
      if (!base) {
        const s = starter();
        return { ...diff(s.files, files), seed: s.seed };
      }
      return tree(repo, (dir, sha) => {
        if (sha !== base) throw Object.assign(new Error(`${repo} is at ${sha}, not ${base}: download it again with build_kit (module) and propose against that head`), { status: 409 });
        return diff(served(dir), files);
      });
    },
  };
}
