import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindCheckFns } from "../../src/code/index.ts";
import { checkResult, runCheck, verifyReceipt, type CodeHost } from "../../src/sandbox/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// `checks.stop`: a module stops its own running check (a review of a head the PR has left); the box's desired run then reads the
// stop reason, as it does for any sandbox. A finished check, another module's check and a repeat change nothing.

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
  writeFileSync(join(dir, "src", "main.ts"), `export default { tools: { ${name}: { ask: (input, ctx) => ctx.host("checks.stop", input) } } };\n`);
}

async function stopWorld() {
  const root = mkdtempSync(join(tmpdir(), "ahq-stop-"));
  stub(root, "keeper");
  stub(root, "outsider");
  const x = await hostWorld({ dirs: { official: root }, livenessMs: 10_000 });
  for (const m of ["keeper", "outsider"]) if (!x.host.registry.modules.has(m)) throw new Error(`${m} did not load: ${x.host.registry.refused.get(m) ?? "absent"}`);
  const store = x.core.store, limits = x.core.settings.limits;
  const reach: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "", expiresAt: new Date(8.64e15) }), remote: (r) => r, openPulls: async () => [] };
  bindCheckFns(x.host, { store, ws: x.ws, codeHost: reach, listed: () => true, checks: { run: (b) => runCheck(store, b, { limits }), result: checkResult, verify: (r, b) => verifyReceipt(SIGNER, r, b), kept: async () => undefined } });
  return x;
}

const start = (x: HostWorld, module: string) => runCheck(x.core.store, { ws: x.ws, module, recipe: { command: ["true"], timeoutMs: 60_000, readOnly: true, hash: "recipe-hash" }, repo: "acme/api", sha: HEAD, run: "keeps" });
const reason = async (x: HostWorld, id: string) => (await x.core.store.pool.query("select stop_reason from core.sandboxes where id = $1", [id])).rows[0]?.stop_reason;
const ask = async (x: HostWorld, module: string, id: string) => x.host.workers.invoke(module, `tool:${module}.ask`, { id }, 30_000, { bound: { connection: module, account: "default" } });

test("a module stops its own running check; another module's is no check at all, and a finished one is left as it ended", async () => {
  h = await stopWorld();
  const running = await start(h, "keeper");
  expect(await ask(h, "outsider", running)).toMatchObject({ why: expect.stringContaining(`no check ${running} of module outsider`) });
  expect(await reason(h, running)).toBeNull();
  expect(await ask(h, "keeper", running)).toEqual({ ok: true, value: { stopped: true } });
  expect(await reason(h, running)).toBe("superseded");
  // A repeat keeps the first reason.
  await h.core.store.pool.query("update core.sandboxes set stop_reason = 'deadline' where id = $1", [running]);
  expect(await ask(h, "keeper", running)).toEqual({ ok: true, value: { stopped: true } });
  expect(await reason(h, running)).toBe("deadline");
  const done = await start(h, "keeper");
  await h.core.store.pool.query("update core.sandboxes set state = 'exited', ended_at = now() where id = $1", [done]);
  expect(await ask(h, "keeper", done)).toEqual({ ok: true, value: { stopped: false } });
  expect(await reason(h, done)).toBeNull();
});
