// The one owner of a repo's clone in the workspace: the runner brings an agent run's repos with `syncRepo`, and `aidenhq clone` (and
// `publish`, `apply`, `ship checkout` and `gh`, through the subcommands below) run this file, so there is one origin list and one way
// to refresh or make a clone. A clone at <ws>/<name> (or <ws>/<org>--<name>) whose origin is this repo gets the kernel's default branch
// fetched into origin/<branch>, never touching the agent's own branches or files; with none, a full clone is made beside it and
// renamed into place. Exit codes of the command line: 2 a bad call, 1 a refusal or failure, 75 the kernel or code host can't answer now.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { git, run } from "./proc.ts";

/** The kernel couldn't send a bundle now (unreachable, a 5xx): the run fails, a command line exits 75. */
export class BundleUnavailable extends Error {}

/** Both folders a repo's clone may be in hold something else. */
class NameTaken extends Error {}

/** What a clone's origin may be: the kernel's address (what a clone made here gets) or a code host's. */
const ORIGINS = ["aidenhq://", "https://github.com/", "git@github.com:", "ssh://git@github.com/"];
/** The repo (`owner/name`) a clone's origin url names, or undefined. */
function originRepo(url: string): string | undefined {
  const u = url.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  const prefix = ORIGINS.find((p) => u.toLowerCase().startsWith(p));
  const rest = prefix ? u.slice(prefix.length) : "";
  return /^[^/]+\/[^/]+$/.test(rest) ? rest : undefined;
}
async function originIs(dir: string, repo: string): Promise<boolean> {
  const r = await run(["git", "-C", dir, "config", "--get-all", "remote.origin.url"]);
  return r.code === 0 && originRepo(r.stdout.split("\n")[0] ?? "")?.toLowerCase() === repo.toLowerCase();
}

/** The folders a repo's clone may be in, in order. */
const places = (ws: string, repo: string) => {
  const [org = "", name = ""] = repo.split("/");
  return [join(ws, name), join(ws, `${org}--${name}`)];
};
/** The clone of `repo` in `ws` whose origin is this repo (the first, as the run's start finds it), or undefined. */
async function findClone(ws: string, repo: string): Promise<string | undefined> {
  for (const d of places(ws, repo)) if (existsSync(join(d, ".git")) && (await originIs(d, repo))) return d;
  return undefined;
}

export type Synced = { dest: string; made: boolean; kept: boolean; heads: { branch: string; sha: string }[] };
/**
 * Brings `repo` into `ws`. `bundle` fetches the kernel's bundle (`have`: what origin already holds, so only the rest comes); it
 * throws BundleUnavailable when the kernel can't answer now. Any other failure throws an Error saying why. `keep`: an existing clone
 * is left as it is. `dest` is where the clone is; it differs from <ws>/<name> when that folder is another repository's or a file.
 */
export async function syncRepo(repo: string, o: { ws: string; out: string; bundle(repo: string, to: string, have?: string): Promise<void>; keep?: boolean }): Promise<Synced> {
  const [org = "", name = ""] = repo.split("/");
  const have = await findClone(o.ws, repo);
  if (have && o.keep) return { dest: have, made: false, kept: true, heads: [] };
  // A folder of that name taken (another org's repo of the same name): the clone goes to <org>--<name>.
  const dest = have ?? places(o.ws, repo).find((d) => !existsSync(d));
  if (!dest) throw new NameTaken(`${join(o.ws, name)} and ${join(o.ws, `${org}--${name}`)} are taken by other repositories or files`);
  mkdirSync(o.out, { recursive: true });
  const file = join(o.out, `repo-${createHash("sha1").update(repo).digest("hex").slice(0, 8)}.bundle`);
  try {
    if (have) {
      // What origin already holds, never the agent's HEAD: a local commit is one the kernel doesn't have.
      const known = await git(have, ["for-each-ref", "--count=1", "--format=%(objectname)", "refs/remotes/origin/"]).catch(() => "");
      await o.bundle(repo, file, known || undefined);
      await git(have, ["fetch", "--quiet", "--no-tags", file, "+refs/heads/*:refs/remotes/origin/*"]);
      const heads = (await git(have, ["bundle", "list-heads", file])).split("\n").flatMap((l) => {
        const [sha = "", ref = ""] = l.split(" ");
        return ref.startsWith("refs/heads/") ? [{ branch: ref.slice("refs/heads/".length), sha }] : [];
      });
      return { dest: have, made: false, kept: false, heads };
    }
    await o.bundle(repo, file);
    // origin has no transport (writes go through the kernel); set before the clone is moved into place.
    const part = mkdtempSync(join(o.ws, `.${name}.cloning-`));
    try {
      await git(o.ws, ["clone", "--quiet", file, part]);
      await git(part, ["remote", "set-url", "origin", `aidenhq://${repo}`]);
      renameSync(part, dest);
    } catch (e) {
      rmSync(part, { recursive: true, force: true });
      throw e;
    }
    return { dest, made: true, kept: false, heads: [] };
  } finally {
    rmSync(file, { force: true });
  }
}

/** The command line: `clone [--keep] <repo>`, `find <repo>` (prints its clone's folder), `origin <url>` (prints the repo it names). */
async function main(argv: string[]): Promise<number> {
  const say = (s: string) => console.error(`aidenhq: ${s}`);
  const [verb, ...rest] = argv;
  const ws = resolve(process.env.AIDENHQ_WORKSPACE ?? "/workspace");
  if (verb === "origin" && rest.length === 1) {
    const repo = originRepo(rest[0] ?? "");
    if (repo) console.log(repo);
    return repo ? 0 : 1;
  }
  if (verb === "find" && rest.length === 1) {
    const dir = await findClone(ws, rest[0] ?? "");
    if (dir) console.log(dir);
    return dir ? 0 : 1;
  }
  const keep = rest[0] === "--keep";
  const repo = rest[keep ? 1 : 0];
  if (verb !== "clone" || !repo || rest.length !== (keep ? 2 : 1)) return say("usage: aidenhq clone [--keep] <org/repo>"), 2;
  const { AIDENHQ_GATEWAY_URL: gateway, AIDENHQ_SANDBOX_TOKEN: token } = process.env;
  if (!gateway || !token) return say("this computer has no kernel address or sandbox token"), 1;
  // Exit 75: the kernel or the code host can't answer now, so the call may be made again.
  const bundle = async (r: string, to: string, have?: string) => {
    const res = await fetch(`${gateway}/git/${r}/bundle${have ? `?have=${have}` : ""}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(600_000) }).catch(() => {
      throw new BundleUnavailable("the kernel didn't answer");
    });
    if (!res.ok) {
      const why = `the bundle of ${r} was refused (${res.status}): ${(await res.text().catch(() => "")).slice(0, 300)}`;
      throw res.status >= 500 ? new BundleUnavailable(why) : new Error(why);
    }
    // A transfer cut off mid-body is as retryable as no answer (the runner's own download treats it so).
    await Bun.write(to, res).catch(() => {
      throw new BundleUnavailable("the bundle download was cut off");
    });
  };
  const out = mkdtempSync(join(tmpdir(), "aidenhq-clone-"));
  try {
    const s = await syncRepo(repo, { ws, out, bundle, keep });
    if (s.kept) console.log(`${repo}: kept as it is in ${s.dest}`);
    else if (s.made) console.log(`${repo}: cloned into ${s.dest}`);
    else for (const h of s.heads) console.log(`${repo}: origin/${h.branch} is at ${h.sha.slice(0, 12)} in ${s.dest}`);
    return 0;
  } catch (e) {
    say(e instanceof Error ? e.message : String(e));
    return e instanceof BundleUnavailable ? 75 : e instanceof NameTaken ? 2 : 1;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
