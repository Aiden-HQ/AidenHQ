import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computersOpts, listedRepos, provisionInstanceRepo } from "../src/runtime/index.ts";
import { fileVault } from "../src/modhost/index.ts";
import type { Models } from "../src/models/index.ts";

const dir = mkdtempSync(join(tmpdir(), "ahq-computers-"));
const keyFile = join(dir, "key");
writeFileSync(keyFile, "launcher-key-123\n");
const vault = fileVault(join(dir, "vault"));
vault.put("openrouter_key", "fake-openrouter-key");
const models = { catalog: () => ({ provider: "openrouter", models: [{ id: "deepseek/flash", in: 1, cachedIn: 0.1, out: 2, output: 8000 }] }) } as unknown as Models;
const env = { AIDENHQ_COMPUTER_IMAGE: "ghcr.io/aiden-hq/aidenhq-computer@sha256:" + "a".repeat(64), AIDENHQ_LAUNCHER_URL: "http://10.231.10.1:8201", AIDENHQ_LAUNCHER_BOX_URL: "http://10.231.10.1:8200", AIDENHQ_LAUNCHER_KEY_FILE: keyFile };
const o = { vault, models, dataDir: join(dir, "data"), agentsOrgs: () => ["aidenhq-demo"], instanceRepo: () => undefined, productRepo: () => undefined };

test("a release without a computer image or launcher addresses wires no computers: code_session refuses not_wired", () => {
  expect(computersOpts({}, o)).toBeUndefined();
  expect(computersOpts({ ...env, AIDENHQ_COMPUTER_IMAGE: undefined }, o)).toBeUndefined();
});

test("the launcher's address and key, the box address, the image, the model key and price, and the repo scope are what the release says", () => {
  const s = computersOpts(env, o);
  if (!s) throw new Error("computers are wired");
  expect(s.launcher).toMatchObject({ url: "http://10.231.10.1:8201", boxUrl: "http://10.231.10.1:8200" });
  expect(s.launcher.key()).toBe("launcher-key-123");
  expect(s.image()).toBe(env.AIDENHQ_COMPUTER_IMAGE);
  expect(s.openrouterKey()).toBe("fake-openrouter-key");
  expect(s.price("deepseek/flash")).toMatchObject({ id: "deepseek/flash" });
  expect(s.price("nobody/model")).toBe("unlisted");
  expect([s.scope.listed("local/scratch"), s.scope.listed("aidenhq-demo/app"), s.scope.listed("someone-else/app")]).toEqual([true, true, false]);
  // The instance repo is outside the scope even inside an agents org: no bundle, no gh token.
  const withInstance = computersOpts(env, { ...o, instanceRepo: () => "aidenhq-demo/aidenhq-instance" });
  expect([withInstance?.scope.listed("aidenhq-demo/aidenhq-instance"), withInstance?.scope.listed("AidenHQ-Demo/AidenHQ-Instance"), withInstance?.scope.listed("aidenhq-demo/app")]).toEqual([false, false, true]);
});

test("the product repo and the repos the loaded official modules list are in reach; the instance repo is only read", () => {
  const s = computersOpts(env, { ...o, instanceRepo: () => "aidenhq-demo/aidenhq-instance", productRepo: () => "Aiden-HQ/AidenHQ", listed: () => ["acme/api", "Acme/Web"] });
  if (!s) throw new Error("computers are wired");
  expect(["aiden-hq/aidenhq", "acme/api", "acme/web", "aidenhq-demo/app", "someone-else/app"].map((r) => s.scope.listed(r))).toEqual([true, true, true, true, false]);
  // The instance repo is cloned by an Engineer (legacy's clone grant) but is in no write scope.
  expect([s.scope.listed("aidenhq-demo/aidenhq-instance"), s.scope.clone?.("AidenHQ-Demo/AidenHQ-Instance"), s.scope.clone?.("someone-else/app")]).toEqual([false, true, false]);
});

test("listed repos: strings, { repo } entries and an object's keys at the declared pointer, from loaded official modules only", () => {
  const mod = (tier: string, settings: Record<string, { repos?: string; repos_while?: string }>) => ({ tier, manifest: { settings } });
  const host = {
    loaded: () => ["maintainer", "ship", "stranger", "github"],
    registry: { modules: new Map([
      ["maintainer", mod("official", { maintainer_repos: { repos: "/repos" } })],
      ["ship", mod("official", { ship: { repos: "/repos" }, ship_paused: {} })],
      ["stranger", mod("third-party", { theirs: { repos: "/" } })],
      ["off", mod("official", { other: { repos: "/repos" } })],
      ["github", mod("official", { gated: { repos: "/repos", repos_while: "maintainer-off" }, local: { repos: "/repos" } })],
    ]) },
  } as unknown as Parameters<typeof listedRepos>[0];
  const values: Record<string, unknown> = {
    maintainer_repos: { repos: [{ repo: "acme/api", fixes: true }, "acme/web", "not a repo", 5] },
    ship: { defaults: "cautious", repos: { "acme/web": "full", "ship-only/app": {} } },
    theirs: "victim/repo",
    other: { repos: ["off/repo"] },
    gated: { repos: ["needs/maintainer"] },
    local: { repos: ["LOCAL/x", "local/y"] },
  };
  expect(listedRepos(host, (k) => values[k]).sort()).toEqual(["acme/api", "acme/web", "ship-only/app"]);
});

test("an agent's prompt facts carry the fleet org and the product and instance repos the settings hold, live", async () => {
  const { kernelFacts } = await import("../src/lifecycle/index.ts");
  const { repoSettings } = await import("../src/runtime/index.ts");
  const held: Record<string, string> = {};
  const facts = kernelFacts((k) => held[k], repoSettings((k) => held[k]));
  expect(facts().agentsOrgs).toEqual(["local"]);
  held.github_fleet_org = "acme-agents";
  expect(facts().agentsOrgs).toEqual(["acme-agents", "local"]);
  expect(facts().productRepo).toBeUndefined();
  held.github_product_repo = "Acme-HQ/Product";
  held.instance_repo = "acme-agents/instance";
  expect([facts().productRepo, facts().instanceRepo]).toEqual(["Acme-HQ/Product", "acme-agents/instance"]);
});

test("a fresh install's local instance repository is created once, with a commit on main the code host can read", async () => {
  const { localCodeHost } = await import("../src/sandbox/index.ts");
  const local = join(mkdtempSync(join(tmpdir(), "ahq-inst-")), "codehost-local");
  await provisionInstanceRepo(local, "acme/instance");
  expect(await localCodeHost(local).reach("local/aidenhq-instance")).toBe(false);
  await provisionInstanceRepo(local, "local/aidenhq-instance");
  const host = localCodeHost(local);
  expect(await host.reach("local/aidenhq-instance")).toBe(true);
  expect(await host.defaultBranch("local/aidenhq-instance")).toBe("main");
  const rev = () => Bun.spawnSync(["git", "--git-dir", join(local, "aidenhq-instance.git"), "rev-parse", "--verify", "main^{commit}"]);
  expect(rev().exitCode).toBe(0);
  const head = rev().stdout.toString();
  await provisionInstanceRepo(local, "local/aidenhq-instance");
  expect(rev().stdout.toString()).toBe(head);
});
