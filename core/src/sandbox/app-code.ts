import { createHash } from "node:crypto";
import { z } from "zod";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { refuse, secretIn, type Refusal } from "../kinds/index.ts";
import type { GitCache } from "./git.ts";

// An app's code as the owner's Claude gets it and sends it back (build_kit's `app/` folder, propose_module's `app_base`), ported
// from legacy `kernel/src/app-repo.ts`. One tree, three uses: what a download serves, what a new repository is seeded with, and what
// a proposal is measured against, so each is made by `served` and nothing the download withheld is ever deleted by a proposal.

/** A file's bound in a proposal (the apps' own: `publish-app.ts` LIMITS.file). */
export const FILE_MAX = 400_000;
/** A credential file by its name (an env file, a key, a netrc, a secrets or credentials config), whatever its text looks like; source is judged by its text. */
export const SECRET_FILE = /(^|\/)(\.env[^/]*|[^/]*\.env|\.npmrc|\.pypirc|\.netrc|\.git-credentials|[^/]*\.(pem|key|p12|pfx|jks)|id_(rsa|dsa|ecdsa|ed25519)|(secrets?|credentials)\.(json|ya?ml|toml|ini|txt))$|(^|\/)\.(docker|aws|kube|ssh|gnupg)(\/|$)/i;
/** What the upload command leaves out (build-kit.ts), so never served and never deleted for its absence. */
const LEFT_OUT = /(^|\/)(node_modules|dist|\.git|\.aidenhq|test-results)(\/|$)/;
/** The repository's own bound on a download: the files it serves, and the characters in them. */
const TREE_BYTES = 16 * 1024 * 1024;
export const APP_BOUNDS = { files: 1_000, total: 4_000_000 };

export type AppFiles = Map<string, string>;
/** Whether a file may travel in an app folder: a regular text file within the bound, not named or written like a credential. */
export function movable(path: string, bytes: Buffer): boolean {
  if (SECRET_FILE.test(path) || LEFT_OUT.test(path) || bytes.length > FILE_MAX) return false;
  const text = bytes.toString("utf8");
  return !text.includes("\0") && !text.includes("�") && !secretIn(text);
}

const walk = (root: string, rel = ""): string[] =>
  readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) => {
    const at = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? walk(root, at) : e.isFile() ? [at] : [];
  });

/** The files of a folder on disk that an app folder may carry. */
function served(dir: string): AppFiles {
  const out: AppFiles = new Map();
  for (const path of walk(dir)) {
    const f = join(dir, path);
    if (lstatSync(f).size > FILE_MAX) continue;
    const bytes = readFileSync(f);
    if (movable(path, bytes)) out.set(path, bytes.toString("utf8"));
  }
  return out;
}

/** The commit-like name of a file set: 40 hex digits over its sorted paths and texts, so a changed starter is a changed base. */
export const digestOf = (files: AppFiles): string => createHash("sha256").update(JSON.stringify([...files].sort(([a], [b]) => (a < b ? -1 : 1)))).digest("hex").slice(0, 40);

const list = (m: AppFiles) => [...m].map(([path, text]) => ({ path, text })).sort((a, b) => (a.path < b.path ? -1 : 1));

const Manifest = z.looseObject({ apps: z.array(z.looseObject({ own_repo: z.unknown().optional(), branch: z.unknown().optional() })).optional() }).nullable();
/** The first app of a module's manifest that names its own repository: that repository and the branch its entry names (none: the platform's `main`). */
export function ownApp(manifest: string | undefined): { repo: string; branch?: string } | undefined {
  if (manifest === undefined) return undefined;
  try {
    const parsed = Manifest.safeParse(Bun.YAML.parse(manifest));
    for (const a of parsed.success ? (parsed.data?.apps ?? []) : []) if (typeof a.own_repo === "string") return { repo: a.own_repo, ...(typeof a.branch === "string" ? { branch: a.branch } : {}) };
  } catch {
    // A manifest that does not parse names no repository; the proposal's own check says so.
  }
  return undefined;
}
/** The app's repository named by a module's manifest. */
export const ownRepo = (manifest: string | undefined): string | undefined => ownApp(manifest)?.repo;

type Seeding = { name: string; dir: string; manifest: { app_seed?: string | undefined; powers?: readonly string[] | undefined } };
/** The folders a new app is seeded from, in order: the apps platform's (`apps_host`) first, its starter holding package.json, then every other module's `app_seed` by name. */
export function seedFolders(modules: Iterable<Seeding>): string[] {
  const all = [...modules].filter((m) => m.manifest.app_seed !== undefined).sort((a, b) => (a.name < b.name ? -1 : 1));
  const host = all.filter((m) => m.manifest.powers?.includes("apps_host"));
  return [...host, ...all.filter((m) => !host.includes(m))].map((m) => join(m.dir, m.manifest.app_seed ?? ""));
}

type AppCodeDeps = {
  git: GitCache;
  /** The folders a new app is seeded from, as the applied product holds them: the app starter and, with the ci module on, its template. */
  folders(): string[];
  /** The repository's default-branch head, or undefined when it does not exist (yet). */
  head(repo: string): Promise<string | undefined>;
  /** Why an app's code may not go to this repository (where it is made and written), or nothing; `existing`: a repository already there is judged by its scope alone, not by the name a new one must have. */
  destination(repo: string, existing?: boolean): Refusal | undefined;
  /** The publication's own checks, made before anything is created: why these arguments would be refused, or nothing. */
  validate(args: unknown): Refusal | undefined;
};

type AppChanges = { files: [string, string][]; delete: string[]; seed?: string };

/**
 * The app folder the owner's Claude downloads (`start`) and a proposed tree as a change set (`changes`): against the repository's head
 * when it exists, else against the app starter, which a new repository is seeded with (`seed` names the starter's digest).
 */
export function appCode(d: AppCodeDeps) {
  /** The starter files and their digest, or why this install has none. */
  const starter = (): { seed: string; files: AppFiles } | Refusal => {
    const dirs = d.folders().filter((f) => existsSync(f));
    const [first] = dirs;
    if (first === undefined || !existsSync(join(first, "package.json"))) return refuse("no_app_starter", "this install has no app starter (the apps platform is off)");
    const files: AppFiles = new Map();
    for (const dir of dirs) {
      // Left out by the folder's own `.gitattributes` (plain paths marked export-ignore), as the starter's archive always was.
      const ignored = existsSync(join(dir, ".gitattributes")) ? readFileSync(join(dir, ".gitattributes"), "utf8").split("\n").flatMap((l) => (/\sexport-ignore\b/.test(l) ? l.trim().split(/\s+/).slice(0, 1) : [])) : [];
      for (const [p, t] of served(dir)) if (!ignored.some((i) => p === i || p.startsWith(`${i}/`))) files.set(p, t);
    }
    return { seed: digestOf(files), files };
  };
  /** The repository's files at `sha`, as a download serves them: only the files it may carry are read, within a budget (a larger tree refuses). */
  const tree = async (repo: string, sha: string): Promise<AppFiles | Refusal> => {
    const out: AppFiles = new Map();
    let budget = TREE_BYTES;
    // Listed without contents first, so what a download leaves out (build output, one large binary) never counts against the budget.
    for (const e of (await d.git.tree(repo, sha, "", 0)) ?? []) {
      if (e.mode !== "100644" && e.mode !== "100755") continue;
      if (SECRET_FILE.test(e.path) || LEFT_OUT.test(e.path) || (e.size ?? 0) > FILE_MAX) continue;
      budget -= e.size ?? 0;
      if (budget < 0) return refuse("too_large", `${repo} holds more app code than a download carries (${TREE_BYTES >> 20} MiB): change it in its repository`);
      const bytes = await d.git.readFile(repo, sha, e.path);
      if (bytes && movable(e.path, bytes)) out.set(e.path, bytes.toString("utf8"));
    }
    return out;
  };
  const diff = (had: AppFiles, files: Record<string, string>): AppChanges => ({ files: Object.entries(files).filter(([p, t]) => had.get(p) !== t), delete: [...had.keys()].filter((p) => !Object.hasOwn(files, p)) });
  return {
    starter,
    head: d.head,
    destination: d.destination,
    validate: d.validate,
    /** The `app/` folder and the commit it came from (`base`): the repository at its head when it exists, else the starter at its digest. */
    async start(repo?: string): Promise<{ base: string; files: { path: string; text: string }[] } | Refusal> {
      // Only a repository the install's agents may publish to is read for a download (the App reaching a repository grants nothing by itself).
      const outside = repo ? d.destination(repo, true) : undefined;
      if (outside) return refuse("app_out_of_scope", outside.why);
      const head = repo ? await d.head(repo) : undefined;
      if (repo && head) {
        await d.git.fetch(repo, head);
        const had = await tree(repo, head);
        return "kind" in had ? had : { base: head, files: list(had) };
      }
      const s = starter();
      return "kind" in s ? s : { base: s.seed, files: list(s.files) };
    },
    /** A proposed whole tree as a change set against `base`: the repository's head (an existing app), or the starter's digest (a new app). Anything else is refused for a fresh download. */
    async changes(repo: string, base: string, files: Record<string, string>): Promise<AppChanges | Refusal> {
      const head = await d.head(repo);
      if (head === base) {
        await d.git.fetch(repo, head);
        const had = await tree(repo, head);
        return "kind" in had ? had : diff(had, files);
      }
      const s = starter();
      if ("kind" in s) return s;
      if (s.seed === base) return { ...diff(s.files, files), seed: s.seed };
      return refuse("base_moved", `${repo} is at ${head ?? "nothing yet"} and the app starter at ${s.seed}, not ${base}: download it again with build_kit and propose against that`);
    },
  };
}
export type AppCode = ReturnType<typeof appCode>;
