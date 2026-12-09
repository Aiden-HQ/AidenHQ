import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fetchLocal, shareFns } from "../../src/modhost/index.ts";
import { gitCache, localCodeHost } from "../../src/sandbox/index.ts";
import { world } from "../fixture.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
function sh(cwd: string, ...argv: string[]): string {
  const r = Bun.spawnSync(argv, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x.test" }, stdin: "ignore" });
  if (r.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

async function pinnedShare(manifest: string) {
  const w = await world();
  cleanups.push(() => w.close());
  // The instance repository: a bare remote (as the code host serves it) and a work tree that commits into it.
  const remotes = temp("ahq-remotes-");
  const bare = join(remotes, "inst.git");
  sh(remotes, "git", "init", "-q", "--bare", "-b", "main", bare);
  const work = temp("ahq-work-");
  sh(work, "git", "init", "-q", "-b", "main");
  const files: Record<string, string> = {
    "modules/kit/manifest.yaml": manifest,
    "modules/kit/agents/kit-bot/AGENTS.md": "Handbook.",
    "modules/kit/skills/hello/SKILL.md": "# hello\n",
    "agents/kit-bot.md": "Instance rules for Kit Bot.",
  };
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(work, p)), { recursive: true });
    writeFileSync(join(work, p), text);
  }
  sh(work, "git", "add", "-A");
  sh(work, "git", "commit", "-q", "-m", "kit");
  sh(work, "git", "push", "-q", bare, "main");
  const sha = sh(work, "git", "rev-parse", "HEAD");

  // The pin, as the module host fetches and records it.
  const pinned = await fetchLocal({ cacheDir: temp("ahq-cache-") }, temp("ahq-root-"), { url: bare }, "kit", sha);
  if ("refused" in pinned) throw new Error(pinned.refused);
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state, source) values ($1, 'kit', 'local', $2, 'loaded', $3)", [w.ws, pinned.digest, { repo: "local/inst", path: "modules/kit", sha, digest: pinned.digest }]);

  const host = localCodeHost(remotes);
  const fns = shareFns({ store: w.core.store, ws: w.ws, vault: { list: () => [], get: () => undefined, put: async () => undefined, remove: async () => undefined }, repos: gitCache(temp("ahq-git-"), host) });
  return { w, fns, sha };
}

test("share.export answers a pinned local module whose files are the pinned ones", async () => {
  const { w, fns, sha } = await pinnedShare("protocol: 2\nversion: 1.0.0\ncore: ^1.0.0\nname: kit\ntitle: Kit\ndescription: A test module.\nagents:\n  kit-bot: { name: Kit Bot }\n");
  const out = (await fns.get("share.export")?.run(undefined as never, { module: "kit" })) as { files: { path: string }[]; sha: string; findings?: unknown };
  expect(out.findings).toBeUndefined();
  expect(out.sha).toBe(sha);
  expect(out.files.map((f) => f.path)).toEqual(["agents/kit-bot/AGENTS.md", "manifest.yaml", "skills/hello/SKILL.md"]);
  // A pin reviewed with other files (here, other instance rules) is refused.
  await w.q("update core.modules set source = jsonb_set(source, '{digest}', to_jsonb($2::text)) where workspace_id = $1 and name = 'kit'", [w.ws, `sha256:${"0".repeat(64)}`]);
  await expect(fns.get("share.export")?.run(undefined as never, { module: "kit" })).rejects.toThrow("not the ones its pin was reviewed with");
}, 60_000);

test("share.export refuses a manifest written before manifests named their version", async () => {
  const { fns } = await pinnedShare("protocol: 2\nname: kit\ntitle: Kit\ndescription: A test module written before version and core.\nagents:\n  kit-bot: { name: Kit Bot }\n");
  const out = (await fns.get("share.export")?.run(undefined as never, { module: "kit" })) as { findings?: { file: string; rule: string; detail: string }[] };
  expect(out.findings).toEqual([{ file: "manifest.yaml", rule: "not-portable", detail: "it names no version or core: add both before sharing, as a shared module loads as third-party, where they are required" }]);
}, 60_000);
