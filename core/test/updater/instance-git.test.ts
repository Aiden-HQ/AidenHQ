import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exec, legacyHost, type Exec } from "../../src/updater/index.ts";

// The instance repository's side of the local modules' cutover, on a real git checkout: one commit of the generated manifests
// (found again on a resume), an owner's uncommitted manifest never overwritten, a revert of only that commit, and the push.

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});
const temp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const ENV = { GIT_AUTHOR_NAME: "o", GIT_AUTHOR_EMAIL: "o@x.test", GIT_COMMITTER_NAME: "o", GIT_COMMITTER_EMAIL: "o@x.test", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (dir: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", dir, ...args], { env: { ...process.env, ...ENV }, stdin: "ignore" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
};
const write = (root: string, files: Record<string, string>) => {
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), t);
  }
};
// The host as the checkout's owner: `runuser -u <owner> -- …` runs here as this user, with the test's git identity.
const asOwner: Exec = async (argv, o = {}) => {
  if (argv[0] === "id") return { code: 0, out: "owner\n", err: "" };
  if (argv[0] === "getent") return { code: 0, out: `owner:x:1000:1000::${tmpdir()}:/bin/sh\n`, err: "" };
  if (argv[0] !== "runuser") return exec(argv, o);
  let rest = argv.slice(argv.indexOf("--") + 1);
  if (rest[0] === "env") rest = rest.slice(1).filter((a) => !/^[A-Z_]+=/.test(a));
  return exec(rest, { ...o, env: { ...(o.env ?? {}), ...ENV } });
};

function setup() {
  const remote = temp("remote-");
  git(remote, "init", "-q", "--bare", "-b", "main");
  const instance = temp("instance-");
  git(instance, "init", "-q", "-b", "main");
  write(instance, { "modules/notes/module.yaml": "name: notes\n", "modules/kept/module.yaml": "name: kept\n", "instance.yaml": "settings: {}\n" });
  git(instance, "add", "-A");
  git(instance, "commit", "-q", "-m", "legacy");
  git(instance, "remote", "add", "origin", remote);
  git(instance, "push", "-q", "-u", "origin", "main");
  const root = temp("legacy-");
  write(root, { ".env": `AIDENHQ_INSTANCE_DIR=${instance}\n` });
  const port = temp("port-");
  write(port, { "modules/notes/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: notes\n", "modules/kept/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: kept\n" });
  return { remote, instance, port, host: legacyHost({ root, exec: asOwner }) };
}
const FILES = ["modules/notes/manifest.yaml", "modules/kept/manifest.yaml"];

test("the generated manifests are one commit, found again on a resume, and pushed", async () => {
  const t = setup();
  const g = (await t.host.instanceGit())!;
  const first = await g.commit(t.port, FILES, "feat(modules): ports", "attempt-1");
  expect(first.made).toBe(true);
  expect(git(t.instance, "show", "--name-only", "--format=%B", "HEAD")).toContain("AidenHQ-Cutover: attempt-1");
  expect(git(t.instance, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual([...FILES].sort());
  // A resumed step finds the commit; nothing more is committed.
  expect(await g.commit(t.port, FILES, "feat(modules): ports", "attempt-1")).toEqual(first);
  expect(git(t.instance, "rev-list", "--count", "HEAD")).toBe("2");
  expect(await g.push()).toContain("pushed");
  expect(git(t.remote, "rev-parse", "main")).toBe(first.sha);
});

test("an owner's uncommitted manifest is kept as it is, and anything else staged stays out of both commits", async () => {
  const t = setup();
  write(t.instance, { "modules/kept/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: kept\ndescription: the owner's own, not committed\n", "instance.yaml": "settings: { x: 1 }\n" });
  git(t.instance, "add", "instance.yaml");
  const g = (await t.host.instanceGit())!;
  await g.commit(t.port, FILES, "feat(modules): ports", "attempt-2");
  expect(git(t.instance, "show", "--name-only", "--format=", "HEAD")).toBe("modules/notes/manifest.yaml");
  expect(readFileSync(join(t.instance, "modules/kept/manifest.yaml"), "utf8")).toContain("the owner's own");
  // The rollback reverts only that commit, once; the owner's staged edit stays staged.
  expect(await g.revert("attempt-2", "revert: ports")).toBe(true);
  expect(await g.revert("attempt-2", "revert: ports")).toBe(false);
  expect(git(t.instance, "show", "--name-only", "--format=", "HEAD")).toBe("modules/notes/manifest.yaml");
  expect(git(t.instance, "diff", "--cached", "--name-only")).toBe("instance.yaml");
  expect(git(t.instance, "ls-files", "modules/notes")).toBe("modules/notes/module.yaml");
});
