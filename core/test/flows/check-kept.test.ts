import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindCheckFns } from "../../src/code/index.ts";
import { checkResult, resultHash, runCheck, signReceipt, verifyReceipt, type CodeHost } from "../../src/sandbox/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// `checks.kept`: the file a finished `keep: true` recipe left at /aidenhq-out/keep is served to the module that ran the check,
// and to no other; never while the check runs, never for a recipe that declares no keep. The launcher's file read is a
// stand-in (the files a test puts there); the check rows, receipts and host functions are the kernel's.

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const SIGNER = "receipt-signer-for-tests";
const HEAD = "a".repeat(40);

function stub(root: string, name: string) {
  const dir = join(root, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "recipe"), { recursive: true });
  writeFileSync(join(dir, "recipe", "run.sh"), "true\n");
  writeFileSync(
    join(dir, "manifest.yaml"),
    `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A module written by a test.\nworker: { entry: src/main.ts }\nconnections:\n  ${name}:\n    transport: { kind: worker }\n    tools: { read: [ask] }\nchecks:\n  keeps: { recipe: recipe, argv: ["true"], timeout_min: 1, title: keeps, keep: true, result: true }\n  plain: { recipe: recipe, argv: ["true"], timeout_min: 1, title: plain, result: true }\n`,
  );
  writeFileSync(join(dir, "src", "main.ts"), `export default { tools: { ${name}: { ask: (input, ctx) => ctx.host("checks.kept", input) } } };\n`);
}

async function keptWorld(files: Map<string, Uint8Array>, kept?: (id: string) => Promise<Uint8Array | undefined>) {
  const root = mkdtempSync(join(tmpdir(), "ahq-kept-"));
  stub(root, "keeper");
  stub(root, "outsider");
  const x = await hostWorld({ dirs: { official: root }, livenessMs: 10_000 });
  for (const m of ["keeper", "outsider"]) if (!x.host.registry.modules.has(m)) throw new Error(`${m} did not load: ${x.host.registry.refused.get(m) ?? "absent"}`);
  const store = x.core.store, limits = x.core.settings.limits;
  const reach: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "", expiresAt: new Date(8.64e15) }), remote: (r) => r, openPulls: async () => [] };
  bindCheckFns(x.host, { store, ws: x.ws, codeHost: reach, listed: () => true, checks: { run: (b) => runCheck(store, b, { limits }), result: checkResult, verify: (r, b) => verifyReceipt(SIGNER, r, b), kept: kept ?? (async (id) => files.get(id)) } });
  return x;
}

/** A check of `module`'s recipe `run`, ended as the reconciler ends it (with its receipt) unless `running`. */
async function check(x: HostWorld, module: string, run: string, o: { running?: boolean } = {}): Promise<string> {
  const id = await runCheck(x.core.store, { ws: x.ws, module, recipe: { command: ["true"], timeoutMs: 60_000, readOnly: true, hash: "recipe-hash" }, repo: "acme/api", sha: HEAD, run });
  if (o.running) return id;
  const text = JSON.stringify({ changed: 1 });
  const receipt = signReceipt(SIGNER, { check: id, repo: "acme/api", head: HEAD, run, judge: null, policy: null, hash: "recipe-hash", verdict: "pass", ran: true, summary: "done", at: new Date().toISOString(), result: resultHash(text) });
  await x.core.store.pool.query("update core.sandboxes set state = 'exited', ended_at = now(), result = $2, receipt = $3 where id = $1", [id, JSON.stringify({ exitCode: 0, timedOut: false, verdict: null, result: text, log: "" }), JSON.stringify(receipt)]);
  return id;
}

const ask = async (x: HostWorld, module: string, id: string) => x.host.workers.invoke(module, `tool:${module}.ask`, { id }, 10_000, { bound: { connection: module, account: "default" } });

test("a check's kept file is served to the module that ran it, and refused to any other", async () => {
  const files = new Map<string, Uint8Array>();
  h = await keptWorld(files);
  const id = await check(h, "keeper", "keeps");
  files.set(id, Buffer.from(JSON.stringify({ entries: [{ path: "gen/out.txt" }] })));
  expect(await ask(h, "keeper", id)).toEqual({ ok: true, value: { kept: JSON.stringify({ entries: [{ path: "gen/out.txt" }] }) } });
  // Another module's check reads as no check at all.
  expect(await ask(h, "outsider", id)).toMatchObject({ error: expect.any(String), why: expect.stringContaining(`no check ${id} of module outsider`) });
  // A finished check that kept nothing (or more than the cap) has none.
  const empty = await check(h, "keeper", "keeps");
  expect(await ask(h, "keeper", empty)).toEqual({ ok: true, value: { none: true } });
});

test("nothing is served while the check runs, nor for a recipe that keeps no file", async () => {
  const files = new Map<string, Uint8Array>();
  h = await keptWorld(files);
  const running = await check(h, "keeper", "keeps", { running: true });
  files.set(running, Buffer.from("{}"));
  expect(await ask(h, "keeper", running)).toMatchObject({ why: expect.stringContaining("has not finished with a receipt") });
  const plain = await check(h, "keeper", "plain");
  files.set(plain, Buffer.from("{}"));
  expect(await ask(h, "keeper", plain)).toMatchObject({ why: expect.stringContaining("keeps no file") });
});

test("a kept file stored on the row is served as soon as it is committed, and a launcher miss rechecks the row", async () => {
  const files = new Map<string, Uint8Array>();
  let kept: (id: string) => Promise<Uint8Array | undefined> = async () => undefined;
  h = await keptWorld(files, (id) => kept(id));
  const world = h;
  const id = await check(world, "keeper", "keeps");
  // The reconciler stored the copy before the folder went: the row serves it whether or not the purge is marked.
  await world.core.store.pool.query("update core.sandboxes set kept = $2 where id = $1", [id, Buffer.from("stored early")]);
  expect(await ask(world, "keeper", id)).toEqual({ ok: true, value: { kept: "stored early" } });
  await world.core.store.pool.query("update core.sandboxes set kept = null where id = $1", [id]);
  // The folder goes between checks.kept's row read and its launcher read: the recheck finds the stored copy.
  kept = async (got) => {
    if (got !== id) return undefined;
    kept = async () => undefined;
    await world.core.store.pool.query("update core.sandboxes set kept = $2 where id = $1", [id, Buffer.from("stored during the race")]);
    return undefined;
  };
  expect(await ask(world, "keeper", id)).toEqual({ ok: true, value: { kept: "stored during the race" } });
});
