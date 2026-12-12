import { expect, test } from "bun:test";
import { moduleRoutes } from "../../src/board/index.ts";
import type { UserId, WorkspaceId } from "../../src/kinds/index.ts";
import type { ModuleHost } from "../../src/modhost/index.ts";
import { sharePort } from "../../src/board/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";

// The Board's Share of a local module: the preview joins the library hub's export and the code host's destination, and Save files the
// owner's own `publish_module` only with the files read again at the previewed commit. Stand-ins for the module host and the writes.

const SHA = "a".repeat(40);
const TIP = "b".repeat(40);
const DIGEST = `sha256:${"c".repeat(64)}`;
const FILES = [{ path: "manifest.yaml", bytes: 12, text: "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\n" }, { path: "agents/a/AGENTS.md", bytes: 3, text: "hi\n" }];
const ws = "ws" as WorkspaceId, user = "u" as UserId;

type Call = { connection: string; tool: string; args: Record<string, unknown> };
function setup(o: { exported?: unknown; tip?: unknown; write?: ToolResult; tier?: string } = {}) {
  const reads: Call[] = [];
  const writes: (Call & { key: string; user: UserId })[] = [];
  const host = {
    registry: { connection: (c: string) => ({ module: { tier: c === "github" ? (o.tier ?? "official") : "official" } }) },
    async readOwner(c: Call) {
      reads.push(c);
      return { kind: "ok", result: c.tool === "share_preview" ? (o.exported ?? { module: "notes", sha: SHA, digest: DIGEST, files: FILES }) : (o.tip ?? { tip: TIP, removes: ["notes/old.md"], conflict: null }) };
    },
  } as unknown as ModuleHost;
  const port = sharePort(host, { async ownerWriteOnce(_ws, w) { writes.push(w as never); return o.write ?? { kind: "ok", result: { data: { createCommitOnBranch: { commit: { oid: "d".repeat(40) } } } } }; } });
  return { port, reads, writes };
}
const input = { module: "notes", repo: "me/market", ref: "main" };
const save = { ...input, source: SHA, base: TIP, digest: DIGEST };

test("a preview shows the files whole, the tip it lands on and what it removes, reading the destination for exactly those paths", async () => {
  const s = setup();
  expect(await s.port.preview(ws, input)).toEqual({ ...input, source: SHA, base: TIP, digest: DIGEST, files: FILES, removes: ["notes/old.md"], findings: [], conflict: null });
  expect(s.reads.map((r) => `${r.connection}.${r.tool}`)).toEqual(["library_hub.share_preview", "github.publish_tip"]);
  expect(s.reads[0]?.args).toEqual({ module: "notes", whole: true });
  expect(s.reads[1]?.args).toEqual({ repo: "me/market", ref: "main", module: "notes", paths: ["manifest.yaml", "agents/a/AGENTS.md"], bytes: expect.any(Number) });
});

test("a module the scan blocks previews its findings and never reaches the destination; a destination that refuses is a conflict", async () => {
  const blocked = setup({ exported: { module: "notes", sha: SHA, findings: [{ file: "prompts/a.md", rule: "secret-shaped", detail: "text shaped like a token or key" }] } });
  expect(await blocked.port.preview(ws, input)).toMatchObject({ files: [], findings: [{ file: "prompts/a.md", rule: "secret-shaped" }], source: SHA });
  expect(blocked.reads).toHaveLength(1);
  const conflict = setup({ tip: { tip: null, removes: [], conflict: "me/market is not a public repository: a shared module goes to a public one" } });
  expect(await conflict.port.preview(ws, input)).toMatchObject({ base: "", conflict: expect.stringContaining("not a public repository") });
});

test("Save files the owner's own publish_module with the files read again at the previewed commit, once per preview", async () => {
  const s = setup();
  expect(await s.port.publish(ws, user, save)).toEqual({ commit: "d".repeat(40) });
  expect(s.writes).toHaveLength(1);
  expect(s.writes[0]).toMatchObject({ connection: "github", tool: "publish_module", user, args: { repo: "me/market", ref: "main", base: TIP, source: SHA, module: "notes", files: [{ path: "manifest.yaml", text: "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\n" }, { path: "agents/a/AGENTS.md", text: "hi\n" }] } });
  await s.port.publish(ws, user, save);
  expect(s.writes[1]?.key).toBe(s.writes[0]?.key);
  await s.port.publish(ws, user, { ...save, base: "e".repeat(40) });
  expect(s.writes[2]?.key).not.toBe(s.writes[0]?.key);
});

test("Save refuses a module that changed since the preview, one the scan now blocks, and says what the write came to", async () => {
  expect(await setup().port.publish(ws, user, { ...save, digest: `sha256:${"f".repeat(64)}` })).toMatchObject({ kind: "refused", code: "changed" });
  expect(await setup().port.publish(ws, user, { ...save, source: "e".repeat(40) })).toMatchObject({ kind: "refused", code: "changed" });
  const blocked = setup({ exported: { module: "notes", sha: SHA, findings: [{ file: "x", rule: "secret-shaped", detail: "d" }] } });
  expect(await blocked.port.publish(ws, user, save)).toMatchObject({ kind: "refused", code: "share_blocked" });
  expect(blocked.writes).toEqual([]);
  expect(await setup({ write: { kind: "refused", code: "tool_refuses", why: "me/market `main` moved since the preview: preview again" } }).port.publish(ws, user, save)).toMatchObject({ kind: "refused", why: expect.stringContaining("moved since the preview") });
  expect(await setup({ write: { kind: "failed", error: "GitHub said no" } }).port.publish(ws, user, save)).toMatchObject({ kind: "refused", code: "tool_failed" });
  expect(await setup({ write: { kind: "unknown" } }).port.publish(ws, user, save)).toMatchObject({ kind: "refused", code: "delivery_unknown" });
  // A delivered commit whose answer names no oid is still published.
  expect(await setup({ write: { kind: "ok", result: {} } }).port.publish(ws, user, save)).toEqual({ commit: null });
});

test("the routes answer the owner's Board session only, and Save never through the owner MCP", async () => {
  const s = setup();
  const routes = moduleRoutes({ store: {} as never, settings: {} as never, modules: {} as never, fetch: {} as never, root: "", share: s.port });
  const route = (path: string) => routes.find((r) => r.method === "POST" && r.path === path)!;
  const call = (path: string, input: unknown) => route(path).handle({ ws, user, via: "board", input, params: {}, req: new Request("http://board.test/") });
  // The owner MCP's caller refuses a board-only route (owner-mcp.test.ts); the gate refuses any other credential (board-auth.test.ts).
  expect(routes.filter((r) => r.path.startsWith("/api/library/share")).map((r) => [r.path, r.auth, r.boardOnly])).toEqual([
    ["/api/library/share/preview", "session", undefined],
    ["/api/library/share", "session", true],
  ]);
  expect(await call("/api/library/share/preview", input)).toMatchObject({ source: SHA });
  expect(s.writes).toEqual([]);
  expect(await call("/api/library/share", save)).toEqual({ ok: true, commit: "d".repeat(40) });
});

test("only official modules attest: a local module that holds the github connection gets no preview", async () => {
  const { port, reads } = setup({ tier: "local" });
  expect(await port.preview(ws, input)).toMatchObject({ kind: "refused", code: "not_wired" });
  expect(reads).toEqual([]);
});
