import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { z } from "zod";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isRefusal, moduleRoutes, refusalBody, statusOf, type LibraryPort, type Route } from "../../src/board/index.ts";
import { InputError } from "../../src/board/index.ts";
import { catalogue, settleUnsplitCaches, fetchLocal, fetchThirdParty, libraryListings, listedAt, marketplacesOf, pinnedRoots, suggestions, type FetchOpts, type ModuleDirs, type Registry, type Run } from "../../src/modhost/index.ts";
import type { ModuleFacts, SettingsPorts } from "../../src/settings/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { world } from "../fixture.ts";
import { loadOnce } from "../modhost-world.ts";
import { until } from "../until.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

/** The install as the dialog sends it: the repository, folder and commit the listing showed (a made-up pin when nothing is listed). */
async function install(w: Awaited<ReturnType<typeof modulesWorld>>, name: string, marketplace = "acme") {
  const library = ((await w.call("GET", "/api/modules")).body as { library: { name: string; marketplace: string; sha: string; from: { url: string; path: string } }[] }).library;
  const l = library.find((x) => x.name === name && x.marketplace === marketplace);
  // A listing the Library leaves out (it cannot be fetched) is installed at the pin its marketplace gives it, so the refusal under test is the fetch's own.
  const pin = l ? { ...l.from, sha: l.sha } : ((await w.listedPin(name, marketplace)) ?? { url: "https://github.com/none/none", path: "", sha: "0".repeat(40) });
  return w.call("POST", "/api/library/install", { marketplace, name, pin });
}

function sh(cwd: string, ...argv: string[]): string {
  return shAt(cwd, undefined, ...argv);
}
function shAt(cwd: string, date: string | undefined, ...argv: string[]): string {
  const r = Bun.spawnSync(argv, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x.test", ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) }, stdin: "ignore" });
  if (r.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}
// A git repository the test commits files into; each commit returns its sha.
function fakeRepo() {
  const dir = temp("ahq-repo-");
  sh(dir, "git", "init", "-q", "-b", "main");
  return {
    dir,
    /** `daysAgo`: the commit's date, to test the pin age floor. */
    commit(files: Record<string, string>, daysAgo = 0): string {
      for (const [p, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, p)), { recursive: true });
        writeFileSync(join(dir, p), text);
      }
      sh(dir, "git", "add", "-A");
      shAt(dir, daysAgo ? new Date(Date.now() - daysAgo * 864e5).toISOString() : undefined, "git", "commit", "-q", "-m", "c");
      return sh(dir, "git", "rev-parse", "HEAD");
    },
  };
}
const manifest = (name: string, extra = "") => `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A test module.\n${extra}`;

// The core with a stand-in registry binding: the settings ports see the modules the last load found, as the runtime binds them.
async function modulesWorld() {
  let registry: Registry | undefined;
  const facts = (): ModuleFacts[] =>
    [...(registry?.modules.values() ?? [])].map((m) => ({ name: m.name, tier: m.tier, requires: [], settings: {}, writeTools: [], safeguard: false, foreign: false, validates: false, secrets: {} }));
  const ports: SettingsPorts = { modules: () => facts(), ceilingOf: async (_tx, _ws, _agent, tools) => tools };
  // The AI reviewer approves everything: only the rating decides whether the owner is asked.
  const w = await world({ settings: ports, review: async () => ({ decision: "approve", reason: "looks fine" }) });
  cleanups.push(() => w.close());
  const root = temp("ahq-data-modules-");
  const fetch: FetchOpts = { cacheDir: temp("ahq-cache-") };
  const official = temp("ahq-official-");
  let marketplaces: unknown = [];
  const port: LibraryPort = { registry: () => registry, catalogue: () => catalogue(official), marketplaces: async () => marketplaces };
  const routes = moduleRoutes({ store: w.core.store, settings: w.core.settings, modules: port, fetch, root });
  const call = async (method: "GET" | "POST", path: string, input: unknown = {}, params: Record<string, string> = {}) => {
    const r: Route | undefined = routes.find((x) => x.method === method && x.path === path);
    if (!r) throw new Error(`no route ${method} ${path}`);
    const out = await r.handle({ ws: w.ws, user: w.ownerId, via: "board", input, params, req: new Request("http://board.test/") });
    if (isRefusal(out)) return { status: statusOf(out.code), body: refusalBody(out) };
    return { status: 200, body: r.output.parse(JSON.parse(JSON.stringify(out))) };
  };
  const load = async (dirs: Partial<ModuleDirs> = {}) => {
    const loaded = await loadOnce(w, { official, ...dirs });
    registry = loaded;
    return loaded;
  };
  // What the host does on `module.changed`: fetch every pinned source, then load.
  const reload = async (instance?: { url: string }) => load({ pinned: await pinnedRoots(w.core.store, w.ws, { root, fetch, marketplaces: [], ...(instance ? { instance: () => instance } : {}) }) });
  const pin = async (name: string, value: unknown) => {
    const cur = (await w.core.settings.read(w.ws, [{ kind: "module", module: name }]))[0];
    return w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "module", module: name }, value, base: cur?.rev ?? 0 }], "board");
  };
  const tools = async (connection: string) => (await w.q("select tool from core.tools where workspace_id = $1 and connection = $2", [w.ws, connection])).map((r) => r.tool);
  const row = async (name: string) => (await w.q("select tier, state, why, enabled, source from core.modules where workspace_id = $1 and name = $2", [w.ws, name]))[0];
  const listedPin = async (name: string, marketplace: string) => {
    // A marketplace that cannot be read (a branch name for a pin) has no pin to give.
    const m = (() => { try { return marketplacesOf(marketplaces).find((x) => x.name === marketplace); } catch { return undefined; } })();
    const at = m ? await listedAt(fetch, m, name) : undefined;
    return at && !("refused" in at) ? { url: at.url, path: at.path, sha: at.sha } : undefined;
  };
  return { ...w, root, fetch, call, load, reload, pin, row, tools, listedPin, setMarketplaces: (m: unknown) => (marketplaces = m) };
}

const kitFiles = (handbook: string) => ({
  "modules/kit/manifest.yaml": manifest(
    "kit",
    "agents:\n  kit-bot: { name: Kit Bot }\npages:\n  kit: { title: Kit, icon: chat, order: 1, connection: kit, view: 'ui://kit/page' }\nconnections:\n  kit:\n    transport: { kind: http, base: 'https://kit.test/api', auth: none }\n    tools: { read: [items] }\n",
  ),
  "modules/kit/agents/kit-bot/AGENTS.md": handbook,
  "agents/kit-bot.md": "Instance rules for Kit Bot.",
  "agents/someone-else.md": "Not kit's.",
});

test("a local module loads from the instance sha", async () => {
  const w = await modulesWorld();
  const repo = fakeRepo();
  const instance = { url: repo.dir };
  const c1 = repo.commit(kitFiles("Handbook one."));
  const first = await fetchLocal(w.fetch, w.root, instance, "kit", c1);
  if ("refused" in first) throw new Error(first.refused);
  // The module and the rules its agents use, nothing else from the instance repo.
  expect(readFileSync(join(first.dir, "..", "rules", "kit-bot.md"), "utf8")).toBe("Instance rules for Kit Bot.");
  expect(existsSync(join(first.dir, "..", "rules", "someone-else.md"))).toBe(false);
  expect(first.dir).toBe(join(w.root, "local", "kit", first.digest.slice("sha256:".length), "module"));

  let reg = await w.load({ pinned: [{ name: "kit", tier: "local", dir: first.dir }] });
  const kit = reg.modules.get("kit");
  expect(kit?.tier).toBe("local");
  expect(Object.keys(kit?.manifest.agents ?? {})).toEqual(["kit-bot"]);
  expect(kit?.manifest.pages).toBeDefined();

  expect(await w.pin("kit", { on: true, source: { repo: "acme/instance", path: "modules/kit", sha: c1, digest: first.digest } })).toMatchObject({ revision: expect.any(String) });
  reg = await w.reload(instance);
  expect(reg.modules.get("kit")?.dir).toBe(first.dir);
  expect(await w.tools("kit")).toEqual(["items"]);

  // Off, it isn't started and nothing still recorded reaches it; on again, it is back at its pin.
  await w.pin("kit", { on: false, source: { repo: "acme/instance", path: "modules/kit", sha: c1, digest: first.digest } });
  reg = await w.reload(instance);
  expect(reg.modules.has("kit")).toBe(false);
  expect(await w.tools("kit")).toEqual([]);
  await w.pin("kit", { on: true, source: { repo: "acme/instance", path: "modules/kit", sha: c1, digest: first.digest } });
  reg = await w.reload(instance);
  expect(reg.modules.get("kit")?.dir).toBe(first.dir);
  expect(await w.tools("kit")).toEqual(["items"]);

  // A second commit changing the handbook is a `source` change; once saved, the new handbook loads.
  const c2 = repo.commit({ "modules/kit/agents/kit-bot/AGENTS.md": "Handbook two." });
  const second = await fetchLocal(w.fetch, w.root, instance, "kit", c2);
  if ("refused" in second) throw new Error(second.refused);
  expect(second.digest).not.toBe(first.digest);
  reg = await w.reload(instance);
  expect(reg.modules.get("kit")?.dir).toBe(first.dir);
  expect(await w.pin("kit", { on: true, source: { repo: "acme/instance", path: "modules/kit", sha: c2, digest: second.digest } })).toMatchObject({ revision: expect.any(String) });
  reg = await w.reload(instance);
  const dir = reg.modules.get("kit")?.dir ?? "";
  expect(dir).toBe(second.dir);
  expect(readFileSync(join(dir, "agents", "kit-bot", "AGENTS.md"), "utf8")).toBe("Handbook two.");

  // A missing folder is fetched again from the instance sha; one whose files changed since approval is refused, and kit stays off.
  rmSync(join(second.dir, ".."), { recursive: true });
  expect((await w.reload(instance)).modules.get("kit")?.dir).toBe(second.dir);
  writeFileSync(join(second.dir, "agents", "kit-bot", "AGENTS.md"), "Tampered.");
  reg = await w.reload(instance);
  expect(reg.modules.has("kit")).toBe(false);
  expect(await w.row("kit")).toMatchObject({ state: "refused", why: expect.stringContaining("differ from the approved digest") });
  expect(await w.tools("kit")).toEqual([]);
});

test("a pin claims its name before an unpinned folder, and a module turned off keeps no agent", async () => {
  const w = await modulesWorld();
  const repo = fakeRepo();
  const instance = { url: repo.dir };
  const c1 = repo.commit(kitFiles("Pinned handbook."));
  const pinned = await fetchLocal(w.fetch, w.root, instance, "kit", c1);
  if ("refused" in pinned) throw new Error(pinned.refused);
  // A checkout of the same module, not the approved revision.
  const local = temp("ahq-local-");
  mkdirSync(join(local, "kit", "agents", "kit-bot"), { recursive: true });
  writeFileSync(join(local, "kit", "manifest.yaml"), kitFiles("")["modules/kit/manifest.yaml"]);
  writeFileSync(join(local, "kit", "agents", "kit-bot", "AGENTS.md"), "Checkout handbook.");
  await w.load({ local, pinned: [{ name: "kit", tier: "local", dir: pinned.dir }] });
  await w.pin("kit", { on: true, source: { repo: "acme/instance", path: "modules/kit", sha: c1, digest: pinned.digest } });
  const reg = await w.load({ local, pinned: await pinnedRoots(w.core.store, w.ws, { root: w.root, fetch: w.fetch, marketplaces: [], instance: () => instance }) });
  expect(reg.modules.get("kit")?.dir).toBe(pinned.dir);
  const enabled = async () => (await w.q("select enabled from core.agents where workspace_id = $1 and key = 'kit-bot'", [w.ws]))[0]?.enabled;
  expect(await enabled()).toBe(true);

  await w.pin("kit", { on: false, source: { repo: "acme/instance", path: "modules/kit", sha: c1, digest: pinned.digest } });
  const off = await w.load({ local, pinned: await pinnedRoots(w.core.store, w.ws, { root: w.root, fetch: w.fetch, marketplaces: [], instance: () => instance }) });
  expect(off.modules.has("kit")).toBe(false);
  expect(await enabled()).toBe(false);
  expect(await w.tools("kit")).toEqual([]);
  // On again: the pinned revision's agent and tools come back.
  await w.pin("kit", { on: true, source: { repo: "acme/instance", path: "modules/kit", sha: c1, digest: pinned.digest } });
  await w.load({ local, pinned: await pinnedRoots(w.core.store, w.ws, { root: w.root, fetch: w.fetch, marketplaces: [], instance: () => instance }) });
  expect(await enabled()).toBe(true);
  expect(await w.tools("kit")).toEqual(["items"]);
});

test("approving one module leaves another on its pin", async () => {
  const w = await modulesWorld();
  const repo = fakeRepo();
  const instance = { url: repo.dir };
  const c1 = repo.commit({ "modules/alpha/manifest.yaml": manifest("alpha"), "modules/alpha/notes.md": "a1", "modules/beta/manifest.yaml": manifest("beta"), "modules/beta/notes.md": "b1" });
  const pins: Record<string, { dir: string; digest: string }> = {};
  for (const name of ["alpha", "beta"]) {
    const got = await fetchLocal(w.fetch, w.root, instance, name, c1);
    if ("refused" in got) throw new Error(got.refused);
    pins[name] = got;
  }
  await w.load({ pinned: Object.entries(pins).map(([name, p]) => ({ name, tier: "local" as const, dir: p.dir })) });
  for (const [name, p] of Object.entries(pins)) await w.pin(name, { on: true, source: { repo: "acme/instance", path: `modules/${name}`, sha: c1, digest: p.digest } });

  const c2 = repo.commit({ "modules/alpha/notes.md": "a2", "modules/beta/notes.md": "b2" });
  const alpha2 = await fetchLocal(w.fetch, w.root, instance, "alpha", c2);
  if ("refused" in alpha2) throw new Error(alpha2.refused);
  await w.pin("alpha", { on: true, source: { repo: "acme/instance", path: "modules/alpha", sha: c2, digest: alpha2.digest } });

  const reg = await w.reload(instance);
  expect(readFileSync(join(reg.modules.get("alpha")?.dir ?? "", "notes.md"), "utf8")).toBe("a2");
  expect(reg.modules.get("beta")?.dir).toBe(pins.beta?.dir);
  expect(readFileSync(join(reg.modules.get("beta")?.dir ?? "", "notes.md"), "utf8")).toBe("b1");
});

// A marketplace repository with one good module, entries that must be refused, and a module whose tree holds a `..`
// entry (git stores one if asked; `git archive` would write it outside the folder).
function fakeMarketplace(): { url: string; sha: string; commit(files: Record<string, string>): string } {
  const repo = fakeRepo();
  const sha = repo.commit({
    "marketplace.json": JSON.stringify({
      plugins: [
        { name: "gadget", source: "./gadget" },
        { name: "branchy", source: { source: "git-subdir", url: "https://github.com/acme/mods.git", path: "branchy", sha: "main" } },
        { name: "shorty", source: { source: "git-subdir", url: "https://github.com/acme/mods.git", path: "shorty", sha: "abc1234" } },
        { name: "climber", source: "./../gadget" },
        { name: "elsewhere", source: { source: "git-subdir", url: "https://evil.example/mods.git", path: "x", sha: "a".repeat(40) } },
        { name: "nearby", source: { source: "url", url: repo.dir, sha: "a".repeat(40) } },
        { name: "sneaky", source: "./sneaky" },
        { name: "linky", source: "./linky" },
        { name: "subby", source: "./subby" },
        { name: "imposter", source: "./gadget" },
        { name: "packaged", source: { source: "npm", package: "gadget" } },
        { name: "Not A Name", source: "./gadget" },
        { name: "broken", source: "./broken" },
      ],
    }),
    "gadget/manifest.yaml": manifest("gadget"),
    "broken/manifest.yaml": manifest("broken", "connections:\n  wa:\n    transport: { kind: adapter, service: wa }\n    tools: { read: [list] }\n"),
  });
  const git = (...a: string[]) => sh(repo.dir, "git", ...a);
  const blob = (text: string) => {
    const f = join(repo.dir, ".blob");
    writeFileSync(f, text);
    return git("hash-object", "-w", f);
  };
  const mktree = (lines: string[]) => {
    writeFileSync(join(repo.dir, ".tree"), `${lines.join("\n")}\n`);
    return sh(repo.dir, "sh", "-c", "git mktree < .tree");
  };
  const up = mktree([`100644 blob ${blob("escaped")}\tevil`]);
  const sneaky = mktree([`100644 blob ${blob(manifest("sneaky"))}\tmanifest.yaml`, `040000 tree ${up}\t..`]);
  const linky = mktree([`100644 blob ${blob(manifest("linky"))}\tmanifest.yaml`, `120000 blob ${blob("/etc/passwd")}\tpasswd`]);
  const subby = mktree([`100644 blob ${blob(manifest("subby"))}\tmanifest.yaml`, `160000 commit ${sha}\tvendored`]);
  const rootLines = git("ls-tree", sha).split("\n");
  const tree = mktree([...rootLines, `040000 tree ${sneaky}\tsneaky`, `040000 tree ${linky}\tlinky`, `040000 tree ${subby}\tsubby`]);
  const crafted = git("commit-tree", tree, "-p", sha, "-m", "crafted");
  // `commit` moves the repository on with more files: the marketplace's next pin.
  return { url: repo.dir, sha: crafted, commit: repo.commit };
}

test("a pinned module installs from its sha", async () => {
  const w = await modulesWorld();
  const mkt = fakeMarketplace();
  w.setMarketplaces([{ name: "acme", source: { source: "url", url: mkt.url }, sha: mkt.sha }]);

  const listed = await w.call("GET", "/api/modules");
  expect(listed.status).toBe(200);
  expect(listed.body).toMatchObject({ library: [{ name: "gadget", marketplace: "acme", consent: { lines: [], needs: [] } }] });

  // The dialog's repository, folder and commit ride along: a listing that moved since is refused before anything is recorded.
  const shown = (listed.body as { library: { from: { url: string; path: string }; sha: string }[] }).library[0]!;
  for (const stale of [{ ...shown.from, sha: "a".repeat(40) }, { url: shown.from.url, path: "elsewhere", sha: shown.sha }]) {
    expect(await w.call("POST", "/api/library/install", { marketplace: "acme", name: "gadget", pin: stale })).toMatchObject({ status: 409, body: { code: "moved" } });
    expect(await w.row("gadget")).toBeUndefined();
  }
  // A request without the pin, or an older board tab's `sha` alone, is refused and records nothing.
  for (const body of [{ marketplace: "acme", name: "gadget" }, { marketplace: "acme", name: "gadget", sha: shown.sha }]) {
    await expect(w.call("POST", "/api/library/install", body)).rejects.toBeInstanceOf(InputError);
    expect(await w.row("gadget")).toBeUndefined();
  }
  const installed = await w.call("POST", "/api/library/install", { marketplace: "acme", name: "gadget", pin: { ...shown.from, sha: shown.sha } });
  expect(installed).toMatchObject({ status: 200, body: { revision: expect.any(String) } });
  const row = await w.row("gadget");
  // The approval carries the repository and folder the marketplace resolved, with the sha.
  expect(row).toMatchObject({ tier: "third-party", enabled: true, source: { marketplace: "acme", url: mkt.url, path: "gadget" } });
  const sha = String(row?.source?.sha);
  expect(sha).toMatch(/^[0-9a-f]{40}$/);
  const fetched = () => readdirSync(join(w.root, "third-party", "gadget"));
  expect(fetched()).toEqual([expect.stringMatching(new RegExp(`^${sha}-[0-9a-f]{16}$`))]);
  const reg = await w.load({ pinned: await pinnedRoots(w.core.store, w.ws, { root: w.root, fetch: w.fetch, marketplaces: [] }) });
  expect(reg.modules.get("gadget")?.tier).toBe("third-party");
  expect(await w.call("GET", "/api/modules")).toMatchObject({ body: { modules: [{ name: "gadget", on: true, running: true, tier: "third-party", requires: [], neededBy: [], advisories: [], newer: null }], library: [] } });


  const refusals: [string, string][] = [
    ["branchy", "40-character sha"],
    ["shorty", "40-character sha"],
    ["climber", "relative path inside the repository"],
    ["elsewhere", "https on github.com"],
    ["nearby", "https on github.com"],
    ["sneaky", "leave the folder"],
    ["linky", "symlinks and submodules are refused"],
    ["subby", "symlinks and submodules are refused"],
    ["imposter", "its manifest names gadget, not imposter"],
    ["packaged", "is not supported"],
  ];
  for (const [name, why] of refusals) {
    const r = await install(w, name);
    expect(r).toMatchObject({ status: 422, body: { code: "fetch_refused", why: expect.stringContaining(why) } });
    expect(await w.row(name)).toBeUndefined();
    expect(existsSync(join(w.root, "third-party", name))).toBe(false);
  }
  expect(existsSync(join(w.root, "..", "evil"))).toBe(false);
  const after = await w.load({ pinned: await pinnedRoots(w.core.store, w.ws, { root: w.root, fetch: w.fetch, marketplaces: [] }) });
  expect([...after.modules.keys()]).toEqual(["gadget"]);

  // A missing folder is fetched again at the pinned sha through its marketplace; with no marketplace it stays off.
  const acme = marketplacesOf([{ name: "acme", source: { source: "url", url: mkt.url }, sha: mkt.sha }]);
  rmSync(join(w.root, "third-party", "gadget"), { recursive: true });
  expect((await w.load({ pinned: await pinnedRoots(w.core.store, w.ws, { root: w.root, fetch: w.fetch, marketplaces: acme }) })).modules.has("gadget")).toBe(true);
  expect(fetched()).toEqual([expect.stringMatching(new RegExp(`^${sha}-`))]);
  rmSync(join(w.root, "third-party", "gadget"), { recursive: true });
  expect((await w.load({ pinned: await pinnedRoots(w.core.store, w.ws, { root: w.root, fetch: w.fetch, marketplaces: [] }) })).modules.has("gadget")).toBe(false);
  expect(await w.row("gadget")).toMatchObject({ state: "refused", why: expect.stringContaining("only at https") });

  // A marketplace pinned at a branch name is refused whole: nothing is listed or installed from it.
  w.setMarketplaces([{ name: "acme", source: { source: "url", url: mkt.url }, sha: "main" }]);
  expect(await w.call("GET", "/api/modules")).toMatchObject({ body: { library: [], problems: [expect.stringContaining("40-character sha")] } });
  expect(await install(w, "gadget")).toMatchObject({ status: 422, body: { why: expect.stringContaining("40-character sha") } });
}, 30_000);

test("what a marketplace lists is read from git once per pin: a second read spawns nothing, a moved pin reads again", async () => {
  const w = await modulesWorld();
  const mkt = fakeMarketplace();
  w.setMarketplaces([{ name: "acme", source: { source: "url", url: mkt.url }, sha: mkt.sha }]);
  let spawns = 0;
  w.fetch.run = async (argv, o) => {
    spawns++;
    const p = Bun.spawnSync(argv, { env: o.env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return Buffer.from(p.stdout);
  };
  const first = await w.call("GET", "/api/modules");
  expect(first.body).toMatchObject({ library: [{ name: "gadget" }] });
  const cold = spawns;
  expect(cold).toBeGreaterThan(0);
  const second = await w.call("GET", "/api/modules");
  expect(spawns).toBe(cold);
  expect(second.body).toEqual(first.body);
  // An install's own check of the listing is the same kept read.
  const shown = (first.body as { library: { from: { url: string; path: string }; sha: string }[] }).library[0]!;
  await w.call("POST", "/api/library/install", { marketplace: "acme", name: "gadget", pin: { ...shown.from, sha: shown.sha } });
  // The marketplace moves on: its new pin is read.
  const next = mkt.commit({ "extra/manifest.yaml": manifest("extra") });
  w.setMarketplaces([{ name: "acme", source: { source: "url", url: mkt.url }, sha: next }]);
  const before = spawns;
  await w.call("GET", "/api/modules");
  expect(spawns).toBeGreaterThan(before);
}, 60_000);

test("a saved marketplace at its sha lists its modules", async () => {
  const w = await modulesWorld();
  const mkt = fakeMarketplace();
  const url = "https://github.com/acme/market";
  await w.q("insert into core.marketplaces (workspace_id, name, url, sha) values ($1, 'acme', $2, $3)", [w.ws, url, mkt.sha]);
  // The saved https address is served from the local repository: nothing leaves the machine.
  const local: Run = async (argv, o) => {
    const p = Bun.spawnSync(argv.map((a) => (a === url ? mkt.url : a)), { env: o.env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return Buffer.from(p.stdout);
  };
  const got = await libraryListings(w.core.store, w.ws, { ...w.fetch, run: local });
  expect(got.listings).toEqual([{ name: "gadget", marketplace: "acme", title: "gadget", description: "A test module.", sha: mkt.sha, from: { url, path: "gadget" }, consent: { lines: [], needs: [], settings: [], sample: "", recipe: false } }]);
  expect(got.problems.length).toBeGreaterThan(0);
  // A module listed only as it would load: the consent is never built from a manifest the loader refuses.
  expect(got.problems.join("\n")).toContain("marketplace acme: broken not listed: its manifest would not load: connections.wa.transport.kind: adapter is not open to third-party modules");
}, 30_000);

test("an installed module moves to where its marketplace lists it now, and one already there is refused", async () => {
  const w = await modulesWorld();
  const mkt = fakeMarketplace();
  w.setMarketplaces([{ name: "acme", source: { source: "url", url: mkt.url }, sha: mkt.sha }]);
  expect((await install(w, "gadget")).status).toBe(200);
  const before = String((await w.row("gadget"))?.source?.sha);
  // The update names the pin the page showed: the one the module list carries as `newer`, or the listed one as of now.
  const shownPin = async (name: string) => ((await w.call("GET", "/api/modules")).body as { modules: { name: string; newer: { url: string; path: string; sha: string } | null }[] }).modules.find((m) => m.name === name)?.newer;
  const update = async (name: string, pin?: { url: string; path: string; sha: string } | null) => w.call("POST", "/api/modules/:name/update", { pin: pin ?? (await shownPin(name)) ?? (await w.listedPin(name, "acme")) ?? { url: "https://github.com/none/none", path: "", sha: "0".repeat(40) } }, { name });
  expect((await update("gadget")).body).toMatchObject({ code: "up_to_date" });
  expect((await update("nothing")).body).toMatchObject({ code: "unknown_module" });
  // The marketplace moves on: Update takes the module there, on as it was, and the revision is one Undo can take back.
  const moved = mkt.commit({ "gadget/manifest.yaml": manifest("gadget", "settings: {}\n") });
  w.setMarketplaces([{ name: "acme", source: { source: "url", url: mkt.url }, sha: moved }]);
  // The list says a newer version is there, and where, before the owner updates, and not after.
  const newer = await shownPin("gadget");
  expect(newer).toMatchObject({ path: "gadget", sha: expect.stringMatching(/^[0-9a-f]{40}$/) });
  // An update to a pin the marketplace no longer lists is refused, and the module stays where it was.
  expect(await update("gadget", { ...newer!, sha: "c".repeat(40) })).toMatchObject({ status: 409, body: { code: "moved" } });
  expect(String((await w.row("gadget"))?.source?.sha)).toBe(before);
  expect(await update("gadget")).toMatchObject({ status: 200, body: { revision: expect.any(String) } });
  expect(await w.call("GET", "/api/modules")).toMatchObject({ body: { modules: [{ name: "gadget", newer: null }] } });
  const after = await w.row("gadget");
  expect(after).toMatchObject({ enabled: true, source: { marketplace: "acme", path: "gadget" } });
  expect(String(after?.source?.sha)).not.toBe(before);
  expect((await update("gadget")).body).toMatchObject({ code: "up_to_date" });
  // Off stays off.
  await w.pin("gadget", { on: false, source: (await w.row("gadget"))?.source });
  const evenLater = mkt.commit({ "gadget/manifest.yaml": manifest("gadget", "settings: {}\n# again\n") });
  w.setMarketplaces([{ name: "acme", source: { source: "url", url: mkt.url }, sha: evenLater }]);
  expect((await update("gadget")).status).toBe(200);
  expect(await w.row("gadget")).toMatchObject({ enabled: false });
}, 60_000);

test("a branch or commit of a marketplace resolves to the commit it names and its date", async () => {
  const w = await modulesWorld();
  const repo = fakeRepo();
  const first = repo.commit({ "marketplace.json": "{}" }, 20);
  const url = "https://github.com/acme/market";
  // The https address is served from the local repository: nothing leaves the machine.
  const local: Run = async (argv, o) => {
    const p = Bun.spawnSync(argv.map((a) => (a === url ? repo.dir : a)), { env: o.env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return Buffer.from(p.stdout);
  };
  const route = moduleRoutes({ store: w.core.store, settings: w.core.settings, modules: { registry: () => undefined, catalogue: () => [], marketplaces: async () => [] }, fetch: { ...w.fetch, run: local }, root: w.root }).find((r) => r.path === "/api/marketplaces/resolve");
  if (!route) throw new Error("no resolve route");
  const resolve = async (input: unknown, user: typeof w.ownerId | null = w.ownerId) => {
    const out = await route.handle({ ws: w.ws, ...(user ? { user } : {}), via: "board", input, params: {}, req: new Request("http://board.test/") });
    return isRefusal(out) ? { status: statusOf(out.code), body: refusalBody(out) } : { status: 200, body: route.output.parse(JSON.parse(JSON.stringify(out))) };
  };
  const got = await resolve({ url });
  expect(got).toMatchObject({ status: 200, body: { sha: first } });
  expect(Date.now() - new Date((got.body as { date: string }).date).getTime()).toBeGreaterThan(19 * 864e5);
  const second = repo.commit({ "marketplace.json": '{"plugins":[]}' }, 8);
  expect(await resolve({ url, ref: "main" })).toMatchObject({ status: 200, body: { sha: second } });
  // A same-day commit is never pinned from a branch: the newest one at least 7 days old is. A sha the owner names is their own pin.
  const fresh = repo.commit({ "marketplace.json": '{"plugins":[{}]}' });
  expect(await resolve({ url, ref: "main" })).toMatchObject({ status: 200, body: { sha: second } });
  expect(await resolve({ url, ref: fresh })).toMatchObject({ status: 200, body: { sha: fresh } });
  expect(await resolve({ url, ref: first })).toMatchObject({ status: 200, body: { sha: first } });
  expect(await resolve({ url, ref: "no-such-branch" })).toMatchObject({ status: 422, body: { code: "fetch_refused" } });
  // The address is held to the same rules as a saved marketplace's; a ref can't be an option.
  expect(await resolve({ url: "http://github.com/acme/market" })).toMatchObject({ status: 422, body: { code: "invalid" } });
  await expect(resolve({ url, ref: "--upload-pack=x" })).rejects.toThrow();

  // A name saved and removed earlier keeps its revision: the resolve answers it, and an add based on it lands (one based on 0 conflicts).
  const save = (value: { url: string; sha: string } | null, base: number) => w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "marketplace", name: "acme" }, value, base }], "board");
  expect(isRefusal(await save({ url, sha: first }, 0))).toBe(false);
  expect(isRefusal(await save(null, 1))).toBe(false);
  expect(await resolve({ url, name: "acme" })).toMatchObject({ status: 200, body: { rev: 2 } });
  expect(await resolve({ url })).toMatchObject({ status: 200, body: { rev: 0 } });
  // A name in use is refused, so adding never silently replaces a saved source.
  expect(isRefusal(await save({ url, sha: first }, 2))).toBe(false);
  expect(await resolve({ url, name: "acme" })).toMatchObject({ status: 422, body: { code: "name_taken" } });
  expect(isRefusal(await save(null, 3))).toBe(false);
  expect(await save({ url, sha: first }, 0)).toMatchObject({ code: "stale_base" });
  expect(isRefusal(await save({ url, sha: first }, 4))).toBe(false);
}, 30_000);

test("the credential helper and local paths reach only a repository the owner named", async () => {
  const w = await modulesWorld();
  const repo = fakeRepo();
  const sha = repo.commit({ "manifest.yaml": manifest("probe") });
  const seen: string[][] = [];
  const tokens: string[] = [];
  // Records every git command; a network fetch fails here instead of leaving the machine.
  const recording: Run = async (argv, o) => {
    seen.push(argv);
    if (argv.includes("fetch")) tokens.push(o.env.AIDENHQ_GIT_TOKEN ?? "");
    if (argv.includes("fetch") && argv.some((a) => a.startsWith("https://"))) throw new Error("offline");
    const p = Bun.spawnSync(argv, { env: o.env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return Buffer.from(p.stdout);
  };
  const f: FetchOpts = { ...w.fetch, credential: async () => "owner-token", run: recording };
  const fetches = () => seen.filter((a) => a.includes("fetch"));

  expect(await fetchThirdParty(f, w.root, "probe", { url: repo.dir, path: "", sha, owned: true })).toEqual({ dir: expect.stringContaining(join(w.root, "third-party", "probe", `${sha}-`)) });
  for (const a of fetches()) expect(a).toContain("protocol.file.allow=always");
  // The install's credential reaches a repository the owner named, in the environment and never on argv.
  expect(tokens.length).toBeGreaterThan(0);
  expect(tokens.every((t) => t === "owner-token")).toBe(true);
  expect(seen.flat().some((a) => a.includes("owner-token"))).toBe(false);

  seen.length = 0;
  tokens.length = 0;
  expect(await fetchThirdParty(f, w.root, "remote", { url: "https://github.com/acme/remote.git", path: "", sha: "b".repeat(40) })).toMatchObject({ refused: expect.any(String) });
  expect(fetches().length).toBeGreaterThan(0);
  for (const a of fetches()) {
    expect(a).toContain("credential.helper=");
    expect(a).toContain("protocol.file.allow=never");
    expect(a).toContain("protocol.allow=never");
    expect(a).toContain("--no-recurse-submodules");
  }
  expect(tokens.every((t) => t === "")).toBe(true);

  // A well-formed sha the repository doesn't hold is refused.
  expect(await fetchThirdParty(f, w.root, "probe", { url: repo.dir, path: "", sha: "c".repeat(40), owned: true })).toMatchObject({ refused: expect.stringContaining("has no commit") });
  expect(readdirSync(join(w.root, "third-party", "probe")).filter((d) => d.startsWith("c".repeat(40)))).toEqual([]);

  // A local path not named by the owner is not readable at all.
  seen.length = 0;
  const other = fakeRepo();
  const otherSha = other.commit({ "manifest.yaml": manifest("other") });
  expect(await fetchThirdParty(f, w.root, "other", { url: other.dir, path: "", sha: otherSha })).toMatchObject({ refused: expect.any(String) });
  expect(existsSync(join(w.root, "third-party", "other"))).toBe(false);
});

test("a fetchLocal of an owned instance repository carries the credential", async () => {
  const w = await modulesWorld();
  const repo = fakeRepo();
  const sha = repo.commit({ "modules/kit/manifest.yaml": manifest("kit") });
  const seen: string[][] = [];
  const tokens: string[] = [];
  const record = (argv: string[], env: Record<string, string>) => {
    seen.push(argv);
    if (argv.includes("fetch")) tokens.push(env.AIDENHQ_GIT_TOKEN ?? "");
  };
  // Serves the instance repository from the local one; a network fetch fails here instead of leaving the machine.
  const served: Run = async (argv, o) => {
    record(argv, o.env);
    if (argv.includes("fetch") && argv.some((a) => a.startsWith("https://"))) throw new Error("offline");
    const p = Bun.spawnSync(argv, { env: o.env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return Buffer.from(p.stdout);
  };
  const f: FetchOpts = { ...w.fetch, credential: async () => "owner-token", run: served };
  const fetches = () => seen.filter((a) => a.includes("fetch"));

  // The instance repository is the owner's own: the fetch keeps the file protocol and the credential helper open.
  expect(await fetchLocal(f, w.root, { url: repo.dir }, "kit", sha)).toMatchObject({ dir: expect.stringContaining(join(w.root, "local", "kit")) });
  expect(fetches().length).toBeGreaterThan(0);
  for (const a of fetches()) {
    expect(a).toContain("protocol.file.allow=always");
    expect(a).toContain("protocol.allow=never");
    expect(a).toContain("protocol.https.allow=always");
    expect(a).toContain("credential.helper=");
  }
  expect(tokens.length).toBeGreaterThan(0);
  expect(tokens.every((t) => t === "owner-token")).toBe(true);
  expect(seen.flat().some((a) => a.includes("owner-token"))).toBe(false);

  // At the https address the install's credential travels in the environment, never on argv.
  seen.length = 0;
  tokens.length = 0;
  const url = "https://github.com/acme/instance";
  const local: Run = async (argv, o) => {
    record(argv, o.env);
    const p = Bun.spawnSync(argv.map((a) => (a === url ? repo.dir : a)), { env: o.env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return Buffer.from(p.stdout);
  };
  expect(await fetchLocal({ ...f, run: local }, w.root, { url }, "kit", sha)).toMatchObject({ dir: expect.any(String) });
  expect(tokens.length).toBeGreaterThan(0);
  expect(tokens.every((t) => t === "owner-token")).toBe(true);
  expect(seen.flat().some((a) => a.includes("owner-token"))).toBe(false);
});

test("an unowned source never reads a credentialed fetch's cache or installed tree", async () => {
  const w = await modulesWorld();
  const repo = fakeRepo();
  const sha = repo.commit({ "manifest.yaml": manifest("probe"), "copy/manifest.yaml": manifest("copy") });
  const url = "https://github.com/acme/private";
  // GitHub serves the private repository only to the install's credential: an uncredentialed fetch fails as it would for real.
  const served: Run = async (argv, o) => {
    if (argv.includes("fetch") && argv.some((a) => a === url) && !o.env.AIDENHQ_GIT_TOKEN) throw new Error("offline");
    const p = Bun.spawnSync(argv.map((a) => (a === url ? repo.dir : a)), { env: o.env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return Buffer.from(p.stdout);
  };
  const f: FetchOpts = { ...w.fetch, credential: async () => "owner-token", run: served };
  expect(await fetchThirdParty(f, w.root, "probe", { url, path: "", sha, owned: true })).toMatchObject({ dir: expect.any(String) });
  const owned = join(w.root, "third-party", "probe");
  expect(existsSync(owned)).toBe(true);

  // The same name, folder, URL and sha from a source nobody named the owner: refused, never served out of the owned tree.
  expect(await fetchThirdParty(f, w.root, "probe", { url, path: "", sha })).toMatchObject({ refused: expect.any(String) });
  expect(existsSync(join(w.root, "third-party", ".public", "probe"))).toBe(false);
  expect(existsSync(owned)).toBe(true);

  // A different folder at the same URL and sha is fetched too, never read out of the owned cache.
  expect(await fetchThirdParty(f, w.root, "copy", { url, path: "copy", sha })).toMatchObject({ refused: expect.any(String) });
  expect(existsSync(join(w.root, "third-party", ".public", "copy"))).toBe(false);
});

test("an owned fetch reuses the git cache an install made before the trust split", async () => {
  const w = await modulesWorld();
  const repo = fakeRepo();
  const sha = repo.commit({ "manifest.yaml": manifest("probe") });
  const url = "https://github.com/acme/legacy-cache";
  const key = createHash("sha256").update(url).digest("hex").slice(0, 16);
  const legacy = join(w.fetch.cacheDir, "git", `${key}.git`);
  mkdirSync(dirname(legacy), { recursive: true });
  sh(dirname(legacy), "git", "clone", "-q", "--bare", repo.dir, legacy);
  const offline: Run = async (argv, o) => {
    if (argv.includes("fetch")) throw new Error("offline");
    const p = Bun.spawnSync(argv, { env: o.env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return Buffer.from(p.stdout);
  };
  expect(await fetchThirdParty({ ...w.fetch, run: offline }, w.root, "probe", { url, path: "", sha, owned: true })).toMatchObject({ dir: expect.any(String) });
  expect(existsSync(legacy)).toBe(false);
  expect(existsSync(join(w.fetch.cacheDir, "git", "owned", `${key}.git`))).toBe(true);
});

test("the checkpoint's settle moves a git cache from before the trust split to the owned cache, never the public one", async () => {
  const w = await modulesWorld();
  const git = join(w.fetch.cacheDir, "git");
  for (const d of ["0123456789abcdef.git", "fedcba9876543210.git", "owned/fedcba9876543210.git", "public/0123456789abcdef.git"]) mkdirSync(join(git, d), { recursive: true });
  for (const d of ["0123456789abcdef.git", "owned/fedcba9876543210.git"]) writeFileSync(join(git, d, "HEAD"), d);
  expect(settleUnsplitCaches(w.fetch.cacheDir)).toBe(2);
  expect(readdirSync(git).sort()).toEqual(["owned", "public"]);
  // The one the owned cache lacked moved there; one it already held stays as it was.
  expect(readFileSync(join(git, "owned", "0123456789abcdef.git", "HEAD"), "utf8")).toBe("0123456789abcdef.git");
  expect(readFileSync(join(git, "owned", "fedcba9876543210.git", "HEAD"), "utf8")).toBe("owned/fedcba9876543210.git");
  expect(existsSync(join(git, "public", "0123456789abcdef.git", "HEAD"))).toBe(false);
  expect(settleUnsplitCaches(w.fetch.cacheDir)).toBe(0);
});

test("an unowned pin keeps loading from a tree installed before the trust split", async () => {
  const w = await modulesWorld();
  const sha = "b".repeat(40);
  const url = "https://github.com/acme/mods.git";
  const mkt = temp("ahq-mkt-");
  const marketplaces = marketplacesOf([{ name: "acme", source: { source: "url", url: mkt }, sha: "a".repeat(40) }]);
  // A pre-split install left the public tree at the shared path; its git cache is gone.
  const tree = `${sha}-${createHash("sha256").update(`${url}\0gadget`).digest("hex").slice(0, 16)}`;
  const legacy = join(w.root, "third-party", "gadget", tree);
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "manifest.yaml"), manifest("gadget"));
  await w.q(
    "insert into core.modules (workspace_id, name, tier, digest, state, why, enabled, source) values ($1, 'gadget', 'third-party', $2, 'refused', 'installed: it starts when the module host loads it', true, $3)",
    [w.ws, `git:${sha}`, JSON.stringify({ marketplace: "acme", url, path: "gadget", sha })],
  );

  const offline: Run = async (argv, o) => {
    if (argv.includes("fetch")) throw new Error("offline");
    const p = Bun.spawnSync(argv, { env: o.env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return Buffer.from(p.stdout);
  };
  const reg = await w.load({ pinned: await pinnedRoots(w.core.store, w.ws, { root: w.root, fetch: { ...w.fetch, run: offline }, marketplaces }) });
  expect(reg.modules.get("gadget")?.tier).toBe("third-party");
  expect(reg.modules.get("gadget")?.dir).toBe(legacy);
});

test("a marketplace's own repository listed as a remote source installs and loads as the owner's", async () => {
  const w = await modulesWorld();
  const url = "https://github.com/acme/mkt.git";
  const mkt = fakeRepo();
  const gadgetSha = mkt.commit({ "gadget/manifest.yaml": manifest("gadget") });
  const mktSha = mkt.commit({
    "marketplace.json": JSON.stringify({ plugins: [{ name: "gadget", source: { source: "git-subdir", url, path: "gadget", sha: gadgetSha } }] }),
  });
  // The owner's marketplace is reachable at its https address; the fetch under test may reach only that address.
  w.fetch.run = async (argv, o) => {
    const p = Bun.spawnSync(argv.map((a) => (a === url ? mkt.dir : a)), { env: o.env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return Buffer.from(p.stdout);
  };
  w.setMarketplaces([{ name: "acme", source: { source: "url", url }, sha: mktSha }]);
  expect((await install(w, "gadget")).status).toBe(200);
  expect(readdirSync(join(w.root, "third-party", "gadget"))).toHaveLength(1);

  const offline: Run = async (argv, o) => {
    if (argv.includes("fetch")) throw new Error("offline");
    const p = Bun.spawnSync(argv, { env: o.env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return Buffer.from(p.stdout);
  };
  const marketplaces = marketplacesOf([{ name: "acme", source: { source: "url", url }, sha: mktSha }]);
  const reg = await w.load({ pinned: await pinnedRoots(w.core.store, w.ws, { root: w.root, fetch: { ...w.fetch, run: offline }, marketplaces }) });
  expect(reg.modules.get("gadget")?.dir).toContain(join("third-party", "gadget"));

  // A tree installed while the pin was public still loads after the marketplace's URL makes the pin owned.
  const tree = readdirSync(join(w.root, "third-party", "gadget"))[0]!;
  const publicRoot = join(w.root, "third-party", ".public", "gadget");
  mkdirSync(publicRoot, { recursive: true });
  renameSync(join(w.root, "third-party", "gadget", tree), join(publicRoot, tree));
  const again = await w.load({ pinned: await pinnedRoots(w.core.store, w.ws, { root: w.root, fetch: { ...w.fetch, run: offline }, marketplaces }) });
  expect(again.modules.get("gadget")?.dir).toBe(join(publicRoot, tree));
});

test("an agent turning on an installed third-party module waits for the owner, before the host has loaded it", async () => {
  const w = await modulesWorld();
  const mkt = fakeMarketplace();
  w.setMarketplaces([{ name: "acme", source: { source: "url", url: mkt.url }, sha: mkt.sha }]);
  expect((await install(w, "gadget")).status).toBe(200);
  const source: unknown = (await w.row("gadget"))?.source;
  await w.pin("gadget", { on: false, source: (await w.row("gadget"))?.source });

  const agent = await w.agent("aiden");
  for (const t of ["change_settings", "change_authority"]) await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', $3)", [w.ws, agent, t]);
  const results: ToolResult[] = [];
  const rev = (await w.core.settings.read(w.ws, [{ kind: "module", module: "gadget" }]))[0]?.rev ?? 0;
  const args = { changes: [{ subject: { kind: "module", module: "gadget" }, value: { on: true, source }, base: rev }] };
  w.bodies.set(agent, async (ctx) => (results.push(await ctx.tool("change", { connection: "core", tool: "change_authority", args })), {}));
  const task = await w.task(agent);
  // The registry knows nothing of gadget yet; its row says third-party, so the reviewer's approve goes to the owner.
  await until("an owner decision", async () => (await w.q("select 1 from core.decisions where state = 'pending' and write_id in (select id from core.writes where task_id = $1)", [task])).length > 0);
  expect(await w.row("gadget")).toMatchObject({ enabled: false });
});

test("a missing third-party folder comes back from the approved source, never the marketplace's current listing", async () => {
  const w = await modulesWorld();
  const repo = fakeRepo();
  const plugins = (folder: string) => JSON.stringify({ plugins: [{ name: "gadget", source: `./${folder}` }] });
  // At the approved commit the repository also holds a decoy claiming the same name.
  const s1 = repo.commit({ "marketplace.json": plugins("gadget"), "gadget/manifest.yaml": manifest("gadget"), "gadget/notes.md": "approved", "decoy/manifest.yaml": manifest("gadget"), "decoy/notes.md": "decoy" });
  w.setMarketplaces([{ name: "acme", source: { source: "url", url: repo.dir }, sha: s1 }]);
  expect(await install(w, "gadget")).toMatchObject({ status: 200 });
  expect((await w.row("gadget"))?.source).toEqual({ marketplace: "acme", url: repo.dir, path: "gadget", sha: s1 });

  // The marketplace moves on and now lists gadget at the decoy folder; the cached tree is gone.
  const s2 = repo.commit({ "marketplace.json": plugins("decoy") });
  const moved = marketplacesOf([{ name: "acme", source: { source: "url", url: repo.dir }, sha: s2 }]);
  rmSync(join(w.root, "third-party", "gadget"), { recursive: true });
  const reg = await w.load({ pinned: await pinnedRoots(w.core.store, w.ws, { root: w.root, fetch: w.fetch, marketplaces: moved }) });
  expect(readFileSync(join(reg.modules.get("gadget")?.dir ?? "", "notes.md"), "utf8")).toBe("approved");

  // With its marketplace gone the pin recovers as a public source would, so a local path is refused by the host check.
  rmSync(join(w.root, "third-party", "gadget"), { recursive: true });
  const orphan = await pinnedRoots(w.core.store, w.ws, { root: w.root, fetch: w.fetch, marketplaces: [] });
  expect(orphan.find((x) => x.name === "gadget")).toMatchObject({ refused: expect.stringContaining("only at https") });

  // Two sources at one sha never share a folder: the decoy fetched under the same name lands beside it.
  const decoy = await fetchThirdParty(w.fetch, w.root, "gadget", { url: repo.dir, path: "decoy", sha: s1, owned: true });
  if ("refused" in decoy) throw new Error(decoy.refused);
  expect(decoy.dir).not.toBe(reg.modules.get("gadget")?.dir);
  expect(readFileSync(join(decoy.dir, "notes.md"), "utf8")).toBe("decoy");
});

test("a listing too long to pin is refused before anything is fetched or recorded", async () => {
  const w = await modulesWorld();
  const repo = fakeRepo();
  const deep = `${"d".repeat(150)}/${"e".repeat(155)}`;
  const s = repo.commit({ "marketplace.json": JSON.stringify({ plugins: [{ name: "gadget", source: `./${deep}` }] }), [`${deep}/manifest.yaml`]: manifest("gadget") });
  w.setMarketplaces([{ name: "acme", source: { source: "url", url: repo.dir }, sha: s }]);
  expect(await install(w, "gadget")).toMatchObject({ status: 422, body: { code: "fetch_refused", why: expect.stringContaining("too long to pin") } });
  expect(await w.row("gadget")).toBeUndefined();
  expect(existsSync(join(w.root, "third-party", "gadget"))).toBe(false);
});

test("suggestions offer only official modules that are off, run something and whose needed connections are connected", async () => {
  const official = temp("ahq-cat-");
  const put = (name: string, extra: string) => {
    mkdirSync(join(official, name), { recursive: true });
    writeFileSync(join(official, name, "manifest.yaml"), manifest(name, extra));
  };
  const conn = (...names: string[]) => `connections:\n${names.map((n) => `  ${n}:\n    transport: { kind: http, base: 'https://x.test', auth: none }\n    tools: { read: [t] }\n`).join("")}`;
  const routine = (status = "active") => `uses: { gmail: read }\nroutines:\n  r:\n    title: R\n    agent: a\n    description: d\n    status: ${status}\n`;
  put("mailbox", conn("gmail", "docs"));
  put("digest", `kind: recipe\nneeds: [mailbox]\n${routine()}`);
  put("by-connection", `kind: recipe\nneeds: [gmail]\n${routine()}`);
  put("optional-only", `kind: recipe\nneeds: [mailbox?]\n${routine()}`);
  put("other", `kind: recipe\nneeds: [elsewhere]\n${routine()}`);
  put("two", `kind: recipe\nneeds: [mailbox, elsewhere]\n${routine()}`);
  put("with-optional", `kind: recipe\nneeds: [mailbox, side?]\n${routine()}`);
  put("side", conn("sidec"));
  put("paused", `kind: recipe\nneeds: [mailbox]\n${routine("paused")}`);
  const facts = catalogue(official);
  const off = new Set(facts.map((f) => f.name));
  const names = (connected: string[], o = off) => suggestions(facts, o, new Set(connected)).map((s) => s.name);
  expect(names([])).toEqual([]);
  // A module's need is every one of its connections: the module being on with one of two connected is not enough.
  expect(names(["gmail"])).toEqual(["by-connection"]);
  expect(names(["gmail", "docs"])).toEqual(["by-connection", "digest", "with-optional"]);
  expect(suggestions(facts, off, new Set(["gmail", "docs"])).find((s) => s.name === "digest")).toMatchObject({ title: "digest", because: ["mailbox"] });
  // An optional need never holds a routine, so it is not read.
  expect(names(["gmail", "docs"])).toContain("with-optional");
  // One already on is never offered again, and at most three are offered.
  expect(names(["gmail", "docs"], new Set(["by-connection"]))).toEqual(["by-connection"]);
  for (const n of ["a", "b", "c"]) put(n, `kind: recipe\nneeds: [mailbox]\n${routine()}`);
  expect(suggestions(catalogue(official), new Set(catalogue(official).map((f) => f.name)), new Set(["gmail", "docs"]))).toHaveLength(3);
});

test("GET /api/library/suggestions reads the catalogue, the off official modules and their connections", async () => {
  const w = await modulesWorld();
  const official = temp("ahq-cat-");
  mkdirSync(join(official, "mailbox"), { recursive: true });
  mkdirSync(join(official, "digest"), { recursive: true });
  writeFileSync(join(official, "mailbox", "manifest.yaml"), manifest("mailbox", "connections:\n  gmail:\n    transport: { kind: http, base: 'https://x.test', auth: none }\n    tools: { read: [t] }\n"));
  writeFileSync(join(official, "digest", "manifest.yaml"), manifest("digest", "kind: recipe\nneeds: [mailbox]\nuses: { gmail: read }\nroutines:\n  r:\n    title: R\n    agent: a\n    description: d\n"));
  const routes = moduleRoutes({ store: w.core.store, settings: w.core.settings, modules: { registry: () => undefined, catalogue: () => catalogue(official), marketplaces: async () => [] }, fetch: w.fetch, root: w.root });
  const get = async () => {
    const r = routes.find((x) => x.method === "GET" && x.path === "/api/library/suggestions");
    if (!r) throw new Error("no route");
    return z.object({ suggestions: z.array(z.object({ name: z.string(), rev: z.number(), because: z.array(z.string()), title: z.string(), description: z.string() })) }).parse(await r.handle({ ws: w.ws, user: w.ownerId, via: "board", input: {}, params: {}, req: new Request("http://board.test/") }));
  };
  const module = (name: string, enabled: boolean, tier = "official") => w.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, $2, $3, 'd', 'loaded', $4)", [w.ws, name, tier, enabled]);
  await module("mailbox", true);
  await module("digest", false);
  expect((await get()).suggestions).toEqual([]);
  await w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'gmail', 'mailbox', '{\"kind\":\"kernel\"}', 'connected')", [w.ws]);
  expect((await get()).suggestions).toEqual([{ name: "digest", rev: 0, because: ["mailbox"], title: "digest", description: "A test module." }]);
  // A provider turned off leaves its connection row connected; it counts for nothing.
  await w.q("update core.modules set enabled = false where workspace_id = $1 and name = 'mailbox'", [w.ws]);
  expect((await get()).suggestions).toEqual([]);
  await w.q("update core.modules set enabled = true where workspace_id = $1 and name = 'mailbox'", [w.ws]);
  // A module of the same name that is not official (local or third-party) is never offered.
  await w.q("update core.modules set tier = 'local' where workspace_id = $1 and name = 'digest'", [w.ws]);
  expect((await get()).suggestions).toEqual([]);
  await w.q("update core.modules set tier = 'official', enabled = true where workspace_id = $1 and name = 'digest'", [w.ws]);
  expect((await get()).suggestions).toEqual([]);
});
