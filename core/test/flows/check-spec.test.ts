import { createHash } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindCheckFns } from "../../src/code/index.ts";
import { checkResult, CheckSpec, runCheck, verifyReceipt, type CodeHost } from "../../src/sandbox/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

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

// `checks.input`: a module uploads a file and names it in an `input` spec field. The bytes are kept under the module (the staged-file
// store), and a check of another module, or of a sha nobody uploaded, is refused before anything is recorded.

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function stub(root: string, name: string) {
  const dir = join(root, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "recipe"), { recursive: true });
  writeFileSync(join(dir, "recipe", "run.sh"), "true\n");
  writeFileSync(
    join(dir, "manifest.yaml"),
    `protocol: 2\nversion: 1.0.0\ncore: ^1.0.0\nname: ${name}\ntitle: ${name}\ndescription: A module written by a test.\nworker: { entry: src/main.ts }\nconnections:\n  ${name}:\n    transport: { kind: worker }\n    tools: { read: [upload, start] }\nchecks:\n  judge: { recipe: recipe, argv: ["true"], timeout_min: 1, title: judge, spec: { context: input }, result: true }\n`,
  );
  writeFileSync(join(dir, "src", "main.ts"), `export default { tools: { ${name}: { upload: (input, ctx) => ctx.host("checks.input", input), start: (input, ctx) => ctx.host("checks.run", input) } } };\n`);
}

async function inputWorld() {
  const root = mkdtempSync(join(tmpdir(), "ahq-input-"));
  stub(root, "judger");
  stub(root, "outsider");
  const x = await hostWorld({ dirs: { official: root }, livenessMs: 10_000 });
  for (const m of ["judger", "outsider"]) if (!x.host.registry.modules.has(m)) throw new Error(`${m} did not load: ${x.host.registry.refused.get(m) ?? "absent"}`);
  const store = x.core.store, limits = x.core.settings.limits;
  const reach: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "", expiresAt: new Date(8.64e15) }), remote: (r) => r, openPulls: async () => [] };
  bindCheckFns(x.host, { store, ws: x.ws, codeHost: reach, listed: () => true, checks: { run: (b) => runCheck(store, b, { limits }), result: checkResult, verify: (r, b) => verifyReceipt("s".repeat(40), r, b), kept: async () => undefined } });
  return x;
}

// The tool's own answer: its value, or the refusal as a thrown error.
async function call(x: HostWorld, module: string, tool: string, input: unknown): Promise<unknown> {
  const r = (await x.host.workers.invoke(module, `tool:${module}.${tool}`, input, 10_000, { bound: { connection: module, account: "default" } })) as { ok?: true; value?: unknown; why?: string; error?: string };
  if (r.ok) return r.value;
  throw new Error(r.why ?? r.error ?? "refused");
}
const sha256 = (t: string) => createHash("sha256").update(t).digest("hex");
const start = (x: HostWorld, module: string, context: string) => call(x, module, "start", { check: "judge", repo: "acme/api", sha: "a".repeat(40), spec: { context } });

test("an uploaded input is kept under its module and names a check's input field", async () => {
  h = await inputWorld();
  const content = JSON.stringify({ title: "t", threads: Array.from({ length: 100 }, (_, i) => ({ body: "x".repeat(1000), i })) });
  expect(content.length).toBeGreaterThan(100_000);
  expect(await call(h, "judger", "upload", { content })).toEqual({ sha256: sha256(content) });
  expect(await h.q("select module, convert_from(bytes, 'UTF8') = $1 as same from core.staged_files", [content])).toEqual([{ module: "judger", same: true }]);
  const ran = await start(h, "judger", sha256(content));
  expect(ran).toMatchObject({ id: expect.stringMatching(/^chk_/) });
  expect(await h.q("select spec->'spec' as spec from core.sandboxes where kind = 'check'")).toEqual([{ spec: { context: sha256(content) } }]);
  // Uploading the same bytes again is the same file.
  await call(h, "judger", "upload", { content });
  expect(await h.q("select count(*)::int as n from core.staged_files")).toEqual([{ n: 1 }]);
}, 30_000);

test("an input sha no module uploaded, or one another module uploaded, refuses the run", async () => {
  h = await inputWorld();
  const { sha256: sha } = (await call(h, "judger", "upload", { content: "hello" })) as { sha256: string };
  await expect(start(h, "judger", sha256("never uploaded"))).rejects.toThrow(/no file this module uploaded/);
  await expect(start(h, "outsider", sha)).rejects.toThrow(/no file this module uploaded/);
  await expect(call(h, "judger", "upload", { content: "" })).rejects.toThrow();
  await expect(call(h, "judger", "upload", { content: "x".repeat(2 * 1024 * 1024 + 1) })).rejects.toThrow();
  expect(await h.q("select count(*)::int as n from core.sandboxes")).toEqual([{ n: 0 }]);
}, 30_000);
