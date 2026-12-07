import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { checkPlan } from "../../../src/modhost/index.ts";
import { type Api, client, type Google, GOOGLE } from "../src/client.ts";
import { gmailWrites } from "../src/gmail-writes.ts";
import { google } from "../src/module.ts";

// gmail_send's two shapes without a kernel: a plain send still posts messages/send, and a send with a draft_id posts drafts/send with
// the draft's id, the signed body and the draft's own thread, so the draft is consumed. The plan is checked against the manifest's verify.

const api: Api = { ...GOOGLE };
const gmail = `${api.gmail}/gmail/v1/users/me`;

/** A fake Google: `get` answers the draft (its thread and subject); every request is recorded, never sent. */
function fake(draft: { threadId: string; subject?: string; inReplyTo?: string; references?: string } | undefined) {
  const calls: { method: string; url: string }[] = [];
  const g: Google = {
    api,
    get: async (schema, url) => {
      calls.push({ method: "GET", url: String(url) });
      const sent = draft && {
        threadId: draft.threadId,
        payload: {
          headers: [
            ...(draft.subject === undefined ? [] : [{ name: "Subject", value: draft.subject }]),
            ...(draft.inReplyTo === undefined ? [] : [{ name: "In-Reply-To", value: draft.inReplyTo }]),
            ...(draft.references === undefined ? [] : [{ name: "References", value: draft.references }]),
          ],
        },
      };
      return schema.parse(draft ? { message: sent } : { message: undefined });
    },
    getText: async () => ({ text: "", truncated: false }),
    readPost: async () => ({}) as never,
  };
  return { g, calls };
}

const ctx = (g: Google) => ({ g, ctx: {} as never, zone: async () => "UTC", owner: async () => "me@work.com" });

test("a plain gmail_send plans messages/send with the approved body, unchanged", async () => {
  const { g, calls } = fake(undefined);
  const plan = await gmailWrites.gmail_send!.plan({ to: ["dana@example.com"], subject: "Plan", body: "See you at five." }, ctx(g));
  expect(calls).toEqual([]);
  expect(plan).toMatchObject({ requests: [{ method: "POST", path: `${gmail}/messages/send` }] });
  const body = (plan as { requests: { body: { raw: string; threadId?: string } }[] }).requests[0]!.body;
  expect(body.threadId).toBeUndefined();
  expect(Buffer.from(body.raw, "base64url").toString("utf8")).toContain("To: dana@example.com\r\n");
});

test("a draft written as a reply keeps its own In-Reply-To and References when sent through draft_id", async () => {
  const { g } = fake({ threadId: "t-0009", subject: "Agenda", inReplyTo: "<a@x>", references: "<a@x>" });
  const plan = await gmailWrites.gmail_send!.plan({ to: ["dana@example.com"], body: "Yes.", draft_id: "d-9" }, ctx(g));
  const raw = (plan as { requests: { body: { message: { raw: string } } }[] }).requests[0]!.body.message.raw;
  const text = Buffer.from(raw, "base64url").toString("utf8");
  expect(text).toContain("In-Reply-To: <a@x>\r\n");
  expect(text).toContain("References: <a@x>\r\n");
});

test("a gmail_send with a draft_id plans drafts/send: the draft's id, its thread, and the approved text under its own subject", async () => {
  const { g, calls } = fake({ threadId: "t-0009", subject: "Agenda" });
  const plan = await gmailWrites.gmail_send!.plan({ to: ["dana@example.com"], body: "Yes, Thursday works.", draft_id: "d-9" }, ctx(g));
  expect(calls).toEqual([{ method: "GET", url: `${gmail}/drafts/d-9` }]);
  const sent = (plan as { requests: { method: string; path: string; body: { id: string; message: { raw: string; threadId?: string } } }[] }).requests[0]!;
  expect(`${sent.method} ${sent.path}`).toBe(`POST ${gmail}/drafts/send`);
  expect(sent.body.id).toBe("d-9");
  expect(sent.body.message.threadId).toBe("t-0009");
  const text = Buffer.from(sent.body.message.raw, "base64url").toString("utf8");
  expect(text).toContain("Subject: Agenda\r\n");
  expect(Buffer.from(text.split("\r\n\r\n")[1]!, "base64").toString("utf8")).toBe("Yes, Thursday works.");
});

test("a gmail_send with a draft_id refuses a subject or a thread that is not the draft's", async () => {
  const { g } = fake({ threadId: "t-0009", subject: "Agenda" });
  await expect(gmailWrites.gmail_send!.plan({ to: ["dana@example.com"], subject: "Other", body: "x", draft_id: "d-9" }, ctx(g))).rejects.toThrow(/keeps the draft's own subject/);
  await expect(gmailWrites.gmail_send!.plan({ to: ["dana@example.com"], thread_id: "t-0001", body: "x", draft_id: "d-9" }, ctx(g))).rejects.toThrow(/is in thread t-0009, not t-0001/);
});

test("gmail_draft_delete plans exactly one draft's deletion", async () => {
  const { g } = fake(undefined);
  const plan = await gmailWrites.gmail_draft_delete!.plan({ draft_id: "d-9" }, ctx(g));
  expect(plan).toMatchObject({ requests: [{ method: "DELETE", path: `${gmail}/drafts/d-9` }] });
});

/** The connection's declared verify for a tool, parsed from the real manifest. */
function verifyOf(tool: string) {
  const parsed = parseManifest(parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const c = parsed.manifest.connections?.google_workspace;
  const sends = c?.sends?.[tool];
  if (!sends?.verify) throw new Error(`no sends block for ${tool}`);
  return { ...(sends.signs ? { signs: sends.signs } : {}), verify: sends.verify };
}

test("the manifest's verify accepts both send shapes and refuses a mismatched raw or a draft id that is not the argument", async () => {
  const tool = verifyOf("gmail_send");
  const c = connection();
  const plain = { requests: [{ method: "POST", path: `${gmail}/messages/send`, body: { raw: rawOf("Plan", "Hi"), threadId: "t-0001" } }] };
  expect(await checkPlan(c, { tool, plan: plan(plain), args: { to: ["dana@example.com"], subject: "Plan", body: "Hi" }, allowHttp: true })).toBeUndefined();
  const viaDraft = { requests: [{ method: "POST", path: `${gmail}/drafts/send`, body: { id: "d-9", message: { raw: rawOf("Agenda", "Hi"), threadId: "t-0009" } } }] };
  expect(await checkPlan(c, { tool, plan: plan(viaDraft), args: { to: ["dana@example.com"], body: "Hi", draft_id: "d-9" }, allowHttp: true })).toBeUndefined();
  // The draft id in the body must be the argument the agent gave.
  const other = { requests: [{ method: "POST", path: `${gmail}/drafts/send`, body: { id: "d-other", message: { raw: rawOf("Agenda", "Hi"), threadId: "t-0009" } } }] };
  const bad = await checkPlan(c, { tool, plan: plan(other), args: { to: ["dana@example.com"], body: "Hi", draft_id: "d-9" }, allowHttp: true });
  expect(bad).toContain("/id");
  // A drafts/send body with no draft id is refused: the argument given must reach the request.
  expect(await checkPlan(c, { tool, plan: plan({ requests: [{ method: "POST", path: `${gmail}/drafts/send`, body: { message: { raw: rawOf("Agenda", "Hi") } } }] }), args: { to: ["dana@example.com"], body: "Hi", draft_id: "d-9" }, allowHttp: true })).toContain("/id");
  // With a draft_id given, messages/send is not a route this call may take: the draft must be consumed, never sent around.
  const bypass = { requests: [{ method: "POST", path: `${gmail}/messages/send`, body: { raw: rawOf("Plan", "Hi") } }] };
  expect(await checkPlan(c, { tool, plan: plan(bypass), args: { to: ["dana@example.com"], body: "Hi", draft_id: "d-9" }, allowHttp: true })).toContain("not one of the tool's routes");
});

/** A new message's raw, as mimeMessage builds it (the kernel appends the signature to `body`; here the body itself is signed). */
function rawOf(subject: string, body: string): string {
  const text = [`To: dana@example.com`, `Subject: ${subject}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", Buffer.from(body, "utf8").toString("base64")].join("\r\n");
  return Buffer.from(text, "utf8").toString("base64url");
}

const connection = () => ({ transport: { kind: "http" as const, base: api.gmail, auth: "none" as const }, tools: { read: [], write: [], destructive: ["gmail_send"] }, sends: {} }) as never;
const plan = (p: { requests: unknown[] }) => p as never;

test("gmail_draft_delete's verify binds the deleted draft to the argument, one request only", async () => {
  const tool = verifyOf("gmail_draft_delete");
  const c = connection();
  const ok = { requests: [{ method: "DELETE", path: `${gmail}/drafts/d-9` }] };
  expect(await checkPlan(c, { tool, plan: plan(ok), args: { draft_id: "d-9" }, allowHttp: true })).toBeUndefined();
  // A plan deleting a different draft than the one the agent named is refused.
  expect(await checkPlan(c, { tool, plan: plan({ requests: [{ method: "DELETE", path: `${gmail}/drafts/d-other` }] }), args: { draft_id: "d-9" }, allowHttp: true })).toContain("path segment 6");
  // One approved call deletes one draft: a plan carrying several is refused.
  const many = { requests: [{ method: "DELETE", path: `${gmail}/drafts/d-9` }, { method: "DELETE", path: `${gmail}/drafts/d-8` }] };
  expect(await checkPlan(c, { tool, plan: plan(many), args: { draft_id: "d-9" }, allowHttp: true })).toContain("exactly 1");
});
