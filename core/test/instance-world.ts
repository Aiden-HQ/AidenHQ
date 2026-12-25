import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { codePart } from "../src/code/index.ts";
import { devSandbox } from "../src/modhost/index.ts";
import { codeHostFor, localCodeHost } from "../src/sandbox/index.ts";
import type { ReviewHook } from "../src/writes/index.ts";
import { hostWorld } from "./modhost-world.ts";

const git = async (cwd: string, ...args: string[]) => {
  const p = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out.trim();
};
const writeTree = async (root: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    await Bun.write(join(root, path), text);
  }
};

/**
 * A world with a bare instance repo on the local code host, a pin store and a build sandbox: a reviewed change of a local module
 * lands there and is pinned, as in production. `official`: the shipped modules' files, by path. The caller closes it.
 */
export async function instanceWorld(files: Record<string, string>, o: { review?: ReviewHook; official?: Record<string, string>; board?: Pick<NonNullable<Parameters<typeof hostWorld>[0]>, "withBoard" | "parts"> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pin-load-"));
  const remotes = join(dir, "codehost-local");
  mkdirSync(remotes);
  const seed = join(dir, "seed");
  await git(dir, "init", "-q", "-b", "main", seed);
  await writeTree(seed, files);
  await git(seed, "add", "-A");
  await git(seed, "commit", "-q", "-m", "A");
  const base = await git(seed, "rev-parse", "HEAD");
  const inst = join(remotes, "instance.git");
  await git(dir, "clone", "-q", "--bare", seed, inst);
  const work = join(dir, "work");
  await git(dir, "clone", "-q", inst, work);
  const server = Bun.serve({ port: 0, fetch: (req) => (new URL(req.url).pathname === "/runs" ? Response.json([]) : new Response("{}", { status: 503 })) });
  const official = join(dir, "official");
  mkdirSync(official);
  await writeTree(official, o.official ?? {});
  const root = join(dir, "pins");
  const h = await hostWorld({
    dirs: { official },
    sandbox: devSandbox(),
    pins: { root, fetch: { cacheDir: join(dir, "pin-cache") }, instance: (repo) => (repo === "local/instance" ? { url: inst } : undefined) },
    ...o.board,
    parts: { code: codePart, ...o.board?.parts },
    code: {
      launcher: { url: `http://127.0.0.1:${server.port}`, key: () => "k", boxUrl: "http://10.231.10.1:8200" },
      codeHost: codeHostFor({ local: localCodeHost(remotes) }),
      dataDir: dir,
      scope: { listed: (repo) => repo.startsWith("local/"), agentsOrgs: () => [] },
      publish: { instanceRepo: () => "local/instance", productRepo: () => undefined, platform: () => false, securityPrs: () => undefined, holderTools: () => [] },
      price: () => "unlisted",
      openrouterKey: () => undefined,
      image: () => "img",
      backstopMs: 60_000,
    },
    review: o.review ?? (async () => ({ decision: "approve", reason: "test" })),
  });
  const push = async (message: string) => {
    await git(work, "add", "-A");
    await git(work, "commit", "-q", "-m", message);
    await git(work, "push", "-q", "origin", "HEAD:main");
    return await git(work, "rev-parse", "HEAD");
  };
  return {
    h,
    inst,
    root,
    base,
    /** One file of the instance's main, or undefined. */
    at: (path: string) => git(inst, "show", `main:${path}`).catch(() => undefined),
    async commit(changed: Record<string, string>, message: string) {
      await git(work, "pull", "-q", "origin", "main");
      await writeTree(work, changed);
      return push(message);
    },
    async remove(paths: string[], message: string) {
      for (const path of paths) rmSync(join(work, path), { recursive: true, force: true });
      return push(message);
    },
    close() {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
