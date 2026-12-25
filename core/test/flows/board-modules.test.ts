import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { boardPart } from "../../src/board/index.ts";
import { listedAt, marketplacesOf, savedMarketplaces, settleUnsplitCaches, suggestions, type FetchOpts, type ModuleHostOpts, type Registry } from "../../src/modhost/index.ts";
import type { ModuleFacts, SettingsPorts } from "../../src/settings/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { boardCaller } from "../board-world.ts";
import { world } from "../fixture.ts";
import { hostWorld, loadedHost, loadOnce, localDigestOf } from "../modhost-world.ts";
import { until } from "../until.ts";

type Run = NonNullable<FetchOpts["run"]>;
type ModuleDirs = ModuleHostOpts["dirs"];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

/** The official catalogue as a host reads it from the folder it starts on (a world of its own: the folder's modules load there). */
async function catalogueOf(official: string) {
  const x = await world();
  try {
    return (await loadedHost(x, { official })).catalogue();
  } finally {
    await x.close();
  }
}

/** The install as the dialog sends it: the repository, folder and commit the listing showed (a made-up pin when nothing is listed). */
async function install(w: Awaited<ReturnType<typeof libraryWorld>>, name: string, marketplace = "acme") {
  const library = ((await w.call("GET", "/api/modules")).body as { library: { name: string; marketplace: string; sha: string; from: { url: string; path: string } }[] }).library;
  const l = library.find((x) => x.name === name && x.marketplace === marketplace);
  // A listing the Library leaves out (it cannot be fetched) is installed at the pin its marketplace gives it, so the refusal under test is the fetch's own.
  const pin = l ? { ...l.from, sha: l.sha } : ((await w.listedPin(name, marketplace)) ?? { url: "https://github.com/none/none", path: "", sha: "0".repeat(40) });
  return w.call("POST", "/api/library/install", { marketplace, name, pin, consent: {} });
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
const MARKET = "https://github.com/acme/market";
const manifest = (name: string, extra = "") => `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: ${name}\ntitle: ${name}\ndescription: A test module.\n${extra}`;

// The core with a stand-in registry binding: the settings ports see the modules the last load found, as the runtime binds them.
async function modulesWorld() {
  let registry: Registry | undefined;
  const facts = (): ModuleFacts[] =>
    [...(registry?.modules.values() ?? [])].map((m) => ({ name: m.name, tier: m.tier, requires: [], settings: {}, writeTools: [], safeguard: false, ownerGranted: false, foreign: false, validates: false, secrets: {} }));
  const ports: SettingsPorts = { modules: () => facts() };
  // The AI reviewer approves everything: only the rating decides whether the owner is asked.
  const w = await world({ settings: ports, review: async () => ({ decision: "approve", reason: "looks fine" }) });
  cleanups.push(() => w.close());
  const root = temp("ahq-data-modules-");
  const fetch: FetchOpts = { cacheDir: temp("ahq-cache-") };
  const official = temp("ahq-official-");
  // A start of the module host as production does it: it resolves every enabled module's saved pin itself (the saved marketplaces
  // and `instance` say where from), then loads.
  const load = async (dirs: Partial<ModuleDirs> = {}, pins?: ModuleHostOpts["pins"]) => {
    const loaded = await loadOnce(w, { official, ...dirs }, pins);
    registry = loaded;
    return loaded;
  };
  const reload = (o: { instance?: { url: string }; fetch?: FetchOpts; dirs?: Partial<ModuleDirs> } = {}) =>
    load(o.dirs, { root, fetch: o.fetch ?? fetch, ...(o.instance ? { instance: () => o.instance } : {}) });
  // The owner's saved marketplaces, as the host reads them at a start.
  const saveMarketplaces = async (list: { name: string; url: string; sha: string }[]) => {
    await w.q("delete from core.marketplaces where workspace_id = $1", [w.ws]);
    for (const m of list) await w.q("insert into core.marketplaces (workspace_id, name, url, sha) values ($1, $2, $3, $4)", [w.ws, m.name, m.url, m.sha]);
  };
  // A local module's pin at an instance commit: the digest the owner approves and the folder the host places it in.
  const localPin = async (name: string, sha: string, url: string) => {
    const got = await localDigestOf(w, { root, fetch }, name, sha, url);
    if ("refused" in got) throw new Error(got.refused);
    return { digest: got.digest, dir: join(root, "local", name, got.digest.slice("sha256:".length), "module") };
  };
  const pin = async (name: string, value: unknown) => {
    const cur = (await w.core.settings.read(w.ws, [{ kind: "module", module: name }]))[0];
    return w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "module", module: name }, value, base: cur?.rev ?? 0 }], "board");
  };
  const tools = async (connection: string) => (await w.q("select tool from core.tools where workspace_id = $1 and connection = $2", [w.ws, connection])).map((r) => r.tool);
  const row = async (name: string) => (await w.q("select tier, state, why, enabled, source from core.modules where workspace_id = $1 and name = $2", [w.ws, name]))[0];
  return { ...w, root, fetch, load, reload, saveMarketplaces, localPin, pin, row, tools };
}

/**
 * The Library as the owner's page uses it: a running core whose Board serves the routes over HTTP and whose module host fetches at the
 * pins and marketplaces saved in the database. `serve` answers a repository's https address from a local folder; `reload` is a start of
 * another host on the same database (a restart's load), whose registry it answers.
 */
async function libraryWorld(o: { official?: string } = {}) {
  const root = temp("ahq-data-modules-");
  const fetch: FetchOpts = { cacheDir: temp("ahq-cache-") };
  const official = o.official ?? temp("ahq-official-");
  // The AI reviewer approves everything: only the rating decides whether the owner is asked.
  const w = await hostWorld({ dirs: { official }, pins: { root, fetch }, parts: { board: boardPart }, withBoard: { listen: { port: 0, hostname: "127.0.0.1" }, library: { root, fetch } }, review: async () => ({ decision: "approve", reason: "looks fine" }) });
  cleanups.push(() => w.close());
  const board = boardCaller(w);
  const call = (method: "GET" | "POST", path: string, input: Record<string, unknown> = {}, params: Record<string, string> = {}) => board.call(method, path, { input, params });
  const reload = (o: { fetch?: FetchOpts } = {}) => loadOnce(w, { official }, { root, fetch: o.fetch ?? fetch });
  // The owner's saved marketplaces, as the host and the page read them.
  const saveMarketplaces = async (list: { name: string; url: string; sha: string }[]) => {
    await w.q("delete from core.marketplaces where workspace_id = $1", [w.ws]);
    for (const m of list) await w.q("insert into core.marketplaces (workspace_id, name, url, sha) values ($1, $2, $3, $4)", [w.ws, m.name, m.url, m.sha]);
  };
  const pin = async (name: string, value: unknown) => {
    const cur = (await w.core.settings.read(w.ws, [{ kind: "module", module: name }]))[0];
    return w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "module", module: name }, value, base: cur?.rev ?? 0 }], "board");
  };
  const row = async (name: string) => (await w.q("select tier, state, why, enabled, source from core.modules where workspace_id = $1 and name = $2", [w.ws, name]))[0];
  const listedPin = async (name: string, marketplace: string) => {
    const m = marketplacesOf(saved).find((x) => x.name === marketplace);
    const at = m ? await listedAt(fetch, m, name) : undefined;
    return at && !("refused" in at) ? { url: at.url, path: at.path, sha: at.sha } : undefined;
  };
  let saved: Awaited<ReturnType<typeof savedMarketplaces>> = [];
  const setMarketplaces = async (list: { name: string; url: string; sha: string }[]) => {
    await saveMarketplaces(list);
    saved = await savedMarketplaces(w.core.store, w.ws);
  };
  // An https address the test names is served from a local repository: nothing leaves the machine.
  const served: Record<string, string> = {};
  const serve = (url: string, dir: string) => {
    served[url] = dir;
    fetch.run = async (argv, o) => {
      const p = Bun.spawnSync(argv.map((a) => served[a] ?? a), { env: o.env, stdin: "ignore" });
      if (p.exitCode !== 0) throw new Error(p.stderr.toString());
      return Buffer.from(p.stdout);
    };
  };
  return { ...w, root, fetch, serve, call, reload, saveMarketplaces, pin, row, listedPin, setMarketplaces };
}

const kitFiles = (handbook: string) => ({
  "modules/kit/manifest.yaml": manifest(
    "kit",
    "agents:\n  kit-bot: { name: Kit Bot }\npages:\n  kit: { title: Kit, icon: chat, order: 1, connection: kit, view: 'ui://kit/page' }\nconnections:\n  kit:\n    transport: { kind: http, base: 'https://kit.test/api', auth: { kind: none } }\n    tools: { read: [items] }\n",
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
  const first = await w.localPin("kit", c1, instance.url);
  // The module and the rules its agents use, nothing else from the instance repo.
  expect(readFileSync(join(first.dir, "..", "rules", "kit-bot.md"), "utf8")).toBe("Instance rules for Kit Bot.");
  expect(existsSync(join(first.dir, "..", "rules", "someone-else.md"))).toBe(false);

  let reg = await w.load({ pinned: [{ name: "kit", tier: "local", dir: first.dir }] });
  const kit = reg.modules.get("kit");
  expect(kit?.tier).toBe("local");
  expect(Object.keys(kit?.manifest.agents ?? {})).toEqual(["kit-bot"]);
  expect(kit?.manifest.pages).toBeDefined();
  expect((await w.q("select rules from core.agents where workspace_id = $1 and key = 'kit-bot'", [w.ws]))[0]?.rules).toBe("Instance rules for Kit Bot.");

  expect(await w.pin("kit", { on: true, source: { repo: "acme/instance", path: "modules/kit", sha: c1, digest: first.digest } })).toMatchObject({ revision: expect.any(String) });
  reg = await w.reload({ instance });
  expect(reg.modules.get("kit")?.dir).toBe(first.dir);
  expect(await w.tools("kit")).toEqual(["items"]);

  // Off, it isn't started and nothing still recorded reaches it; on again, it is back at its pin.
  await w.pin("kit", { on: false, source: { repo: "acme/instance", path: "modules/kit", sha: c1, digest: first.digest } });
  reg = await w.reload({ instance });
  expect(reg.modules.has("kit")).toBe(false);
  expect(await w.tools("kit")).toEqual([]);
  await w.pin("kit", { on: true, source: { repo: "acme/instance", path: "modules/kit", sha: c1, digest: first.digest } });
  reg = await w.reload({ instance });
  expect(reg.modules.get("kit")?.dir).toBe(first.dir);
  expect(await w.tools("kit")).toEqual(["items"]);

  // A second commit changing the handbook is a `source` change; once saved, the new handbook loads.
  const c2 = repo.commit({ "modules/kit/agents/kit-bot/AGENTS.md": "Handbook two." });
  const second = await w.localPin("kit", c2, instance.url);
  expect(second.digest).not.toBe(first.digest);
  reg = await w.reload({ instance });
  expect(reg.modules.get("kit")?.dir).toBe(first.dir);
  expect(await w.pin("kit", { on: true, source: { repo: "acme/instance", path: "modules/kit", sha: c2, digest: second.digest } })).toMatchObject({ revision: expect.any(String) });
  reg = await w.reload({ instance });
  const dir = reg.modules.get("kit")?.dir ?? "";
  expect(dir).toBe(second.dir);
  expect(readFileSync(join(dir, "agents", "kit-bot", "AGENTS.md"), "utf8")).toBe("Handbook two.");

  // A missing folder is fetched again from the instance sha; one whose files changed since approval is refused, and kit stays off.
  rmSync(join(second.dir, ".."), { recursive: true });
  expect((await w.reload({ instance })).modules.get("kit")?.dir).toBe(second.dir);
  writeFileSync(join(second.dir, "agents", "kit-bot", "AGENTS.md"), "Tampered.");
  reg = await w.reload({ instance });
  expect(reg.modules.has("kit")).toBe(false);
  expect(await w.row("kit")).toMatchObject({ state: "refused", why: expect.stringContaining("differ from the approved digest") });
  expect(await w.tools("kit")).toEqual([]);
});

test("a pin claims its name before an unpinned folder, and a module turned off keeps no agent", async () => {
  const w = await modulesWorld();
  const repo = fakeRepo();
  const instance = { url: repo.dir };
  const c1 = repo.commit(kitFiles("Pinned handbook."));
  const pinned = await w.localPin("kit", c1, instance.url);
  // A checkout of the same module, not the approved revision.
  const local = temp("ahq-local-");
  mkdirSync(join(local, "kit", "agents", "kit-bot"), { recursive: true });
  writeFileSync(join(local, "kit", "manifest.yaml"), kitFiles("")["modules/kit/manifest.yaml"]);
  writeFileSync(join(local, "kit", "agents", "kit-bot", "AGENTS.md"), "Checkout handbook.");
  await w.load({ local, pinned: [{ name: "kit", tier: "local", dir: pinned.dir }] });
  await w.pin("kit", { on: true, source: { repo: "acme/instance", path: "modules/kit", sha: c1, digest: pinned.digest } });
  const reg = await w.reload({ dirs: { local }, instance });
  expect(reg.modules.get("kit")?.dir).toBe(pinned.dir);
  const enabled = async () => (await w.q("select enabled from core.agents where workspace_id = $1 and key = 'kit-bot'", [w.ws]))[0]?.enabled;
  expect(await enabled()).toBe(true);

  await w.pin("kit", { on: false, source: { repo: "acme/instance", path: "modules/kit", sha: c1, digest: pinned.digest } });
  const off = await w.reload({ dirs: { local }, instance });
  expect(off.modules.has("kit")).toBe(false);
  expect(await enabled()).toBe(false);
  expect(await w.tools("kit")).toEqual([]);
  // On again: the pinned revision's agent and tools come back.
  await w.pin("kit", { on: true, source: { repo: "acme/instance", path: "modules/kit", sha: c1, digest: pinned.digest } });
  await w.reload({ dirs: { local }, instance });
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
    pins[name] = await w.localPin(name, c1, instance.url);
  }
  await w.load({ pinned: Object.entries(pins).map(([name, p]) => ({ name, tier: "local" as const, dir: p.dir })) });
  for (const [name, p] of Object.entries(pins)) await w.pin(name, { on: true, source: { repo: "acme/instance", path: `modules/${name}`, sha: c1, digest: p.digest } });

  const c2 = repo.commit({ "modules/alpha/notes.md": "a2", "modules/beta/notes.md": "b2" });
  const alpha2 = await w.localPin("alpha", c2, instance.url);
  await w.pin("alpha", { on: true, source: { repo: "acme/instance", path: "modules/alpha", sha: c2, digest: alpha2.digest } });

  const reg = await w.reload({ instance });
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
  const w = await libraryWorld();
  const mkt = fakeMarketplace();
  const mktUrl = "https://github.com/acme/market";
  w.serve(mktUrl, mkt.url);
  await w.setMarketplaces([{ name: "acme", url: mktUrl, sha: mkt.sha }]);

  const listed = await w.call("GET", "/api/modules");
  expect(listed.status).toBe(200);
  expect(listed.body).toMatchObject({ library: [{ name: "gadget", marketplace: "acme", from: { url: mktUrl, path: "gadget" }, consent: { lines: [], needs: [] } }] });
  // A module is listed only as it would load: the consent is never built from a manifest the loader refuses.
  expect((listed.body as { problems: string[] }).problems.join("\n")).toContain("marketplace acme: broken not listed: its manifest would not load: connections.wa.transport.kind: adapter runs outside the sandbox");

  // The dialog's repository, folder and commit ride along: a listing that moved since is refused before anything is recorded.
  const shown = (listed.body as { library: { from: { url: string; path: string }; sha: string }[] }).library[0]!;
  for (const stale of [{ ...shown.from, sha: "a".repeat(40) }, { url: shown.from.url, path: "elsewhere", sha: shown.sha }]) {
    expect(await w.call("POST", "/api/library/install", { marketplace: "acme", name: "gadget", pin: stale, consent: {} })).toMatchObject({ status: 409, body: { code: "moved" } });
    expect(await w.row("gadget")).toBeUndefined();
  }
  // A request without the pin, or an older board tab's `sha` alone, is refused and records nothing.
  for (const body of [{ marketplace: "acme", name: "gadget" }, { marketplace: "acme", name: "gadget", sha: shown.sha }]) {
    expect((await w.call("POST", "/api/library/install", body)).status).toBe(400);
    expect(await w.row("gadget")).toBeUndefined();
  }
  const installed = await w.call("POST", "/api/library/install", { marketplace: "acme", name: "gadget", pin: { ...shown.from, sha: shown.sha }, consent: {} });
  expect(installed).toMatchObject({ status: 200, body: { revision: expect.any(String) } });
  const row = await w.row("gadget");
  // The approval carries the repository and folder the marketplace resolved, with the sha.
  expect(row).toMatchObject({ tier: "third-party", enabled: true, source: { marketplace: "acme", url: mktUrl, path: "gadget" } });
  const sha = String(row?.source?.sha);
  expect(sha).toMatch(/^[0-9a-f]{40}$/);
  const fetched = () => readdirSync(join(w.root, "third-party", "gadget"));
  expect(fetched()).toEqual([expect.stringMatching(new RegExp(`^${sha}-[0-9a-f]{16}$`))]);
  const reg = await w.reload();
  expect(reg.modules.get("gadget")?.tier).toBe("third-party");
  // The running host starts it on its own, from the install's event.
  await until("the host runs gadget", async () => ((await w.call("GET", "/api/modules")).body as { modules: { name: string; running: boolean }[] }).modules.find((m) => m.name === "gadget")?.running === true || undefined);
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
  const after = await w.reload();
  expect([...after.modules.keys()]).toEqual(["gadget"]);

  // A missing folder is fetched again at the pinned sha through its marketplace; with no marketplace it stays off.
  await w.saveMarketplaces([{ name: "acme", url: mktUrl, sha: mkt.sha }]);
  rmSync(join(w.root, "third-party", "gadget"), { recursive: true });
  expect((await w.reload()).modules.has("gadget")).toBe(true);
  expect(fetched()).toEqual([expect.stringMatching(new RegExp(`^${sha}-`))]);
  rmSync(join(w.root, "third-party", "gadget"), { recursive: true });
  await w.saveMarketplaces([]);
  expect((await w.reload()).modules.has("gadget")).toBe(false);
  expect(await w.row("gadget")).toMatchObject({ state: "refused" });
}, 30_000);

test("what a marketplace lists is read from git once per pin: a second read spawns nothing, a moved pin reads again", async () => {
  const w = await libraryWorld();
  const mkt = fakeMarketplace();
  await w.setMarketplaces([{ name: "acme", url: MARKET, sha: mkt.sha }]);
  let spawns = 0;
  w.fetch.run = async (argv, o) => {
    spawns++;
    const p = Bun.spawnSync(argv.map((a) => (a === MARKET ? mkt.url : a)), { env: o.env, stdin: "ignore" });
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
  await w.call("POST", "/api/library/install", { marketplace: "acme", name: "gadget", pin: { ...shown.from, sha: shown.sha }, consent: {} });
  // The marketplace moves on: its new pin is read.
  const next = mkt.commit({ "extra/manifest.yaml": manifest("extra") });
  await w.setMarketplaces([{ name: "acme", url: MARKET, sha: next }]);
  const before = spawns;
  await w.call("GET", "/api/modules");
  expect(spawns).toBeGreaterThan(before);
}, 60_000);

test("an installed module moves to where its marketplace lists it now, and one already there is refused", async () => {
  const w = await libraryWorld();
  const mkt = fakeMarketplace();
  w.serve(MARKET, mkt.url);
  await w.setMarketplaces([{ name: "acme", url: MARKET, sha: mkt.sha }]);
  expect((await install(w, "gadget")).status).toBe(200);
  const before = String((await w.row("gadget"))?.source?.sha);
  // The update names the pin the page showed: the one the module list carries as `newer`, or the listed one as of now.
  const shownPin = async (name: string) => ((await w.call("GET", "/api/modules")).body as { modules: { name: string; newer: { url: string; path: string; sha: string } | null }[] }).modules.find((m) => m.name === name)?.newer;
  const update = async (name: string, pin?: { url: string; path: string; sha: string } | null) => w.call("POST", "/api/modules/:name/update", { pin: pin ?? (await shownPin(name)) ?? (await w.listedPin(name, "acme")) ?? { url: "https://github.com/none/none", path: "", sha: "0".repeat(40) }, consent: {} }, { name });
  expect((await update("gadget")).body).toMatchObject({ code: "up_to_date" });
  expect((await update("nothing")).body).toMatchObject({ code: "unknown_module" });
  // The marketplace moves on: Update takes the module there, on as it was, and the revision is one Undo can take back.
  const moved = mkt.commit({ "gadget/manifest.yaml": manifest("gadget", "settings: {}\n") });
  await w.setMarketplaces([{ name: "acme", url: MARKET, sha: moved }]);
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
  await w.setMarketplaces([{ name: "acme", url: MARKET, sha: evenLater }]);
  expect((await update("gadget")).status).toBe(200);
  expect(await w.row("gadget")).toMatchObject({ enabled: false });
}, 60_000);

test("a branch or commit of a marketplace resolves to the commit it names and its date", async () => {
  const w = await libraryWorld();
  const repo = fakeRepo();
  const first = repo.commit({ "marketplace.json": "{}" }, 20);
  const url = "https://github.com/acme/market";
  // The https address is served from the local repository: nothing leaves the machine.
  const local: Run = async (argv, o) => {
    const p = Bun.spawnSync(argv.map((a) => (a === url ? repo.dir : a)), { env: o.env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return Buffer.from(p.stdout);
  };
  w.fetch.run = local;
  const resolve = (input: Record<string, unknown>) => w.call("POST", "/api/marketplaces/resolve", input);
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
  expect((await resolve({ url, ref: "--upload-pack=x" })).status).toBe(400);

  // A name saved and removed earlier keeps its revision: the resolve answers it, and an add based on it lands (one based on 0 conflicts).
  // A marketplace is pinned at a commit: a branch name is refused and nothing is stored.
  const named = (sha: string) => w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "marketplace", name: "branchy" }, value: { url, sha }, base: 0 }], "board");
  const branch = await named("main");
  expect(branch).toMatchObject({ code: expect.any(String), why: expect.stringContaining("branchy: sha") });
  expect((await w.q("select 1 from core.marketplaces where workspace_id = $1 and name = 'branchy'", [w.ws])).length).toBe(0);
  const save = (value: { url: string; sha: string } | null, base: number) => w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "marketplace", name: "acme" }, value, base }], "board");
  expect(await save({ url, sha: first }, 0)).toMatchObject({ revision: expect.any(String) });
  expect(await save(null, 1)).toMatchObject({ revision: expect.any(String) });
  expect(await resolve({ url, name: "acme" })).toMatchObject({ status: 200, body: { rev: 2 } });
  expect(await resolve({ url })).toMatchObject({ status: 200, body: { rev: 0 } });
  // A name in use is refused, so adding never silently replaces a saved source.
  expect(await save({ url, sha: first }, 2)).toMatchObject({ revision: expect.any(String) });
  expect(await resolve({ url, name: "acme" })).toMatchObject({ status: 422, body: { code: "name_taken" } });
  expect(await save(null, 3)).toMatchObject({ revision: expect.any(String) });
  expect(await save({ url, sha: first }, 0)).toMatchObject({ code: "stale_base" });
  expect(await save({ url, sha: first }, 4)).toMatchObject({ revision: expect.any(String) });
}, 30_000);

// Every git fetch a run saw: the repository address it named, the credential in its environment, and its argv.
function watching(serve: (argv: string[], url: string | undefined, token: string) => string[] | undefined) {
  const fetches: { url: string | undefined; token: string; argv: string[] }[] = [];
  const run: Run = async (argv, o) => {
    const url = argv.find((a) => a.startsWith("https://"));
    const token = o.env.AIDENHQ_GIT_TOKEN ?? "";
    if (argv.includes("fetch")) fetches.push({ url, token, argv });
    const served = serve(argv, url, token);
    if (!served) throw new Error("offline");
    const p = Bun.spawnSync(served, { env: o.env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return Buffer.from(p.stdout);
  };
  return { run, fetches };
}

test("the install's credential reaches only a repository the owner named, in the environment and never on argv", async () => {
  const w = await libraryWorld();
  const url = "https://github.com/acme/market";
  const remote = "https://github.com/acme/remote.git";
  const mkt = fakeRepo();
  mkt.commit({ "gadget/manifest.yaml": manifest("gadget") });
  const sha = mkt.commit({
    "marketplace.json": JSON.stringify({
      plugins: [
        { name: "gadget", source: "./gadget" },
        // The marketplace's own repository at a commit it doesn't hold, and a repository nobody named the owner.
        { name: "held", source: { source: "git-subdir", url, path: "gadget", sha: "c".repeat(40) } },
        { name: "remote", source: { source: "git-subdir", url: remote, path: "mod", sha: "b".repeat(40) } },
      ],
    }),
  });
  await w.setMarketplaces([{ name: "acme", url, sha }]);
  const seen = watching((argv, u) => (u === url ? argv.map((a) => (a === url ? mkt.dir : a)) : u === remote ? undefined : argv));
  w.fetch.credential = async () => "owner-token";
  w.fetch.run = seen.run;

  const listed = await w.call("GET", "/api/modules");
  expect(listed.body).toMatchObject({ library: [{ name: "gadget" }] });
  expect((listed.body as { problems: string[] }).problems.join("\n")).toContain("has no commit");
  expect((await install(w, "gadget")).status).toBe(200);

  const own = seen.fetches.filter((f) => f.url === url);
  expect(own.length).toBeGreaterThan(0);
  for (const f of own) {
    expect(f.token).toBe("owner-token");
    expect(f.argv).toContain("protocol.https.allow=always");
    expect(f.argv).toContain("credential.helper=");
  }
  const theirs = seen.fetches.filter((f) => f.url === remote);
  expect(theirs.length).toBeGreaterThan(0);
  for (const f of theirs) {
    expect(f.token).toBe("");
    expect(f.argv).toContain("credential.helper=");
    expect(f.argv).toContain("protocol.file.allow=never");
    expect(f.argv).toContain("protocol.allow=never");
    expect(f.argv).toContain("--no-recurse-submodules");
  }
  expect(seen.fetches.flatMap((f) => f.argv).some((a) => a.includes("owner-token"))).toBe(false);
  expect(readdirSync(join(w.root, "third-party", "gadget"))).toHaveLength(1);
});

test("an instance repository's local module is fetched with the install's credential in the environment, never on argv", async () => {
  const w = await modulesWorld();
  const repo = fakeRepo();
  const sha = repo.commit({ "modules/kit/manifest.yaml": manifest("kit") });
  const pinsWith = (run: Run) => ({ root: w.root, fetch: { ...w.fetch, credential: async () => "owner-token", run } });
  // The instance repository is the owner's own: the fetch keeps the file protocol and the credential helper open.
  const local = watching((argv) => argv);
  expect(await localDigestOf(w, pinsWith(local.run), "kit", sha, repo.dir)).toMatchObject({ digest: expect.stringMatching(/^sha256:/) });
  expect(local.fetches.length).toBeGreaterThan(0);
  for (const f of local.fetches) {
    expect(f.argv).toContain("protocol.file.allow=always");
    expect(f.argv).toContain("protocol.allow=never");
    expect(f.argv).toContain("protocol.https.allow=always");
    expect(f.argv).toContain("credential.helper=");
    expect(f.token).toBe("owner-token");
  }
  expect(local.fetches.flatMap((f) => f.argv).some((a) => a.includes("owner-token"))).toBe(false);

  // At the https address the credential travels the same way.
  const url = "https://github.com/acme/instance";
  const remote = watching((argv) => argv.map((a) => (a === url ? repo.dir : a)));
  rmSync(join(w.root, "local"), { recursive: true, force: true });
  expect(await localDigestOf(w, pinsWith(remote.run), "kit", sha, url)).toMatchObject({ digest: expect.any(String) });
  expect(remote.fetches.length).toBeGreaterThan(0);
  for (const f of remote.fetches) expect(f.token).toBe("owner-token");
  expect(remote.fetches.flatMap((f) => f.argv).some((a) => a.includes("owner-token"))).toBe(false);
});

test("an unowned source never reads a credentialed fetch's cache or installed tree", async () => {
  const w = await libraryWorld();
  const priv = "https://github.com/acme/private";
  const other = "https://github.com/acme/other";
  const repo = fakeRepo();
  const sha = repo.commit({ "marketplace.json": JSON.stringify({ plugins: [{ name: "probe", source: "./probe" }] }), "probe/manifest.yaml": manifest("probe") });
  const second = fakeRepo();
  const secondSha = second.commit({ "marketplace.json": JSON.stringify({ plugins: [{ name: "probe", source: { source: "git-subdir", url: priv, path: "probe", sha } }] }) });
  await w.setMarketplaces([
    { name: "acme", url: priv, sha },
    { name: "other", url: other, sha: secondSha },
  ]);
  // GitHub serves the private repository only to the install's credential: an uncredentialed fetch fails as it would for real.
  const seen = watching((argv, u, token) => (u === priv && !token ? undefined : argv.map((a) => (a === priv ? repo.dir : a === other ? second.dir : a))));
  w.fetch.credential = async (u) => (u === priv ? "owner-token" : undefined);
  w.fetch.run = seen.run;
  expect((await install(w, "probe", "acme")).status).toBe(200);
  const owned = join(w.root, "third-party", "probe");
  expect(existsSync(owned)).toBe(true);

  // The same folder, URL and sha from a marketplace that doesn't own it: refused, never served out of the owned cache or tree.
  const before = seen.fetches.length;
  expect(await install(w, "probe", "other")).toMatchObject({ status: 422, body: { code: "fetch_refused" } });
  // It really went to the repository without the credential, and the module stays the first marketplace's.
  expect(seen.fetches.slice(before).some((f) => f.url === priv && f.token === "")).toBe(true);
  expect(await w.row("probe")).toMatchObject({ source: { marketplace: "acme" } });
  expect(existsSync(join(w.root, "third-party", ".public", "probe"))).toBe(false);
  expect(existsSync(owned)).toBe(true);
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
  await w.saveMarketplaces([{ name: "acme", url: "https://github.com/acme/market", sha: "a".repeat(40) }]);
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
  const reg = await w.reload({ fetch: { ...w.fetch, run: offline } });
  expect(reg.modules.get("gadget")?.tier).toBe("third-party");
  expect(reg.modules.get("gadget")?.dir).toBe(legacy);
});

test("a marketplace's own repository listed as a remote source installs and loads as the owner's", async () => {
  const w = await libraryWorld();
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
  await w.setMarketplaces([{ name: "acme", url, sha: mktSha }]);
  expect((await install(w, "gadget")).status).toBe(200);
  expect(readdirSync(join(w.root, "third-party", "gadget"))).toHaveLength(1);

  const offline: Run = async (argv, o) => {
    if (argv.includes("fetch")) throw new Error("offline");
    const p = Bun.spawnSync(argv, { env: o.env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return Buffer.from(p.stdout);
  };
  await w.saveMarketplaces([{ name: "acme", url, sha: mktSha }]);
  const reg = await w.reload({ fetch: { ...w.fetch, run: offline } });
  expect(reg.modules.get("gadget")?.dir).toContain(join("third-party", "gadget"));

  // A tree installed while the pin was public still loads after the marketplace's URL makes the pin owned.
  const tree = readdirSync(join(w.root, "third-party", "gadget"))[0]!;
  const publicRoot = join(w.root, "third-party", ".public", "gadget");
  mkdirSync(publicRoot, { recursive: true });
  renameSync(join(w.root, "third-party", "gadget", tree), join(publicRoot, tree));
  const again = await w.reload({ fetch: { ...w.fetch, run: offline } });
  expect(again.modules.get("gadget")?.dir).toBe(join(publicRoot, tree));
});

test("an agent turning on an installed third-party module waits for the owner, before the host has loaded it", async () => {
  const w = await libraryWorld();
  const mkt = fakeMarketplace();
  w.serve(MARKET, mkt.url);
  await w.setMarketplaces([{ name: "acme", url: MARKET, sha: mkt.sha }]);
  expect((await install(w, "gadget")).status).toBe(200);
  const source: unknown = (await w.row("gadget"))?.source;
  await w.pin("gadget", { on: false, source: (await w.row("gadget"))?.source });
  // Off, the host has let it go: the owner's decision rests on its row's tier alone.
  await w.host.converge();
  expect(w.host.registry.modules.has("gadget")).toBe(false);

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
  const w = await libraryWorld();
  const repo = fakeRepo();
  const url = "https://github.com/acme/market";
  w.serve(url, repo.dir);
  const plugins = (folder: string) => JSON.stringify({ plugins: [{ name: "gadget", source: `./${folder}` }] });
  // At the approved commit the repository also holds a decoy claiming the same name.
  const s1 = repo.commit({ "marketplace.json": plugins("gadget"), "gadget/manifest.yaml": manifest("gadget"), "gadget/notes.md": "approved", "decoy/manifest.yaml": manifest("gadget"), "decoy/notes.md": "decoy" });
  await w.setMarketplaces([{ name: "acme", url, sha: s1 }]);
  expect(await install(w, "gadget")).toMatchObject({ status: 200 });
  expect((await w.row("gadget"))?.source).toEqual({ marketplace: "acme", url, path: "gadget", sha: s1, consent: {} });

  // The marketplace moves on and now lists gadget at the decoy folder; the cached tree is gone.
  const s2 = repo.commit({ "marketplace.json": plugins("decoy") });
  await w.saveMarketplaces([{ name: "acme", url, sha: s2 }]);
  rmSync(join(w.root, "third-party", "gadget"), { recursive: true });
  const reg = await w.reload();
  expect(readFileSync(join(reg.modules.get("gadget")?.dir ?? "", "notes.md"), "utf8")).toBe("approved");

  // With its marketplace gone the pin recovers as a public source would, so a local path is refused by the host check.
  rmSync(join(w.root, "third-party", "gadget"), { recursive: true });
  await w.saveMarketplaces([]);
  expect((await w.reload()).modules.has("gadget")).toBe(false);
  expect(await w.row("gadget")).toMatchObject({ state: "refused" });
});

test("a listing too long to pin is refused before anything is fetched or recorded", async () => {
  const w = await libraryWorld();
  const repo = fakeRepo();
  const deep = `${"d".repeat(150)}/${"e".repeat(155)}`;
  const s = repo.commit({ "marketplace.json": JSON.stringify({ plugins: [{ name: "gadget", source: `./${deep}` }] }), [`${deep}/manifest.yaml`]: manifest("gadget") });
  w.serve(MARKET, repo.dir);
  await w.setMarketplaces([{ name: "acme", url: MARKET, sha: s }]);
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
  const conn = (...names: string[]) => `connections:\n${names.map((n) => `  ${n}:\n    transport: { kind: http, base: 'https://x.test', auth: { kind: none } }\n    tools: { read: [t] }\n`).join("")}`;
  const recipe = (needs: string, status = "active") => `recipe:\n  needs: ${needs}\n  uses: { gmail: read }\nroutines:\n  r:\n    title: R\n    agent: a\n    description: d\n    status: ${status}\n`;
  put("mailbox", conn("gmail", "docs"));
  put("digest", recipe("[mailbox]"));
  put("by-connection", recipe("[gmail]"));
  put("optional-only", recipe("[mailbox?]"));
  put("other", recipe("[elsewhere]"));
  put("two", recipe("[mailbox, elsewhere]"));
  put("with-optional", recipe("[mailbox, side?]"));
  put("side", conn("sidec"));
  put("paused", recipe("[mailbox]", "paused"));
  const catalogue = () => catalogueOf(official);
  const facts = await catalogue();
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
  for (const n of ["a", "b", "c"]) put(n, recipe("[mailbox]"));
  const all = await catalogue();
  expect(suggestions(all, new Set(all.map((f) => f.name)), new Set(["gmail", "docs"]))).toHaveLength(3);
});

test("GET /api/library/suggestions reads the catalogue, the off official modules and their connections", async () => {
  const official = temp("ahq-cat-");
  mkdirSync(join(official, "mailbox"), { recursive: true });
  mkdirSync(join(official, "digest"), { recursive: true });
  writeFileSync(join(official, "mailbox", "manifest.yaml"), manifest("mailbox", "connections:\n  gmail:\n    transport: { kind: http, base: 'https://x.test', auth: { kind: none } }\n    tools: { read: [t] }\n"));
  writeFileSync(join(official, "digest", "manifest.yaml"), manifest("digest", "recipe:\n  needs: [mailbox]\n  uses: { gmail: read }\nroutines:\n  r:\n    title: R\n    agent: a\n    description: d\n"));
  const w = await libraryWorld({ official });
  const get = async () => ((await w.call("GET", "/api/library/suggestions")).body as { suggestions: unknown[] }).suggestions;
  const set = (name: string, enabled: boolean, tier = "official") => w.q("update core.modules set enabled = $3, tier = $4 where workspace_id = $1 and name = $2", [w.ws, name, enabled, tier]);
  const connection = (status: string) => w.q("update core.connections set status = $2 where workspace_id = $1 and name = 'gmail'", [w.ws, status]);
  await set("mailbox", true);
  await set("digest", false);
  await connection("needs_connect");
  expect(await get()).toEqual([]);
  await connection("connected");
  expect(await get()).toEqual([{ name: "digest", rev: 0, because: ["mailbox"], title: "digest", description: "A test module.", turnOn: { also: [], connect: [] } }]);
  // A provider turned off leaves its connection row connected; it counts for nothing.
  await set("mailbox", false);
  expect(await get()).toEqual([]);
  await set("mailbox", true);
  // A module of the same name that is not official (local or third-party) is never offered.
  await set("digest", false, "local");
  expect(await get()).toEqual([]);
  await set("digest", true);
  expect(await get()).toEqual([]);
});

// The install and update dialogs show the effective access (the install run here and rolled back); the confirmation carries what
// was shown, saved with the pin, and a publish that would hand out more is refused until the owner reviews it again.
test("consent shown is consent held: a drift since the preview refuses, a retry or restart still refuses, and a review at the same pin loads", async () => {
  const official = temp("ahq-official-");
  // An official peer whose default grant (or a tool's access) moves between the preview and the install.
  const peer = (o: { grant?: boolean; readIsWrite?: boolean } = {}) => {
    mkdirSync(join(official, "peer"), { recursive: true });
    writeFileSync(
      join(official, "peer", "manifest.yaml"),
      manifest(
        "peer",
        `connections:\n  peer:\n    transport: { kind: http, base: 'https://peer.test/api', auth: { kind: none } }\n    tools: { read: [${o.readIsWrite ? "" : "peer_read"}], write: [peer_write${o.readIsWrite ? ", peer_read" : ""}], destructive: [] }\n    sends:\n      peer_write: { none: "test writes carry no words" }\n${o.readIsWrite ? '      peer_read: { none: "test writes carry no words" }\n' : ""}${o.grant ? "default_grants:\n  - { id: chase, tools: [peer.peer_write], when: { fields: { key: chase-bot } } }\n" : ""}`,
      ),
    );
  };
  peer();
  const w = await libraryWorld({ official });
  const repo = fakeRepo();
  const sha = repo.commit({
    "marketplace.json": JSON.stringify({ plugins: [{ name: "chaser", source: "./chaser" }] }),
    "chaser/manifest.yaml": manifest("chaser", "agents:\n  chase-bot: { name: Chase Bot, connections: { chase: read, 'peer?': [peer_read] } }\nconnections:\n  chase:\n    transport: { kind: http, base: 'https://chase.test/api', auth: { kind: none } }\n    tools: { read: [items] }\n"),
    "chaser/agents/chase-bot/AGENTS.md": "# Chase\n\nYou chase.\n",
  });
  w.serve(MARKET, repo.dir);
  await w.setMarketplaces([{ name: "acme", url: MARKET, sha }]);
  await w.reload();
  const pin = (await w.listedPin("chaser", "acme"))!;
  const grants = async () => (await w.q("select g.connection || '.' || g.tool as t from core.grants g join core.agents a on a.id = g.agent_id where a.key = 'chase-bot' order by 1")).map((r) => String(r.t));
  // A restart's load, and the running host taking the peer's new revision as a live publish does.
  const restart = async () => {
    const reg = await w.reload();
    const p = reg.modules.get("peer");
    if (p) expect(await w.host.publish(p)).toEqual({ ok: true });
  };
  const head = async () => (await w.q("select position from events.heads where workspace_id = $1", [w.ws]))[0]?.position;

  // The preview records nothing and appends no event.
  const before = await head();
  const shown = await w.call("POST", "/api/library/consent", { marketplace: "acme", name: "chaser", pin });
  expect(shown).toMatchObject({ status: 200, body: { effective: { "chase-bot": ["chase.items:read", "peer.peer_read:read"] } } });
  expect((shown.body as { consent: { lines: { text: string }[] } }).consent.lines.map((l) => l.text)).toContain("Chase Bot can read peer");
  expect(await w.row("chaser")).toBeUndefined();
  expect(await head()).toEqual(before);
  // The modules list runs no preview: it never names an agent's effective access.
  expect(JSON.stringify((await w.call("GET", "/api/modules")).body)).not.toContain("peer.peer_read:read");

  // The peer starts granting the candidate's agent a write before the owner presses Install: the install is refused.
  peer({ grant: true });
  await restart();
  const effective = (shown.body as { effective: Record<string, string[]> }).effective;
  expect((await w.call("POST", "/api/library/install", { marketplace: "acme", name: "chaser", pin, consent: effective })).status).toBe(200);
  expect((await w.row("chaser"))?.source?.consent).toEqual(effective);
  await w.reload();
  expect(await w.row("chaser")).toMatchObject({ state: "refused", why: expect.stringContaining("access_changed") });
  expect(await grants()).toEqual([]);
  // A retry, or a restart, without a review refuses again: the same digest is checked every time.
  await w.reload();
  expect(await w.row("chaser")).toMatchObject({ state: "refused", why: expect.stringContaining("access_changed") });

  // Reviewed again at the same pin: the new consent is saved (not up_to_date), and the module loads with it.
  const again = await w.call("POST", "/api/modules/:name/consent", { pin }, { name: "chaser" });
  const wider = (again.body as { effective: Record<string, string[]> }).effective;
  expect(wider["chase-bot"]).toContain("peer.peer_write:write");
  const reviewed = await w.call("POST", "/api/modules/:name/update", { pin, consent: wider }, { name: "chaser" });
  expect(reviewed.status).toBe(200);
  await w.reload();
  expect(await w.row("chaser")).toMatchObject({ state: "loaded", source: { consent: wider } });
  expect(await grants()).toEqual(["chase.items", "peer.peer_read", "peer.peer_write"]);
  expect((await w.call("POST", "/api/modules/:name/update", { pin, consent: wider }, { name: "chaser" })).body).toMatchObject({ code: "up_to_date" });

  // Undo of the review restores the pin and the consent it replaced.
  expect((await w.call("POST", "/api/settings/undo", { revision: (reviewed.body as { revision: string }).revision })).status).toBe(200);
  expect((await w.row("chaser"))?.source?.consent).toEqual(effective);
  await w.call("POST", "/api/modules/:name/update", { pin, consent: wider }, { name: "chaser" });

  // A narrower drift (the peer stops granting the write) loads.
  peer();
  await w.reload();
  expect(await w.row("chaser")).toMatchObject({ state: "loaded" });

  // A tool shown as a read that became a write, the grant rows unchanged, refuses until reviewed again.
  peer({ readIsWrite: true });
  await w.reload();
  expect(await w.row("chaser")).toMatchObject({ state: "refused", why: expect.stringContaining("peer.peer_read: write") });

  // The marketplace lists a newer version meanwhile: the installed pin is still reviewed and saved as it is, never "moved".
  const next = repo.commit({ "chaser/README.md": "newer\n" });
  await w.setMarketplaces([{ name: "acme", url: MARKET, sha: next }]);
  const atInstalled = await w.call("POST", "/api/modules/:name/consent", { pin }, { name: "chaser" });
  expect(atInstalled.status).toBe(200);
  const classed = (atInstalled.body as { effective: Record<string, string[]>; added: string[] });
  expect(classed.effective["chase-bot"]).toContain("peer.peer_read:write");
  expect((await w.call("POST", "/api/modules/:name/update", { pin, consent: classed.effective }, { name: "chaser" })).status).toBe(200);
  await w.reload();
  expect(await w.row("chaser")).toMatchObject({ state: "loaded", source: { sha: pin.sha, consent: classed.effective } });
}, 120_000);

test("the shipped browser starts switched off and says what turning it on costs", async () => {
  const official = temp("ahq-official-");
  cpSync(new URL("../../modules/browser", import.meta.url).pathname, join(official, "browser"), { recursive: true });
  const w = await libraryWorld({ official });
  expect(await w.row("browser")).toMatchObject({ state: "loaded", enabled: false });
  // Off from this first start: nothing of it is published.
  expect(await w.q("select 1 from core.tools where connection = 'browser'")).toEqual([]);
  const listed = async () => ((await w.call("GET", "/api/modules")).body as { modules: { name: string; turnOnNote?: string }[] }).modules.find((m) => m.name === "browser");
  expect((await listed())?.turnOnNote).toContain("0.5 GB");
  await w.pin("browser", { on: true });
  await w.reload();
  expect(await w.row("browser")).toMatchObject({ enabled: true });
});

test("installing what needs an off module shows the access of both on, and one install turns both on with exactly that", async () => {
  const official = temp("ahq-official-");
  mkdirSync(join(official, "peer"), { recursive: true });
  writeFileSync(join(official, "peer", "manifest.yaml"), manifest("peer", "connections:\n  peer:\n    transport: { kind: http, base: 'https://peer.test/api', auth: { kind: none } }\n    tools: { read: [peer_read] }\n"));
  const w = await libraryWorld({ official });
  const repo = fakeRepo();
  const sha = repo.commit({
    "marketplace.json": JSON.stringify({ plugins: [{ name: "chaser", source: "./chaser" }] }),
    "chaser/manifest.yaml": manifest("chaser", "requires: [peer]\nagents:\n  chase-bot: { name: Chase Bot, connections: { peer: [peer_read] } }\n"),
    "chaser/agents/chase-bot/AGENTS.md": "# Chase\n\nYou chase.\n",
  });
  w.serve(MARKET, repo.dir);
  await w.setMarketplaces([{ name: "acme", url: MARKET, sha }]);
  await w.reload();
  await w.pin("peer", { on: false });
  await w.host.converge();
  const pin = (await w.listedPin("chaser", "acme"))!;
  const shown = (await w.call("POST", "/api/library/consent", { marketplace: "acme", name: "chaser", pin })).body as { effective: Record<string, string[]>; turnOn: { also: { name: string; rev: number }[] } };
  expect(shown.turnOn.also).toMatchObject([{ name: "peer", title: "peer" }]);
  expect(shown.effective).toEqual({ "chase-bot": ["peer.peer_read:read"] });
  // Left out of the install, nothing goes on.
  expect((await w.call("POST", "/api/library/install", { marketplace: "acme", name: "chaser", pin, consent: shown.effective })).body).toMatchObject({ code: "needs_on" });
  expect((await w.row("peer"))?.enabled).toBe(false);
  expect((await w.call("POST", "/api/library/install", { marketplace: "acme", name: "chaser", pin, consent: shown.effective, also: shown.turnOn.also.map(({ name, rev }) => ({ name, rev })) })).status).toBe(200);
  await w.host.converge();
  expect([await w.row("peer"), await w.row("chaser")]).toMatchObject([{ enabled: true, state: "loaded" }, { enabled: true, state: "loaded" }]);
});
