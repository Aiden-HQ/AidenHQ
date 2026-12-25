import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { AgentId } from "../../src/kinds/index.ts";
import type { ModuleHostOpts } from "../../src/modhost/index.ts";
import { gitCache, localCodeHost } from "../../src/sandbox/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";
import { linuxTest } from "../gates.ts";

type RepoTrees = NonNullable<ModuleHostOpts["repos"]>;
type MarketplaceHeads = NonNullable<ModuleHostOpts["marketplaces"]>;
const worlds: HostWorld[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});
// The library and the `notes` module share one world for the previews: each test pins `notes` at its own instance commit
// (the world reads whichever instance repository is current), and the round trips and the advisory check boot their own.
let current: Instance;
let hubWorld: HostWorld;
let exported: { dir: string; clean: Clean } | undefined;
beforeAll(async () => {
  hubWorld = await start({ repos: { tree: (r, s, d, max) => current.repos.tree(r, s, d, max) }, local: localRoot() });
  worlds.splice(worlds.indexOf(hubWorld), 1);
}, 90_000);
afterAll(async () => {
  await hubWorld?.close();
});

const hub = join(import.meta.dir, "../../modules/library-hub");
const fixture = join(fixtures, "hub");
const fail = (why: string): never => {
  throw new Error(why);
};

// A git repo in a temp folder, driven the plain way; `commit` writes the files given (null deletes) and returns the sha.
function repo(dir: string) {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@x.test", "-c", "commit.gpgsign=false", ...args], { env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" } });
    if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
    return p.stdout.toString().trim();
  };
  git("init", "-q", "-b", "main");
  return {
    dir,
    git,
    commit(files: Record<string, string | null>, message = "change") {
      for (const [path, text] of Object.entries(files)) {
        const at = join(dir, path);
        if (text === null) rmSync(at, { force: true });
        else {
          mkdirSync(dirname(at), { recursive: true });
          writeFileSync(at, text);
        }
      }
      git("add", "-A");
      git("commit", "-q", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    },
  };
}

// The files of a folder, by path relative to it.
function filesOf(dir: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of new Bun.Glob("**/*").scanSync({ cwd: join(dir, rel), dot: true })) out[e] = readFileSync(join(dir, rel, e), "utf8");
  return out;
}

// The instance repo as `local/instance` behind the kernel's git cache, holding the `notes` fixture module at its pin.
function instance(extra: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "ahq-hub-"));
  const work = repo(join(root, "work"));
  const files = Object.fromEntries(Object.entries({ ...filesOf(join(fixture, "notes")), ...extra }).map(([p, t]) => [`modules/notes/${p}`, t]));
  const sha = work.commit({ ...files, "modules/other/manifest.yaml": readFileSync(join(fixture, "other", "manifest.yaml"), "utf8") }, "notes");
  Bun.spawnSync(["git", "clone", "-q", "--bare", work.dir, join(root, "bare", "instance.git")]);
  const cache = gitCache(join(root, "cache"), localCodeHost(join(root, "bare")));
  const repos: RepoTrees = { tree: (r, s, d, max) => cache.tree(r, s, d, max) };
  return { root, work, sha, repos, push: () => work.git("push", "-q", join(root, "bare", "instance.git"), "main") };
}
type Instance = ReturnType<typeof instance>;

// The official root: the library and the stand-in agent its routine runs as.
function officialRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-official-"));
  cpSync(hub, join(dir, "library-hub"), { recursive: true });
  cpSync(join(fixture, "chief"), join(dir, "chief-of-staff"), { recursive: true });
  return dir;
}
// The local root: the `notes` module the loader reads, pinned to the instance commit as phase 5's fetch would.
function localRoot(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-local-"));
  cpSync(join(fixture, "notes"), join(dir, "notes"), { recursive: true });
  cpSync(join(fixture, "other"), join(dir, "other"), { recursive: true });
  for (const [p, t] of Object.entries(files)) writeFileSync(join(dir, "notes", p), t);
  return dir;
}
// Pins `notes` at an instance commit with that folder's digest, as phase 5's local fetch saves it.
async function pin(w: HostWorld, inst: Instance, sha: string, path = "modules/notes") {
  const fetched = await w.host.localDigest(path.split("/")[1] ?? "", sha, join(inst.root, "bare", "instance.git"));
  const digest = "refused" in fetched ? fail(fetched.refused) : fetched.digest;
  await w.q("update core.modules set source = $2 where workspace_id = $1 and name = 'notes'", [w.ws, JSON.stringify({ repo: "local/instance", path, sha, digest })]);
}

async function start(o: { repos?: RepoTrees; marketplaces?: MarketplaceHeads; local?: string; thirdParty?: string[] } = {}) {
  // A slow git read in this process must not pass for a hung worker.
  const w = await hostWorld({ livenessMs: 5_000, pins: { root: mkdtempSync(join(tmpdir(), "ahq-pins-")), fetch: { cacheDir: mkdtempSync(join(tmpdir(), "ahq-pin-cache-")) } }, dirs: { official: officialRoot(), ...(o.local ? { local: o.local } : {}), ...(o.thirdParty ? { thirdParty: o.thirdParty } : {}) }, ...(o.repos ? { repos: o.repos } : {}), ...(o.marketplaces ? { marketplaces: o.marketplaces } : {}) });
  worlds.push(w);
  for (const m of ["library-hub", ...(o.local ? ["notes"] : [])]) if (!w.host.registry.modules.has(m)) fail(`${m} did not load: ${JSON.stringify([...w.host.registry.refused])}`);
  return w;
}

const preview = async (w: HostWorld, module: string, file?: string) => {
  const r = await w.host.workers.invoke("library-hub", "tool:library_hub.share_preview", { module, ...(file ? { file } : {}) }, 20_000, { bound: { connection: "library_hub", account: "default" } });
  return "ok" in r ? r.value : fail(`share_preview failed: ${r.why}`);
};
const Clean = z.strictObject({ module: z.string(), sha: z.string(), digest: z.string(), files: z.array(z.strictObject({ path: z.string(), bytes: z.number() })) });
const File = z.strictObject({ module: z.string(), sha: z.string(), digest: z.string(), path: z.string(), text: z.string() });
const textOf = async (w: HostWorld, module: string, file: string) => (File.safeParse(await preview(w, module, file)).data ?? fail(`no file ${file}`)).text;
const Refused = z.strictObject({ module: z.string(), sha: z.string(), findings: z.array(z.strictObject({ file: z.string(), rule: z.string(), detail: z.string() })) });
type Clean = z.infer<typeof Clean>;
const clean = (v: unknown): Clean => Clean.safeParse(v).data ?? fail(`not a clean export: ${JSON.stringify(v).slice(0, 400)}`);
const refused = (v: unknown) => Refused.safeParse(v).data ?? fail(`not refused: ${JSON.stringify(v).slice(0, 400)}`);

// One task whose attempt makes one tool call; resolves with its result.
async function call(w: HostWorld, agent: AgentId, c: { connection: string; tool: string; args: unknown }): Promise<ToolResult> {
  let result: ToolResult | undefined;
  w.bodies.set(agent, async (a) => ((result = await a.tool(c.tool, c)), {}));
  await w.task(agent);
  return until(`${c.connection}.${c.tool} to answer`, async () => result, 20_000);
}
const agentOf = async (w: HostWorld, key: string): Promise<AgentId> => (await w.q("select id from core.agents where key = $1", [key]))[0]?.id ?? fail(`no agent ${key}`);

test("share refuses secret-shaped content and binds the digest", async () => {
  const inst = (current = instance());
  const w = hubWorld;
  await pin(w, inst, inst.sha);
  // The protocol 2 package: manifest, worker source and migrations, exactly as the instance commit holds them.
  const first = clean(await preview(w, "notes"));
  expect(first.sha).toBe(inst.sha);
  exported ??= { dir: await extract(w, first), clean: first };
  expect(first.files.map((f) => f.path)).toEqual(["agents/note-keeper/AGENTS.md", "manifest.yaml", "migrations/0001_notes.sql", "src/main.ts"]);
  const source = await textOf(w, "notes", "src/main.ts");
  expect(clean(await preview(w, "notes")).digest).toBe(first.digest);
  // A token pasted into the source refuses the share, naming the file and the rule; no file comes back.
  const leaked = inst.work.commit({ "modules/notes/src/main.ts": `${source}\n// ghp_${"a1".repeat(18)}\n` });
  inst.push();
  await pin(w, inst, leaked);
  const r = refused(await preview(w, "notes"));
  expect(r.findings).toEqual([{ file: "src/main.ts", rule: "secret-shaped", detail: "text shaped like a token or key" }]);
  expect(JSON.stringify(r)).not.toContain("ghp_");
  // Removed again at a new commit, the share is clean with the original digest; a sha other than the pin is refused.
  const fixed = inst.work.commit({ "modules/notes/src/main.ts": source });
  inst.push();
  await pin(w, inst, fixed);
  expect(clean(await preview(w, "notes")).digest).toBe(first.digest);
  const other = await w.host.workers.invoke("library-hub", "tool:library_hub.share_preview", { module: "library-hub" }, 20_000, { bound: { connection: "library_hub", account: "default" } });
  expect(other).toMatchObject({ error: expect.any(String), why: expect.stringContaining("not a local module") });
}, 60_000);

test("the scan matches vault values in the kernel", async () => {
  const value = "vault-value-9f8e7d6c5b4a";
  const inst = instance({ "prompts/howto.md": `Connect with ${Buffer.from(value).toString("base64")} and settle the Acme Robotics Ltd account.\n`, "agents/note-keeper/AGENTS.md": "Report to library.keeper and the modules/other/ folder.\n" });
  current = inst;
  const w = hubWorld;
  await pin(w, inst, inst.sha);
  w.vault.put("secrets/notes/api_key", value);
  await w.q("insert into core.settings (workspace_id, key, value) values ($1, 'instance_name', '\"Acme Robotics Ltd\"')", [w.ws]);
  // The worker's whole answer is the host call's result: it holds the finding, never the value or the file's text.
  const r = refused(await preview(w, "notes"));
  expect(r.findings).toEqual([
    { file: "agents/note-keeper/AGENTS.md", rule: "local-reference", detail: "it names another of this instance's modules" },
    { file: "prompts/howto.md", rule: "secret-value", detail: "a vault secret's value" },
    { file: "prompts/howto.md", rule: "setting-value", detail: "the value of the setting instance_name" },
  ]);
  const text = JSON.stringify(r);
  for (const leak of [value, Buffer.from(value).toString("base64"), "Acme Robotics", "Connect with"]) expect(text).not.toContain(leak);
  // A memory fact and a profile line count too.
  const keeper = await agentOf(w, "note-keeper");
  const fact = inst.work.commit({ "modules/notes/prompts/howto.md": "The owner's daughter starts school on the ninth.\n", "modules/notes/agents/note-keeper/AGENTS.md": "Keep notes.\n- Never book meetings before ten in the morning\n" });
  inst.push();
  await pin(w, inst, fact);
  await w.q("insert into core.memory (workspace_id, agent_id, fact, src) values ($1, $2, $3, '#1')", [w.ws, keeper, "The owner's daughter starts school on the ninth"]);
  await w.q("insert into core.settings (workspace_id, key, value) values ($1, 'owner_profile', $2)", [w.ws, JSON.stringify("## Owner decisions\n- Never book meetings before ten in the morning\n")]);
  expect(refused(await preview(w, "notes")).findings).toEqual([
    { file: "agents/note-keeper/AGENTS.md", rule: "profile-fact", detail: "a line of the owner's profile" },
    { file: "prompts/howto.md", rule: "memory-fact", detail: "a fact from an agent's memory" },
  ]);
}, 60_000);

test("a share reads only the pinned module's own package", async () => {
  const inst = instance({ ".env": "DB_PASSWORD=plain-password-here\n", "scratch/todo.txt": "later\n", "prompts/pin.md": "Unlock with 4821 at https://git.example.test/private-market.\n", "prompts/auth.md": "Send the Bearer header with pw12345.\n", "src/config.json": JSON.stringify({ password: 'qu"ote\\back-slash' }), "src/run.sh": "#!/bin/sh\n" });
  current = inst;
  chmodSync(join(inst.work.dir, "modules/notes/src/run.sh"), 0o755);
  const sha = inst.work.commit({});
  inst.push();
  const w = hubWorld;
  w.vault.put("secrets/notes/pin", "4821");
  w.vault.put("secrets/notes/db", 'qu"ote\\back-slash');
  // A short field named like a secret counts; a token type does not.
  w.vault.put("connections/notes/a.json", JSON.stringify({ access_token: "pw12345", token_type: "Bearer" }));
  expect(await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "marketplace", name: "private" }, value: { url: "https://git.example.test/private-market", sha: "c".repeat(40) }, base: 0 }], "board")).toMatchObject({ revision: expect.any(String) });
  await pin(w, inst, sha);
  expect(refused(await preview(w, "notes")).findings).toEqual([
    { file: ".env", rule: "not-portable", detail: "a hidden file (like .env) is never shared" },
    { file: "scratch/todo.txt", rule: "not-portable", detail: expect.stringContaining("outside a protocol 2 package") },
    { file: "src/run.sh", rule: "not-portable", detail: "an executable file: a share carries no file modes" },
    { file: "prompts/auth.md", rule: "secret-value", detail: "a vault secret's value" },
    { file: "prompts/pin.md", rule: "secret-value", detail: "a vault secret's value" },
    { file: "prompts/pin.md", rule: "setting-value", detail: "a saved marketplace's address or pin" },
    { file: "src/config.json", rule: "secret-value", detail: "a vault secret's value" },
  ]);
  // A pin at another module's folder, or whose digest is not the folder's, releases nothing.
  await pin(w, inst, inst.sha, "modules/other");
  await expect(preview(w, "notes")).rejects.toThrow("pinned at another module's folder");
  await pin(w, inst, inst.sha);
  await w.q("update core.modules set source = jsonb_set(source, '{digest}', to_jsonb($2::text)) where workspace_id = $1 and name = 'notes'", [w.ws, `sha256:${"0".repeat(64)}`]);
  const tidy = inst.work.commit({ "modules/notes/.env": null, "modules/notes/scratch/todo.txt": null, "modules/notes/prompts/pin.md": null, "modules/notes/prompts/auth.md": null, "modules/notes/src/config.json": null, "modules/notes/src/run.sh": null });
  inst.push();
  const right = (await w.q("select source from core.modules where name = 'notes'"))[0]?.source;
  await w.q("update core.modules set source = $2 where workspace_id = $1 and name = 'notes'", [w.ws, JSON.stringify({ ...right, sha: tidy })]);
  await expect(preview(w, "notes")).rejects.toThrow("not the ones its pin was reviewed with");
}, 60_000);

test("a manifest written before manifests named their version is refused for sharing", async () => {
  const inst = (current = instance({ "manifest.yaml": "protocol: 2\nname: notes\ntitle: Notes\ndescription: Written before version and core.\n" }));
  await pin(hubWorld, inst, inst.sha);
  expect(refused(await preview(hubWorld, "notes")).findings).toEqual([{ file: "manifest.yaml", rule: "not-portable", detail: "it names no version or core: add both before sharing, as a shared module loads as third-party, where they are required" }]);
}, 60_000);

// The shared files written into a fresh folder, as an install from the marketplace would extract them.
async function extract(w: HostWorld, x: Clean): Promise<string> {
  const dir = join(mkdtempSync(join(tmpdir(), "ahq-shared-")), x.module);
  for (const f of x.files) {
    mkdirSync(dirname(join(dir, f.path)), { recursive: true });
    writeFileSync(join(dir, f.path), await textOf(w, x.module, f.path));
  }
  return dir;
}

// The clean export of a fresh instance's `notes`, as a marketplace extract would write it (the first test leaves one).
async function exportedShare() {
  if (exported) return exported;
  const inst = (current = instance());
  await pin(hubWorld, inst, inst.sha);
  const clean0 = clean(await preview(hubWorld, "notes"));
  return (exported = { dir: await extract(hubWorld, clean0), clean: clean0 });
}

async function roundTrip(tier: "local" | "third-party") {
  const { dir, clean: x } = await exportedShare();
  // A second instance installs the share: its digest is the one previewed, its migration runs on mod_notes, and its
  // write tool applies once with a kernel receipt.
  const b = await start(tier === "local" ? { local: dirname(dir) } : { thirdParty: [dir] });
  const m = b.host.registry.modules.get("notes") ?? fail(`notes did not install: ${b.host.registry.refused.get("notes") ?? "absent"}`);
  expect(m.tier).toBe(tier);
  expect(`sha256:${m.digest}`).toBe(x.digest);
  const keeper = await agentOf(b, "note-keeper");
  expect(await call(b, keeper, { connection: "notes", tool: "notes_add", args: { text: "first" } })).toEqual({ kind: "ok", result: { added: "first" } });
  expect(await b.q("select count(*)::int as n from core.module_receipts where workspace_id = $1", [b.ws])).toEqual([{ n: 1 }]);
  expect(await call(b, keeper, { connection: "notes", tool: "notes_list", args: {} })).toEqual({ kind: "ok", result: ["first"], account: "default" });
}

test("a shared stateful module round-trips as a local module", () => roundTrip("local"), 90_000);
linuxTest("a shared stateful module round-trips as a third-party module", () => roundTrip("third-party"), 90_000);

test("affected modules show advisories and nothing changes", async () => {
  // The marketplace: c1 is affected, the installed pin c2 descends from it, and the fix c3 comes after.
  const market = repo(join(mkdtempSync(join(tmpdir(), "ahq-market-")), "m"));
  const c1 = market.commit({ "acme/README.md": "v1" });
  const c2 = market.commit({ "acme/README.md": "v2" });
  const c3 = market.commit({ "acme/README.md": "v3" });
  const advisories = (list: unknown[]) => market.commit({ "advisories.json": JSON.stringify({ advisories: list }) });
  advisories([
    { id: "ADV-1", module: "acme", affected: [c1], fixed: c3, severity: "high", summary: "Leaks notes\u0007 to `logs`", url: "https://example.test/adv-1" },
    { id: "ADV-4", module: "acme", affected: [c1], severity: "critical", summary: "An attacker can run sudo reboot", url: "https://example.test/adv-4" },
    { id: "ADV-2", module: "acme", affected: [c1], fixed: c2, severity: "critical", summary: "Fixed before the pin" },
    { id: "ADV-3", module: "other", affected: [c1], severity: "low", summary: "Not installed here" },
  ]);
  const url = "https://example.test/market";
  const heads: MarketplaceHeads = {
    advisories: async (u) => {
      if (u !== url) throw new Error("unknown marketplace");
      const p = Bun.spawnSync(["git", "-C", market.dir, "show", "HEAD:advisories.json"]);
      return p.exitCode === 0 ? p.stdout.toString() : undefined;
    },
    isAncestor: async (_u, commit, of) => Bun.spawnSync(["git", "-C", market.dir, "merge-base", "--is-ancestor", commit, of]).exitCode === 0,
  };
  const w = await start({ marketplaces: heads });
  expect(await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "marketplace", name: "acme-market" }, value: { url, sha: c3 }, base: 0 }], "board")).toMatchObject({ revision: expect.any(String) });
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled, source) values ($1, 'acme', 'third-party', 'd', 'loaded', true, $2)", [w.ws, JSON.stringify({ marketplace: "acme-market", sha: c2 })]);
  const before = await w.q("select enabled, source, digest from core.modules where name = 'acme'");
  const aiden = await agentOf(w, "chief-of-staff");
  const check = () => call(w, aiden, { connection: "library_hub", tool: "advisories_check", args: {} });
  expect(await check()).toEqual({ kind: "ok", result: { open: ["acme-market:ADV-1", "acme-market:ADV-4"], unread: [] } });
  const notices = await w.events("notice.owner");
  expect(notices).toHaveLength(2);
  expect(notices[0]?.body).toEqual({
    kind: "alert",
    text: "Advisory acme-market:ADV-1 (high) affects the installed acme: Leaks notes to logs https://example.test/adv-1. The fix is an ordinary update to a newer pin; nothing changed on its own.",
  });
  expect(notices[1]?.body).toEqual({
    kind: "alert",
    text: "Advisory acme-market:ADV-4 (critical) affects the installed acme. Its marketplace summary could not be shown here; see https://example.test/adv-4. The fix is an ordinary update to a newer pin; nothing changed on its own.",
  });
  // A second check tells nobody again, and the module itself is never touched.
  expect(await check()).toEqual({ kind: "ok", result: { open: ["acme-market:ADV-1", "acme-market:ADV-4"], unread: [] } });
  expect(await w.events("notice.owner")).toHaveLength(2);
  expect(await w.q("select enabled, source, digest from core.modules where name = 'acme'")).toEqual(before);
  // The marketplace an enabled module runs from can't be removed, so its advisories keep being read.
  expect(await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "marketplace", name: "acme-market" }, value: null, base: 1 }], "board")).toMatchObject({ code: "in_use" });
  const listed = await w.host.workers.invoke("library-hub", "tool:library_hub.advisories", {}, 10_000, { bound: { connection: "library_hub", account: "default" } });
  expect(listed).toMatchObject({ ok: true, value: [{ id: "acme-market:ADV-1", module: "acme", severity: "high", fixed: c3 }, { id: "acme-market:ADV-4", module: "acme", severity: "critical", fixed: "" }] });
}, 60_000);
