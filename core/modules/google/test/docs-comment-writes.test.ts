import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { checkPlan } from "../../../src/modhost/index.ts";
import { GOOGLE } from "../src/client.ts";
import { google } from "../src/module.ts";

// docs_reply and docs_comment_create render one Drive comments POST, and the manifest's verify binds each to its own route and text.

const plans = google(GOOGLE).plans!.google_workspace!;
const ctx = {} as never;
const doc = "https://docs.google.com/document/d/doc1/edit";
const sent = (plan: unknown) => (plan as { requests: unknown[] }).requests;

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
