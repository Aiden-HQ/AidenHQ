import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest, writeDigest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { checkPlan, createExecutor } from "../../../src/modhost/index.ts";
import { GOOGLE } from "../src/client.ts";
import { google } from "../src/module.ts";

// docs_reply and docs_comment_create render one Drive comments POST, and the manifest's verify binds each to its own route and text.

const plans = google(GOOGLE).plans!.google_workspace!;
const ctx = {} as never;
const doc = "https://docs.google.com/document/d/doc1/edit";
const sent = (plan: unknown) => (plan as { requests: unknown[] }).requests;
const CONNECTION = "google_workspace";
const BOARD = "https://board.example";
const DRIVE = "https://www.googleapis.com/auth/drive";
const DRIVE_FILE = "https://www.googleapis.com/auth/drive.file";

/** The real manifest, parsed once: what the executor reads for the connection's optional scopes. */
function manifest() {
  const parsed = parseManifest(parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.manifest;
}

/** A write through the real executor with a fake store, net and grant: the module's own plan renders the request. */
async function execute(tool: "docs_reply" | "docs_comment_create", scopes: string[] | undefined) {
  const m = manifest();
  const args = tool === "docs_reply" ? { document: doc, comment_id: "c1", content: "Thanks, done." } : { document: doc, content: "Please check this." };
  const rendered = await plans[tool]!(args, ctx);
  const row = {
    id: "w1", task_id: null, origin: { kind: "owner" }, claimant: null, connection: CONNECTION, tool, account: null,
    args, rendered, digest: "", effect_key: "e1", authority: "owner", signed: null, offered: true, drift: null, signs: "content",
  };
  row.digest = writeDigest(row);
  const store = { pool: { query: async (sql: string) => (sql.includes("from core.writes") ? { rows: [row] } : { rows: [{}] }) } };
  const requests: string[] = [];
  const executor = createExecutor({
    store: store as never,
    ws: "00000000-0000-4000-8000-000000000000" as never,
    registry: { ownerOf: () => ({ name: "google", manifest: m }) } as never,
    workers: {} as never,
    mcp: {} as never,
    net: {
      allowHttp: true,
      request: async (url: URL) => {
        requests.push(url.toString());
        return { status: 200, headers: {}, body: Buffer.from('{"id":"c1"}') };
      },
    } as never,
    credentials: { headers: async () => ({ authorization: "Bearer token-work" }) } as never,
    creds: { accounts: async () => [{ account: "work", isDefault: true }], grantedScopes: async () => scopes } as never,
    vault: {} as never,
    board: BOARD,
    timeoutOf: () => 5_000,
  });
  const out = await executor.execute({ ws: "00000000-0000-4000-8000-000000000000" as never, writeId: "w1" as never, connection: CONNECTION, tool, args, rendered, effectKey: "e1" });
  return { out, requests };
}

test("docs_reply posts a reply in the thread its comment_id names", async () => {
  expect(sent(await plans.docs_reply!({ document: doc, comment_id: "c1", content: "Thanks, done." }, ctx))).toEqual([
    { method: "POST", path: `${GOOGLE.www}/drive/v3/files/doc1/comments/c1/replies`, body: { content: "Thanks, done." } },
  ]);
});

test("docs_comment_create posts a new thread on the Doc its URL or id names", async () => {
  expect(sent(await plans.docs_comment_create!({ document: "https://drive.google.com/open?id=doc2", content: "  Please check this.  " }, ctx))).toEqual([
    { method: "POST", path: `${GOOGLE.www}/drive/v3/files/doc2/comments`, query: { fields: "id,content,author,createdTime,modifiedTime" }, body: { content: "  Please check this.  " } },
  ]);
});

test("the inputs refuse a reply without a thread and a comment with no text", async () => {
  expect(() => plans.docs_reply!({ document: doc, content: "No thread" }, ctx)).toThrow();
  expect(() => plans.docs_comment_create!({ document: doc, content: "   " }, ctx)).toThrow();
});

test("the comment writes sign their content and declare the optional drive scope they need", () => {
  const m = manifest();
  for (const tool of ["docs_reply", "docs_comment_create"]) {
    const send = m.connections?.[CONNECTION]?.sends?.[tool];
    expect(send?.signs).toBe("content");
    expect(send?.requires_scope).toEqual({ group: "drive", detail: "Docs AidenHQ created or uploaded work without it, but the grant cannot tell whether this Doc is one" });
    expect(send?.verify?.content).toEqual({ arg: "content", at: "/content" });
  }
});

test("without the drive grant both comment writes refuse before sending, naming the scope and the connection", async () => {
  for (const tool of ["docs_reply", "docs_comment_create"] as const) {
    const { out, requests } = await execute(tool, [DRIVE_FILE]);
    expect(requests).toHaveLength(0);
    expect(out).toMatchObject({ outcome: "failed" });
    const why = out.outcome === "failed" ? out.error : "";
    expect(why).toContain("Full Drive access");
    expect(why).toContain(DRIVE);
    expect(why).toContain(`${BOARD}/#/settings/connections?connect=${CONNECTION}`);
    expect(why).toContain("Docs AidenHQ created or uploaded work without it");
    expect(why).toContain("account work");
  }
});

test("a saved account with no recorded scopes refuses the comment write before sending", async () => {
  const { out, requests } = await execute("docs_comment_create", undefined);
  expect(requests).toHaveLength(0);
  expect(out).toMatchObject({ outcome: "failed" });
  const why = out.outcome === "failed" ? out.error : "";
  expect(why).toContain(DRIVE);
  expect(why).toContain("account work");
});

test("with the drive grant both comment writes render and send", async () => {
  const create = await execute("docs_comment_create", [DRIVE_FILE, DRIVE]);
  expect(create.out).toMatchObject({ outcome: "delivered" });
  expect(create.requests).toHaveLength(1);
  expect(create.requests[0]).toContain("/drive/v3/files/doc1/comments");

  const reply = await execute("docs_reply", [DRIVE_FILE, DRIVE]);
  expect(reply.out).toMatchObject({ outcome: "delivered" });
  expect(reply.requests).toHaveLength(1);
  expect(reply.requests[0]).toContain("/drive/v3/files/doc1/comments/c1/replies");
});

test("each tool's verify accepts only its own Drive comments route and the text the agent gave", async () => {
  const c = connection();
  const reply = verifyOf("docs_reply");
  const create = verifyOf("docs_comment_create");
  const replyArgs = { document: doc, comment_id: "c1", content: "Thanks, done." };
  const createArgs = { document: doc, content: "Please check this." };

  expect(await checkPlan(c, { tool: reply, plan: (await plans.docs_reply!(replyArgs, ctx)) as never, args: replyArgs, allowHttp: true })).toBeUndefined();
  expect(await checkPlan(c, { tool: create, plan: (await plans.docs_comment_create!(createArgs, ctx)) as never, args: createArgs, allowHttp: true })).toBeUndefined();

  // A reply tool may not use comments.create, and a create tool may not use comments.replies.
  const onOtherRoute = await checkPlan(c, { tool: reply, plan: (await plans.docs_comment_create!(createArgs, ctx)) as never, args: createArgs, allowHttp: true });
  expect(onOtherRoute).toContain("not one of the tool's routes");
  const replyPlan = { requests: [{ method: "POST", path: `${GOOGLE.www}/drive/v3/files/doc1/comments/c1/replies`, body: { content: createArgs.content } }] };
  expect(await checkPlan(c, { tool: create, plan: replyPlan as never, args: createArgs, allowHttp: true })).toContain("not one of the tool's routes");

  // The text in the request is the one the agent gave.
  const altered = { requests: [{ method: "POST", path: `${GOOGLE.www}/drive/v3/files/doc1/comments`, body: { content: "Something else" } }] };
  expect(await checkPlan(c, { tool: create, plan: altered as never, args: createArgs, allowHttp: true })).toContain("is not the argument content");
});

/** The connection's declared verify for a tool, parsed from the real manifest. */
function verifyOf(tool: string) {
  const parsed = parseManifest(parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const sends = parsed.manifest.connections?.google_workspace?.sends?.[tool];
  if (!sends?.verify) throw new Error(`no sends block for ${tool}`);
  return { verify: sends.verify };
}

const connection = () =>
  ({ transport: { kind: "http", base: GOOGLE.www, auth: "none" }, tools: { read: [], write: [], destructive: ["docs_reply", "docs_comment_create"] }, sends: {} }) as never;
