import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boardPart } from "../../src/board/index.ts";
import { boardCaller } from "../board-world.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// The Board's Share of a local module, through the real Board: the preview joins the library hub's export and the code host's
// destination, and Save files the owner's own `publish_module` only with the files read again at the previewed commit. The hub and
// GitHub are one module's adapter connections, answered by a scripted adapter.

const SHA = "a".repeat(40);
const TIP = "b".repeat(40);
const DIGEST = `sha256:${"c".repeat(64)}`;
const FILES = [{ path: "manifest.yaml", bytes: 12, text: "protocol: 2\nname: notes\ntitle: Notes\ndescription: Notes.\nversion: 1.0.0\ncore: ^3.0.0\n" }, { path: "agents/a/AGENTS.md", bytes: 3, text: "hi\n" }];

const MODULE = `protocol: 2
version: 1.0.0
core: ^3.0.0
name: sharevendor
title: Share vendor
description: The library hub and GitHub connections the Board's Share reads.
connections:
  library_hub: { transport: { kind: adapter, service: hub }, tools: { read: [share_preview] } }
  github: { transport: { kind: adapter, service: gh }, tools: { read: [publish_tip], write: [publish_module] }, sends: { publish_module: { none: "a test write with no message text" } } }
`;
const dirWith = () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-share-"));
  mkdirSync(join(root, "sharevendor"));
  writeFileSync(join(root, "sharevendor", "manifest.yaml"), MODULE);
  return root;
};

type Call = { connection: string; tool: string; args: Record<string, unknown> };
type Scenario = { exported?: unknown; tip?: unknown; write?: { outcome: "delivered"; result: unknown } | { outcome: "failed"; error: string } | { outcome: "unknown"; why: string } };

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function setup(o: Scenario & { tier?: "official" | "local" } = {}) {
  const reads: Call[] = [];
  const writes: { tool: string; effectKey: string; args: Record<string, unknown> }[] = [];
  h = await hostWorld({
    parts: { board: boardPart },
    withBoard: { listen: { port: 0, hostname: "127.0.0.1" } },
    dirs: o.tier === "local" ? { official: join(mkdtempSync(join(tmpdir(), "ahq-none-"))), local: dirWith() } : { official: dirWith() },
    adapter: {
      async execute(w) {
        writes.push({ tool: w.tool, effectKey: w.effectKey, args: w.args as Record<string, unknown> });
        return o.write ?? { outcome: "delivered", result: { data: { createCommitOnBranch: { commit: { oid: "d".repeat(40) } } } } };
      },
      async read(connection, tool, args) {
        reads.push({ connection, tool, args: args as Record<string, unknown> });
        return { ok: true, result: { structuredContent: tool === "share_preview" ? (o.exported ?? { module: "notes", sha: SHA, digest: DIGEST, files: FILES }) : (o.tip ?? { tip: TIP, removes: ["notes/old.md"], conflict: null }) } };
      },
    },
  });
  await h.q("update core.connections set status = 'connected' where workspace_id = $1 and name in ('library_hub', 'github')", [h.ws]);
  const { call } = boardCaller(h);
  return { call, reads, writes, w: h };
}
const input = { module: "notes", repo: "me/market", ref: "main" };
const save = { ...input, source: SHA, base: TIP, digest: DIGEST };
const preview = (s: Awaited<ReturnType<typeof setup>>, i: Record<string, unknown> = input) => s.call("POST", "/api/library/share/preview", { input: i });
const publish = (s: Awaited<ReturnType<typeof setup>>, i: Record<string, unknown> = save) => s.call("POST", "/api/library/share", { input: i });

test("a preview shows the files whole, the tip it lands on and what it removes, reading the destination for exactly those paths", async () => {
  const s = await setup();
  expect(await preview(s)).toEqual({ status: 200, body: { ...input, source: SHA, base: TIP, digest: DIGEST, files: FILES, removes: ["notes/old.md"], findings: [], conflict: null, consent: expect.objectContaining({ lines: expect.any(Array) }) } });
  expect(s.reads.map((r) => `${r.connection}.${r.tool}`)).toEqual(["library_hub.share_preview", "github.publish_tip"]);
  expect(s.reads[0]?.args).toEqual({ module: "notes", whole: true });
  expect(s.reads[1]?.args).toEqual({ repo: "me/market", ref: "main", module: "notes", paths: ["manifest.yaml", "agents/a/AGENTS.md"], bytes: expect.any(Number) });
});

test("a module the scan blocks previews its findings and never reaches the destination; a destination that refuses is a conflict", async () => {
  const blocked = await setup({ exported: { module: "notes", sha: SHA, findings: [{ file: "prompts/a.md", rule: "secret-shaped", detail: "text shaped like a token or key" }] } });
  expect((await preview(blocked)).body).toMatchObject({ files: [], findings: [{ file: "prompts/a.md", rule: "secret-shaped" }], source: SHA });
  expect(blocked.reads).toHaveLength(1);
  await h?.close();
  const conflict = await setup({ tip: { tip: null, removes: [], conflict: "me/market is not a public repository: a shared module goes to a public one" } });
  expect((await preview(conflict)).body).toMatchObject({ base: "", conflict: expect.stringContaining("not a public repository") });
});

test("Save files the owner's own publish_module with the files read again at the previewed commit, once per preview", async () => {
  const s = await setup();
  expect(await publish(s)).toEqual({ status: 200, body: { ok: true, commit: "d".repeat(40) } });
  expect(s.writes).toHaveLength(1);
  expect(s.writes[0]).toMatchObject({ tool: "publish_module", args: { repo: "me/market", ref: "main", base: TIP, source: SHA, module: "notes", files: FILES.map((f) => ({ path: f.path, text: f.text })) } });
  // The same preview is the same write: a second press settles on the first's outcome, a different base is another write.
  await publish(s);
  expect(s.writes).toHaveLength(1);
  await publish(s, { ...save, base: "e".repeat(40) });
  expect(s.writes).toHaveLength(2);
});

test("Save refuses a module that changed since the preview, one the scan now blocks, and says what the write came to", async () => {
  const s = await setup();
  expect((await publish(s, { ...save, digest: `sha256:${"f".repeat(64)}` })).body).toMatchObject({ code: "changed" });
  expect((await publish(s, { ...save, source: "e".repeat(40) })).body).toMatchObject({ code: "changed" });
  expect(s.writes).toEqual([]);
  await h?.close();
  const blocked = await setup({ exported: { module: "notes", sha: SHA, findings: [{ file: "x", rule: "secret-shaped", detail: "d" }] } });
  expect((await publish(blocked)).body).toMatchObject({ code: "share_blocked" });
  expect(blocked.writes).toEqual([]);
  await h?.close();
  // A module that can't be installed as a third-party one is a finding on the preview and refused at Save.
  const unfit = [{ path: "manifest.yaml", bytes: 3, text: "protocol: 2\n" }];
  const noAccess = await setup({ exported: { module: "notes", sha: SHA, digest: DIGEST, files: unfit } });
  expect((await preview(noAccess)).body).toMatchObject({ findings: [{ file: "manifest.yaml", rule: "access" }], consent: null });
  expect((await publish(noAccess)).body).toMatchObject({ code: "share_blocked" });
  expect(noAccess.writes).toEqual([]);
  await h?.close();
  expect((await publish(await setup({ write: { outcome: "failed", error: "GitHub said no" } }))).body).toMatchObject({ code: "tool_failed" });
  await h?.close();
  expect((await publish(await setup({ write: { outcome: "unknown", why: "lost" } }))).body).toMatchObject({ code: "delivery_unknown" });
  await h?.close();
  // A delivered commit whose answer names no oid is still published.
  expect((await publish(await setup({ write: { outcome: "delivered", result: {} } }))).body).toEqual({ ok: true, commit: null });
});

test("only official modules attest: a local module that holds the github connection gets no preview", async () => {
  const s = await setup({ tier: "local" });
  expect((await preview(s)).body).toMatchObject({ code: "not_wired" });
  expect(s.reads).toEqual([]);
});
