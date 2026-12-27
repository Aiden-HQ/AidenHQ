import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckResult } from "../../launcher/protocol.ts";
import { bindCheckFns } from "../../src/code/index.ts";
import { checkResult, CheckSpec, checkVerdict, resultHash, runCheck, signReceipt, verifyReceipt, type CodeHost } from "../../src/sandbox/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// The checks.* host functions a module calls (heads, app_repos, stop, kept, input), the receipt and spec rules under them, on one
// world: two official modules (keeper, outsider) and one local one (localscan) that all expose every function as a tool. The
// launcher's file read is a stand-in (`files`); the check rows, receipts and host functions are the kernel's.

const SIGNER = "receipt-signer-for-tests";
const HEAD = "a".repeat(40);
const TIP = "b".repeat(40);
const DEV_TIP = "c".repeat(40);

let h: HostWorld;
const files = new Map<string, Uint8Array>();
let keptRead: (id: string) => Promise<Uint8Array | undefined> = async (id) => files.get(id);

function stub(root: string, name: string, cache = false) {
  const dir = join(root, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "recipe"), { recursive: true });
  writeFileSync(join(dir, "recipe", "run.sh"), "true\n");
  writeFileSync(
    join(dir, "manifest.yaml"),
    `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: ${name}\ntitle: ${name}\ndescription: A module written by a test.\nworker: { entry: src/main.ts }\nconnections:\n  ${name}:\n    transport: { kind: worker }\n    tools: { read: [heads, apps, stop, kept, upload, start] }\nchecks:\n  keeps: { recipe: recipe, argv: ["true"], timeout_min: 1, title: keeps, keep: true, result: true${cache ? ", cache: true" : ""} }\n  plain: { recipe: recipe, argv: ["true"], timeout_min: 1, title: plain, result: true }\n  judge: { recipe: recipe, argv: ["true"], timeout_min: 1, title: judge, spec: { context: input }, result: true }\n`,
  );
  const fn = (tool: string, host: string) => `${tool}: (input, ctx) => ctx.host("${host}", input)`;
  writeFileSync(
    join(dir, "src", "main.ts"),
    `export default { tools: { ${name}: { ${[fn("heads", "checks.heads"), fn("apps", "checks.app_repos"), fn("stop", "checks.stop"), fn("kept", "checks.kept"), fn("upload", "checks.input"), fn("start", "checks.run")].join(", ")} } } };\n`,
  );
}

const tool = (module: string, name: string, input: unknown) => h.host.workers.invoke(module, `tool:${module}.${name}`, input, 30_000, { bound: { connection: module, account: "default" } });
const reason = async (id: string) => (await h.core.store.pool.query("select stop_reason from core.sandboxes where id = $1", [id])).rows[0]?.stop_reason;
const sha256 = (t: string) => createHash("sha256").update(t).digest("hex");

/** A check of `module`'s recipe `run`, ended as the reconciler ends it (with its receipt) unless `running`. */
async function check(module: string, run: string, o: { running?: boolean } = {}): Promise<string> {
  const id = await runCheck(h.core.store, { ws: h.ws, module, recipe: { command: ["true"], timeoutMs: 60_000, readOnly: true, hash: "recipe-hash" }, repo: "acme/api", sha: HEAD, run });
  if (o.running) return id;
  const text = JSON.stringify({ changed: 1 });
  const receipt = signReceipt(SIGNER, { check: id, repo: "acme/api", head: HEAD, run, judge: null, policy: null, hash: "recipe-hash", verdict: "pass", ran: true, summary: "done", at: new Date().toISOString(), result: resultHash(text) });
  await h.core.store.pool.query("update core.sandboxes set state = 'exited', ended_at = now(), result = $2, receipt = $3 where id = $1", [id, JSON.stringify({ exitCode: 0, timedOut: false, verdict: null, result: text, log: "" }), JSON.stringify(receipt)]);
  return id;
}

describe("the checks.* host functions", () => {
  const lookups: { defaultBranch: number; tips: string[] } = { defaultBranch: 0, tips: [] };
  beforeAll(async () => {
    const official = mkdtempSync(join(tmpdir(), "ahq-checks-"));
    const local = mkdtempSync(join(tmpdir(), "ahq-checks-local-"));
    stub(official, "keeper", true);
    stub(official, "outsider");
    stub(local, "localscan");
    h = await hostWorld({ dirs: { official, local }, livenessMs: 10_000 });
    for (const m of ["keeper", "outsider", "localscan"]) if (!h.host.registry.modules.has(m)) throw new Error(`${m} did not load: ${h.host.registry.refused.get(m) ?? "absent"}`);
    const store = h.core.store, limits = h.core.settings.limits;
    const reach: CodeHost = {
      reachable: async (r) => r !== "acme/gone",
      as: async () => ({ token: "", as: "app" }),
      defaultBranch: async () => {
        lookups.defaultBranch += 1;
        return "trunk";
      },
      token: async () => ({ token: "", expiresAt: new Date(8.64e15) }),
      remote: (r) => `https://example.test/${r}.git`,
      visibility: async () => "not-public",
      openPulls: async () => [],
    };
    const git = {
      remoteTip: async (_repo: string, branch: string) => {
        lookups.tips.push(branch);
        return branch === "trunk" ? TIP : branch === "dev" ? DEV_TIP : null;
      },
      fetch: async () => {
        throw new Error("checks.heads must not call git.fetch");
      },
      resolve: async () => {
        throw new Error("checks.heads must not call git.resolve");
      },
    };
    bindCheckFns(h.host, { store, ws: h.ws, codeHost: reach, git, checks: { run: (b) => runCheck(store, b, { limits }), result: checkResult, verify: (r, b) => verifyReceipt(SIGNER, r, b), kept: (id) => keptRead(id) } });
  });
  afterAll(async () => {
    await h?.close();
  });
  beforeEach(async () => {
    files.clear();
    keptRead = async (id) => files.get(id);
    lookups.defaultBranch = 0;
    lookups.tips.length = 0;
    await h.core.store.pool.query("delete from core.sandboxes where workspace_id = $1", [h.ws]);
    await h.core.store.pool.query("delete from core.staged_files where workspace_id = $1", [h.ws]);
    await h.core.store.pool.query("delete from core.apps where workspace_id = $1", [h.ws]);
  });

  // `checks.heads` and `checks.app_repos`: what a module that starts checks at the current head reads: each repo's branch tip
  // (a repo the code host cannot reach answers its own error, the others still answer) and the repos the install's apps build from.

  test("heads are each repo's branch tip with duplicate lookups shared, and an unreachable repo's own error; app repos are the enabled apps' with a repo", async () => {
    expect(await tool("keeper", "heads", { repos: [{ repo: "acme/api" }, { repo: "acme/api" }, { repo: "acme/api", branch: "trunk" }, { repo: "acme/api", branch: "dev" }, { repo: "acme/api", branch: "nope" }, { repo: "acme/gone" }] })).toEqual({
      ok: true,
      value: [
        { repo: "acme/api", sha: TIP },
        { repo: "acme/api", sha: TIP },
        { repo: "acme/api", sha: TIP, branch: "trunk" },
        { repo: "acme/api", sha: DEV_TIP, branch: "dev" },
        { repo: "acme/api", error: "acme/api has no branch nope", branch: "nope" },
        { repo: "acme/gone", error: "acme/gone is not a repository this install's checks may read" },
      ],
    });
    expect(lookups.defaultBranch).toBe(1);
    expect(lookups.tips).toHaveLength(3);
    expect([...lookups.tips].sort()).toEqual(["dev", "nope", "trunk"]);
    const apps = [["notes", { repo: "acme/notes", branch: "dev" }, true], ["own", { own_repo: "acme/own" }, true], ["bare", {}, true], ["off", { repo: "acme/off" }, false]] as const;
    for (const [name, decl, enabled] of apps) await h.core.store.pool.query("insert into core.apps (workspace_id, name, module, owner, decl, enabled) values ($1, $2, 'keeper', 'owner', $3, $4)", [h.ws, name, JSON.stringify(decl), enabled]);
    expect(await tool("keeper", "apps", {})).toEqual({ ok: true, value: [{ app: "notes", repo: "acme/notes", branch: "dev" }, { app: "own", repo: "acme/own", branch: "main" }] });
  });

  test("a module that is not official sees every app repo, as an official one does", async () => {
    await h.core.store.pool.query("delete from core.apps where workspace_id = $1", [h.ws]);
    for (const [name, repo] of [["notes", "acme/notes"], ["secret", "acme/private"]] as const) await h.core.store.pool.query("insert into core.apps (workspace_id, name, module, owner, decl, enabled) values ($1, $2, 'localscan', 'owner', $3, true)", [h.ws, name, JSON.stringify({ repo })]);
    expect(await tool("localscan", "apps", {})).toEqual({ ok: true, value: [{ app: "notes", repo: "acme/notes", branch: "main" }, { app: "secret", repo: "acme/private", branch: "main" }] });
  });

  // `checks.stop`: a module stops its own running check (a review of a head the PR has left); the box's desired run then reads the
  // stop reason, as it does for any sandbox. A finished check, another module's check and a repeat change nothing.

  test("a module stops its own running check; another module's is no check at all, and a finished one is left as it ended", async () => {
    const running = await check("keeper", "keeps", { running: true });
    const stop = (module: string, id: string) => tool(module, "stop", { id });
    expect(await stop("outsider", running)).toMatchObject({ why: expect.stringContaining(`no check ${running} of module outsider`) });
    expect(await reason(running)).toBeNull();
    expect(await stop("keeper", running)).toEqual({ ok: true, value: { stopped: true } });
    expect(await reason(running)).toBe("superseded");
    // A repeat keeps the first reason.
    await h.core.store.pool.query("update core.sandboxes set stop_reason = 'deadline' where id = $1", [running]);
    expect(await stop("keeper", running)).toEqual({ ok: true, value: { stopped: true } });
    expect(await reason(running)).toBe("deadline");
    const done = await check("keeper", "keeps", { running: true });
    await h.core.store.pool.query("update core.sandboxes set state = 'exited', ended_at = now() where id = $1", [done]);
    expect(await stop("keeper", done)).toEqual({ ok: true, value: { stopped: false } });
    expect(await reason(done)).toBeNull();
  });

  // `checks.kept`: the file a finished `keep: true` recipe left at /aidenhq-out/keep is served to the module that ran the check,
  // and to no other; never while the check runs, never for a recipe that declares no keep.

  test("a check's kept file is served to the module that ran it, and refused to any other", async () => {
    const id = await check("keeper", "keeps");
    files.set(id, Buffer.from(JSON.stringify({ entries: [{ path: "gen/out.txt" }] })));
    expect(await tool("keeper", "kept", { id })).toEqual({ ok: true, value: { kept: JSON.stringify({ entries: [{ path: "gen/out.txt" }] }) } });
    // Another module's check reads as no check at all.
    expect(await tool("outsider", "kept", { id })).toMatchObject({ error: expect.any(String), why: expect.stringContaining(`no check ${id} of module outsider`) });
    // A finished check that kept nothing (or more than the cap) has none.
    const empty = await check("keeper", "keeps");
    expect(await tool("keeper", "kept", { id: empty })).toEqual({ ok: true, value: { none: true } });
  });

  test("nothing is served while the check runs, nor for a recipe that keeps no file", async () => {
    const running = await check("keeper", "keeps", { running: true });
    files.set(running, Buffer.from("{}"));
    expect(await tool("keeper", "kept", { id: running })).toMatchObject({ why: expect.stringContaining("has not finished with a receipt") });
    const plain = await check("keeper", "plain");
    files.set(plain, Buffer.from("{}"));
    expect(await tool("keeper", "kept", { id: plain })).toMatchObject({ why: expect.stringContaining("keeps no file") });
  });

  test("a kept file stored on the row is served as soon as it is committed, and a launcher miss rechecks the row", async () => {
    keptRead = async () => undefined;
    const id = await check("keeper", "keeps");
    // The reconciler stored the copy before the folder went: the row serves it whether or not the purge is marked.
    await h.core.store.pool.query("update core.sandboxes set kept = $2 where id = $1", [id, Buffer.from("stored early")]);
    expect(await tool("keeper", "kept", { id })).toEqual({ ok: true, value: { kept: "stored early" } });
    await h.core.store.pool.query("update core.sandboxes set kept = null where id = $1", [id]);
    // The folder goes between checks.kept's row read and its launcher read: the recheck finds the stored copy.
    keptRead = async (got) => {
      if (got !== id) return undefined;
      keptRead = async () => undefined;
      await h.core.store.pool.query("update core.sandboxes set kept = $2 where id = $1", [id, Buffer.from("stored during the race")]);
      return undefined;
    };
    expect(await tool("keeper", "kept", { id })).toEqual({ ok: true, value: { kept: "stored during the race" } });
  });

  // `checks.input`: a module uploads a file and names it in an `input` spec field. The bytes are kept under the module (the staged-file
  // store), and a check of another module, or of a sha nobody uploaded, is refused before anything is recorded.

  /** The tool's own answer: its value, or the refusal as a thrown error. */
  async function call(module: string, name: string, input: unknown): Promise<unknown> {
    const r = (await tool(module, name, input)) as { ok?: true; value?: unknown; why?: string; error?: string };
    if (r.ok) return r.value;
    throw new Error(r.why ?? r.error ?? "refused");
  }
  const start = (module: string, context: string) => call(module, "start", { check: "judge", repo: "acme/api", sha: HEAD, spec: { context } });

  test("an uploaded input is kept under its module and names a check's input field", async () => {
    const content = JSON.stringify({ title: "t", threads: Array.from({ length: 100 }, (_, i) => ({ body: "x".repeat(1000), i })) });
    expect(content.length).toBeGreaterThan(100_000);
    expect(await call("keeper", "upload", { content })).toEqual({ sha256: sha256(content) });
    expect(await h.q("select module, convert_from(bytes, 'UTF8') = $1 as same from core.staged_files", [content])).toEqual([{ module: "keeper", same: true }]);
    const ran = await start("keeper", sha256(content));
    expect(ran).toMatchObject({ id: expect.stringMatching(/^chk_/) });
    expect(await h.q("select spec->'spec' as spec from core.sandboxes where kind = 'check'")).toEqual([{ spec: { context: sha256(content) } }]);
    // Uploading the same bytes again is the same file.
    await call("keeper", "upload", { content });
    expect(await h.q("select count(*)::int as n from core.staged_files")).toEqual([{ n: 1 }]);
  }, 30_000);

  test("a check's manifest opts into the shared cache, recorded on its recipe", async () => {
    const cached = (await call("keeper", "start", { check: "keeps", repo: "acme/api", sha: HEAD })) as { id: string };
    const plain = (await call("keeper", "start", { check: "plain", repo: "acme/api", sha: HEAD })) as { id: string };
    expect(await h.q("select spec->'recipe'->'cache' as cache from core.sandboxes where id = $1", [cached.id])).toEqual([{ cache: true }]);
    expect(await h.q("select spec->'recipe'->'cache' as cache from core.sandboxes where id = $1", [plain.id])).toEqual([{ cache: null }]);
  });

  test("an input sha no module uploaded, or one another module uploaded, refuses the run", async () => {
    const { sha256: sha } = (await call("keeper", "upload", { content: "hello" })) as { sha256: string };
    await expect(start("keeper", sha256("never uploaded"))).rejects.toThrow(/no file this module uploaded/);
    await expect(start("outsider", sha)).rejects.toThrow(/no file this module uploaded/);
    await expect(call("keeper", "upload", { content: "" })).rejects.toThrow();
    await expect(call("keeper", "upload", { content: "x".repeat(2 * 1024 * 1024 + 1) })).rejects.toThrow();
    expect(await h.q("select count(*)::int as n from core.sandboxes")).toEqual([{ n: 0 }]);
  }, 30_000);
});

// The spec a check is started with.

const spec = (base: string) => ({
  module: "code-review", repo: "acme/app", sha: "a".repeat(40), run: "code-review", judge: null, policy: null,
  recipe: { command: ["true"], timeoutMs: 60_000, readOnly: true, hash: "h", kinds: { base: "merge_base" } }, spec: { base },
});

test("an input field may not take a box path's name", () => {
  const input = (field: string) => ({ ...spec("main"), recipe: { command: ["true"], timeoutMs: 60_000, readOnly: true, hash: "h", kinds: { [field]: "input" } }, spec: { [field]: "" } });
  for (const bad of ["home", "keep", "sbom"]) expect(CheckSpec.safeParse(input(bad)).success).toBe(false);
  expect(CheckSpec.safeParse(input("context")).success).toBe(true);
});

test("a merge_base field takes a commit or any branch git's ref rules accept, and nothing else", () => {
  for (const ok of ["b".repeat(40), "main", "release/v1+hotfix", "feature/ünïcode", "a.b_c-d"]) expect(CheckSpec.safeParse(spec(ok)).success).toBe(true);
  for (const bad of ["", "-rf", "/main", ".hidden", "a..b", "a b", "a~1", "a^", "a:b", "x@{1}", "a//b", "a/", "a.lock", "release.lock/main", "a/.b", "a\\b"]) expect(CheckSpec.safeParse(spec(bad)).success).toBe(false);
});

// Receipts are stored bytes: these two were signed by the original check job's own `mac` line, run verbatim in a scratch script,
// not by the code under test.
const STORED_SECRET = "legacy-receipt-secret-0123456789abcdef"; // gitleaks:allow (a test key, signed fixtures below)
const STORED_FAST = {
  v: 1, check: "c-0123456789abcdef", repo: "Aiden-HQ/AidenHQ", head: "1".repeat(40), run: "fast", judge: null, policy: null, hash: "abc123",
  verdict: "pass", ran: true, summary: "fast passed", at: "2026-12-01T10:00:00.000Z", sig: "3b1e93159de5e4fb89b0ff52caac2b36453e361c30e1dc169c6c1ef4aa3fe45a",
};
const STORED_EVAL = {
  ...STORED_FAST, run: "eval", judge: "2".repeat(40), policy: "deadbeef", summary: "eval scored 40/40", result: "3".repeat(64),
  sig: "c7fe4a228dd2387cd887f89c43e0be72321d6986a91109e607dd362636747380",
};

test("a stored receipt verifies under the same key, and the port signs the same bytes", () => {
  expect(verifyReceipt(STORED_SECRET, STORED_FAST, { repo: "aiden-hq/aidenhq", head: "1".repeat(40), run: "fast", hash: "abc123" })).toEqual({ ok: true });
  expect(verifyReceipt(STORED_SECRET, STORED_EVAL, { repo: "Aiden-HQ/AidenHQ", head: "1".repeat(40), run: "eval", hash: "abc123", judge: "2".repeat(40), policy: "deadbeef", result: "3".repeat(64) })).toEqual({ ok: true });
  const { sig, v, ...body } = STORED_EVAL;
  expect(v).toBe(1);
  expect(signReceipt(STORED_SECRET, { ...body, verdict: "pass" }).sig).toBe(sig);
});

test("a receipt binds the exact check", () => {
  const secret = "s".repeat(40);
  const head = "a".repeat(40);
  const want = { repo: "local/demo", head, run: "tests", hash: "h", result: resultHash('{"ok":true}') };
  const r = signReceipt(secret, { check: "chk_1", repo: "local/demo", head, run: "tests", judge: null, policy: null, hash: "h", verdict: "pass", ran: true, summary: "tests passed", at: "2026-12-07T00:00:00.000Z", result: want.result });
  expect(verifyReceipt(secret, r, want)).toEqual({ ok: true });
  expect(verifyReceipt(secret, r, { ...want, repo: "local/other" })).toEqual({ ok: false, why: "it is for local/demo" });
  expect(verifyReceipt(secret, r, { ...want, head: "b".repeat(40) })).toEqual({ ok: false, why: "it is for head aaaaaaaaaaaa" });
  expect(verifyReceipt(secret, r, { ...want, run: "fast" })).toEqual({ ok: false, why: "it is a tests check's" });
  expect(verifyReceipt(secret, r, { ...want, hash: "h2" })).toEqual({ ok: false, why: "it was checked by another version of the recipe" });
  expect(verifyReceipt(secret, r, { ...want, judge: "j" })).toEqual({ ok: false, why: "it was judged by null with policy null" });
  expect(verifyReceipt(secret, r, { ...want, result: resultHash("{}") })).toEqual({ ok: false, why: "its result isn't this one" });
  const flipped = r.sig.slice(0, -1) + (r.sig.endsWith("0") ? "1" : "0");
  expect(verifyReceipt(secret, { ...r, sig: flipped }, want)).toEqual({ ok: false, why: "its signature isn't the kernel's" });
  expect(verifyReceipt(secret, { ...r, verdict: "fail" }, want)).toEqual({ ok: false, why: "its signature isn't the kernel's" });
  expect(verifyReceipt("t".repeat(40), r, want)).toEqual({ ok: false, why: "its signature isn't the kernel's" });
  expect(verifyReceipt(secret, { ...r, repo: 7 }, want)).toEqual({ ok: false, why: "not a receipt" });
  expect(verifyReceipt("", r, want)).toEqual({ ok: false, why: "the kernel has no receipt_secret" });
  const idle = signReceipt(secret, { check: "chk_2", repo: "local/demo", head, run: "tests", judge: null, policy: null, hash: "h", verdict: "pass", ran: false, summary: "nothing to run", at: "x" });
  expect(verifyReceipt(secret, idle, { repo: "local/demo", head, run: "tests", hash: "h" })).toEqual({ ok: false, why: "no check ran" });
  expect(verifyReceipt(secret, idle, { repo: "local/demo", head, run: "tests", hash: "h", none: true })).toEqual({ ok: true });
  const failed = signReceipt(secret, { check: "chk_3", repo: "local/demo", head, run: "tests", judge: null, policy: null, hash: "h", verdict: "fail", ran: true, summary: "tests failed", at: "x" });
  expect(verifyReceipt(secret, failed, { repo: "local/demo", head, run: "tests", hash: "h" })).toEqual({ ok: false, why: "it didn't pass" });
});

test("the verdict comes from the out folder and the exit, never stdout", () => {
  const r = (o: Partial<CheckResult>): CheckResult => ({ exitCode: 0, timedOut: false, verdict: null, result: null, log: "PASS", ...o });
  expect(checkVerdict(r({}), "tests", 60_000)).toEqual({ verdict: "pass", ran: true, summary: "tests passed" });
  const v = (o: object) => JSON.stringify(o);
  expect(checkVerdict(r({ verdict: v({ verdict: "fail", summary: "2 failed" }) }), "tests", 60_000)).toEqual({ verdict: "fail", ran: true, summary: "2 failed" });
  expect(checkVerdict(r({ verdict: v({ verdict: "pass", ran: false, summary: "no tests declared" }) }), "tests", 60_000)).toMatchObject({ verdict: "pass", ran: false });
  // A non-zero exit or a timeout fails whatever verdict.json says.
  expect(checkVerdict(r({ exitCode: 1, verdict: v({ verdict: "pass" }) }), "tests", 60_000)).toMatchObject({ verdict: "fail", ran: true });
  expect(checkVerdict(r({ exitCode: null, timedOut: true, verdict: v({ verdict: "pass" }) }), "tests", 120_000)).toEqual({ verdict: "fail", ran: true, summary: "tests ran past its 2 min limit" });
  // A verdict.json that is there but is not a verdict fails: bad JSON, `null`, a link or an oversized file (read as "").
  for (const bad of ['"pass"', "null", "{not json", ""]) expect(checkVerdict(r({ verdict: bad }), "tests", 60_000)).toMatchObject({ verdict: "fail" });
  // So does a result.json that is there but is not readable text.
  expect(checkVerdict(r({ result: "" }), "tests", 60_000)).toMatchObject({ verdict: "fail" });
  // Or one cut off mid-write; a BOM (kept, so the hash matches the bytes written) is still JSON.
  expect(checkVerdict(r({ result: '{"ok":' }), "tests", 60_000)).toEqual({ verdict: "fail", ran: true, summary: "tests wrote a result.json that is not JSON" });
  expect(checkVerdict(r({ result: '﻿{"ok":true}', verdict: "﻿" + v({ verdict: "pass" }) }), "tests", 60_000)).toEqual({ verdict: "pass", ran: true, summary: "tests passed" });
});
