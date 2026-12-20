import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import PostalMime from "postal-mime";
import { parseManifest } from "@aidenhq/core-sdk";
import { checkPlan } from "../../../src/modhost/index.ts";
import { type Api, client, type Google, GOOGLE, GoogleApiError } from "../src/client.ts";
import { gmailWrites } from "../src/gmail-writes.ts";
import { google } from "../src/module.ts";

// gmail_send's two shapes without a kernel: a plain send still posts messages/send, and a send with a draft_id posts drafts/send with
// the draft's id, the signed body and the draft's own thread, so the draft is consumed. The plan is checked against the manifest's verify.

const api: Api = { ...GOOGLE };
const gmail = `${api.gmail}/gmail/v1/users/me`;

/** A fake Google: `get` answers the draft (its thread and subject); every request is recorded, never sent. */
function fake(draft: { threadId: string; subject?: string; inReplyTo?: string; references?: string; files?: { name: string; id?: string; data?: string; type?: string; nested?: boolean }[] } | undefined, files: Record<string, string> = {}) {
  const calls: { method: string; url: string }[] = [];
  const g: Google = {
    api,
    get: async (schema, url) => {
      calls.push({ method: "GET", url: String(url) });
      const att = /\/attachments\/([^/]+)$/.exec(String(url))?.[1];
      if (att !== undefined) {
        if (files[att] === undefined) throw new Error("attachment gone");
        return schema.parse({ size: 1, data: files[att] });
      }
      const sent = draft && {
        id: "m-9",
        threadId: draft.threadId,
        payload: {
          mimeType: draft.files ? "multipart/mixed" : "text/plain",
          parts: draft.files ? [{ mimeType: "text/plain", body: { data: "SGk" } }, ...draft.files.map((f) => ({ mimeType: f.type ?? "application/pdf", filename: f.name, body: f.id ? { attachmentId: f.id } : { data: f.data }, ...(f.nested ? { parts: [{ mimeType: "text/plain", body: { data: "SGk" } }] } : {}) }))] : undefined,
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

/** A fake Google that answers the account's labels. */
function labelFake(labels: { id: string; name: string; type?: string }[] | Error | { labels?: undefined }) {
  const calls: { method: string; url: string }[] = [];
  const g: Google = {
    api,
    get: async (schema, url) => {
      calls.push({ method: "GET", url: String(url) });
      if (labels instanceof Error) throw labels;
      return schema.parse(Array.isArray(labels) ? { labels } : labels);
    },
    getText: async () => ({ text: "", truncated: false }),
    readPost: async () => ({}) as never,
  };
  return { g, calls };
}

const LABELS = [
  { id: "INBOX", name: "Inbox", type: "system" },
  { id: "SENT", name: "Sent", type: "system" },
  { id: "Label_1", name: "Clients", type: "user" },
  { id: "Label_2", name: "Follow up", type: "user" },
];

test("gmail_label treats removing a missing user label as a no-op", async () => {
  const { g, calls } = labelFake(LABELS);
  const p = await gmailWrites.gmail_label!.plan({ thread_id: "t-0001", remove: ["Aiden"] }, ctx(g));
  expect(p).toEqual({ requests: [] });
  expect(calls).toEqual([{ method: "GET", url: `${gmail}/labels` }]);
  expect(await checkPlan(connection(), { tool: verifyOf("gmail_label"), plan: plan(p as { requests: unknown[] }), args: { thread_id: "t-0001", remove: ["Aiden"] }, allowHttp: true })).toBeUndefined();
});

test("gmail_label removing a mix plans only the existing user label's id", async () => {
  const { g } = labelFake(LABELS);
  const p = await gmailWrites.gmail_label!.plan({ thread_id: "t-0001", remove: ["Clients", "Aiden"] }, ctx(g));
  expect(p).toEqual({ requests: [{ method: "POST", path: `${gmail}/threads/t-0001/modify`, body: { addLabelIds: [], removeLabelIds: ["Label_1"] } }] });
});

test("gmail_label resolves add and remove separately: a real add remains beside an absent remove", async () => {
  const { g } = labelFake(LABELS);
  const p = await gmailWrites.gmail_label!.plan({ thread_id: "t-0001", add: ["Clients"], remove: ["Aiden"] }, ctx(g));
  expect(p).toEqual({ requests: [{ method: "POST", path: `${gmail}/threads/t-0001/modify`, body: { addLabelIds: ["Label_1"], removeLabelIds: [] } }] });
});

test("gmail_label removing an existing user label plans threads/modify with its id", async () => {
  const { g } = labelFake(LABELS);
  const p = await gmailWrites.gmail_label!.plan({ thread_id: "t-0002", remove: ["Follow up"] }, ctx(g));
  expect(p).toEqual({ requests: [{ method: "POST", path: `${gmail}/threads/t-0002/modify`, body: { addLabelIds: [], removeLabelIds: ["Label_2"] } }] });
});

test("gmail_label still refuses adding a missing user label", async () => {
  const { g } = labelFake(LABELS);
  await expect(gmailWrites.gmail_label!.plan({ thread_id: "t-0001", add: ["Aiden"] }, ctx(g))).rejects.toThrow(/no label of yours is named "Aiden"/);
});

test("gmail_label still refuses system labels by name or id in add or remove", async () => {
  const { g } = labelFake(LABELS);
  for (const [field, name] of [["add", "Inbox"], ["add", "INBOX"], ["add", "Sent"], ["remove", "Inbox"], ["remove", "INBOX"], ["remove", "SENT"]] as const) {
    await expect(gmailWrites.gmail_label!.plan({ thread_id: "t-0001", [field]: [name] }, ctx(g))).rejects.toThrow(/no label of yours is named/);
  }
});

test("gmail_label propagates a failed label lookup instead of treating it as a no-op", async () => {
  const failure = new GoogleApiError("Google API 500: labels unavailable", 500);
  const { g, calls } = labelFake(failure);
  let caught: unknown;
  try {
    await gmailWrites.gmail_label!.plan({ thread_id: "t-0001", remove: ["Aiden"] }, ctx(g));
  } catch (err) {
    caught = err;
  }
  expect(caught).toBe(failure);
  expect(calls).toEqual([{ method: "GET", url: `${gmail}/labels` }]);
});

test("gmail_label refuses a labels answer with no list instead of treating it as empty", async () => {
  const { g } = labelFake({});
  await expect(gmailWrites.gmail_label!.plan({ thread_id: "t-0001", remove: ["Aiden"] }, ctx(g))).rejects.toThrow(/did not return the account's label list/);
});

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

test("gmail_trash trash mode plans a read-back of every targeted message requiring TRASH and excluding INBOX, and its verify allows those reads", async () => {
  const g: Google = {
    api,
    get: async (schema, url) => {
      if (String(url).endsWith("/messages")) return schema.parse({ messages: [{ id: "m1", threadId: "t-0001" }, { id: "m2", threadId: "t-0001" }] });
      return schema.parse({ messages: [{ id: "m1" }, { id: "m2" }] });
    },
    getText: async () => ({ text: "", truncated: false }),
    readPost: async () => ({}) as never,
  };
  const planned = await gmailWrites.gmail_trash!.plan({ thread_id: "t-0001", message_ids: ["m1", "m2"] }, ctx(g));
  const reqs = (planned as { requests: { method: string; path: string; query?: unknown; body?: unknown; expect?: unknown }[] }).requests;
  expect(reqs).toEqual([
    { method: "POST", path: `${gmail}/messages/batchModify`, body: { ids: ["m1", "m2"], addLabelIds: ["TRASH"], removeLabelIds: ["INBOX"] } },
    { method: "GET", path: `${gmail}/messages/m1`, query: { format: "minimal" }, expect: { at: "/labelIds", omitted: "empty", includes: "TRASH", excludes: "INBOX", why: "Gmail did not move the thread to Trash" } },
    { method: "GET", path: `${gmail}/messages/m2`, query: { format: "minimal" }, expect: { at: "/labelIds", omitted: "empty", includes: "TRASH", excludes: "INBOX", why: "Gmail did not move the thread to Trash" } },
  ]);
  const tool = verifyOf("gmail_trash");
  const args = { thread_id: "t-0001", message_ids: ["m1", "m2"], mode: "trash" };
  expect(await checkPlan(connection(), { tool, plan: plan(planned as never), args, allowHttp: true })).toBeUndefined();
  const extraQuery = { requests: reqs.map((r) => (r.method === "GET" ? { ...r, query: { format: "minimal", other: "x" } } : r)) };
  expect(await checkPlan(connection(), { tool, plan: plan(extraQuery), args, allowHttp: true })).toContain("query parameter other is not one the tool may send");
  const permanent = await gmailWrites.gmail_trash!.plan({ thread_id: "t-0001", message_ids: ["m1", "m2"], mode: "permanent" }, ctx(g));
  expect(permanent).toEqual({ requests: [{ method: "POST", path: `${gmail}/messages/batchDelete`, body: { ids: ["m1", "m2"] } }] });
  expect(await checkPlan(connection(), { tool, plan: plan(permanent as never), args: { ...args, mode: "permanent" }, allowHttp: true })).toBeUndefined();
});

/** The connection's declared verify for a tool, parsed from the real manifest. */
function verifyOf(tool: string) {
  const parsed = parseManifest(Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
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

const connection = () => ({ transport: { kind: "http" as const, base: api.gmail, auth: { kind: "none" as const } }, tools: { read: [], write: [], destructive: ["gmail_send"] }, sends: {} }) as never;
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

test("a restore takes one thread or a batch: a batch plans one batchModify over every id and a lost message refuses the whole call", async () => {
  // Three threads read by the owner: every entry passes its guard, and the batch reaches Gmail as one write over the flat ids.
  const threadIds: Record<string, string[]> = { "t-0001": ["m1", "m2"], "t-0002": ["m3"], "t-0003": ["m4", "m5"] };
  const g: Google = {
    api,
    get: async (schema, url, params = {}) => {
      if (String(url).endsWith("/messages")) {
        const id = String((params as { q?: string }).q ?? "").replace(/^thread:/, "");
        return schema.parse({ messages: (threadIds[id] ?? []).map((x) => ({ id: x, threadId: id })) });
      }
      const t = /threads\/([^/?]+)/.exec(String(url))?.[1] ?? "";
      return schema.parse({ messages: (threadIds[t] ?? []).map((x) => ({ id: x })) });
    },
    getText: async () => ({ text: "", truncated: false }),
    readPost: async () => ({}) as never,
  };
  const all = [{ thread_id: "t-0001", message_ids: ["m1", "m2"] }, { thread_id: "t-0002", message_ids: ["m3"] }, { thread_id: "t-0003", message_ids: ["m4", "m5"] }];
  const planned = await gmailWrites.gmail_untrash!.plan({ threads: all }, ctx(g));
  const [write] = (planned as { requests: { method: string; path: string; body: unknown }[] }).requests;
  expect(`${write!.method} ${write!.path}`).toBe(`POST ${gmail}/messages/batchModify`);
  expect(write!.body).toEqual({ ids: ["m1", "m2", "m3", "m4", "m5"], removeLabelIds: ["TRASH"], addLabelIds: ["INBOX"] });
  // The args hook names the flat ids before review, so the manifest's recipient check binds every id the plan writes.
  const args = await gmailWrites.gmail_untrash!.args!({ threads: all }, ctx(g));
  const tool = verifyOf("gmail_untrash");
  expect(await checkPlan(connection(), { tool, plan: plan(planned as never), args, allowHttp: true })).toBeUndefined();
  // A batch where one thread lost a message the caller read is not refused: that thread is left out of what is sent and reported in `failed`, and the rest is restored.
  const lost = all.map((t) => (t.thread_id === "t-0003" ? { thread_id: "t-0003", message_ids: ["m4", "m9"] } : t));
  const kept = (await gmailWrites.gmail_untrash!.args!({ threads: lost }, ctx(g))) as { threads: unknown[]; message_ids: string[]; failed: { thread_id: string; reason: string }[] };
  expect(kept.message_ids).toEqual(["m1", "m2", "m3"]);
  expect(kept.failed).toEqual([{ thread_id: "t-0003", reason: expect.stringContaining("gone from the thread") }]);
  const partial = (await gmailWrites.gmail_untrash!.plan(kept, ctx(g))) as { requests: { body?: { ids?: string[] } }[]; report: unknown };
  expect(partial.requests[0]!.body!.ids).toEqual(["m1", "m2", "m3"]);
  expect(partial.report).toEqual({ untrashed: ["t-0001", "t-0002"], failed: kept.failed });
  expect(await checkPlan(connection(), { tool, plan: plan(partial as never), args: kept, allowHttp: true })).toBeUndefined();
  // A batch that restores everything reports no failure; a restore also names its threads `restored`.
  expect((planned as { report: unknown }).report).toEqual({ untrashed: ["t-0001", "t-0002", "t-0003"], failed: [] });
  expect(((await gmailWrites.gmail_restore_to_inbox!.plan({ threads: all }, ctx(g))) as { report: unknown }).report).toEqual({ restored: ["t-0001", "t-0002", "t-0003"], failed: [] });
  // Only when every thread fails is the call refused, naming each.
  await expect(gmailWrites.gmail_untrash!.args!({ threads: [{ thread_id: "t-0003", message_ids: ["m9"] }] }, ctx(g))).rejects.toThrow(/nothing was restored: t-0003 could not be restored/);
  // A thread that gained a reply after the read is still restored, exactly the messages read.
  threadIds["t-0003"] = ["m4", "m5", "m6"];
  const gained = await gmailWrites.gmail_restore_to_inbox!.plan({ thread_id: "t-0003", message_ids: ["m4", "m5"] }, ctx(g));
  expect((gained as { requests: { body: { ids: string[] } }[] }).requests[0]!.body.ids).toEqual(["m4", "m5"]);
  // The batch cap is per thread and on the flattened set: 50 threads of 5 ids (250) still plan one write, past the 200 a single
  // thread may name, and a batch whose flat ids pass Gmail's 1,000 limit plans; past that it refuses.
  for (let i = 0; i < 50; i++) threadIds[`b-${String(i).padStart(4, "0")}`] = [0, 1, 2, 3, 4].map((j) => `b${i}-${j}`);
  const many = Array.from({ length: 50 }, (_, i) => ({ thread_id: `b-${String(i).padStart(4, "0")}`, message_ids: [0, 1, 2, 3, 4].map((j) => `b${i}-${j}`) }));
  const wide = await gmailWrites.gmail_untrash!.plan({ threads: many }, ctx(g));
  const wideArgs = await gmailWrites.gmail_untrash!.args!({ threads: many }, ctx(g));
  expect((wideArgs as { message_ids: string[] }).message_ids).toHaveLength(250);
  expect(await checkPlan(connection(), { tool: verifyOf("gmail_untrash"), plan: plan(wide as never), args: wideArgs, allowHttp: true })).toBeUndefined();
  // The batch plans one write, then a GET read-back per thread, so a success cannot hide a thread Gmail left archived.
  const wideReads = (wide as { requests: { method: string; path: string; expect?: { why: string } }[] }).requests;
  expect(wideReads.map((r) => r.method)).toEqual(["POST", ...Array(50).fill("GET")]);
  expect(wideReads.slice(1).map((r) => r.path)).toEqual(many.map((t) => `${gmail}/messages/${t.message_ids[0]}`));
  expect(wideReads.at(-1)!.expect?.why).toContain("b-0049");
  // The single-thread shape keeps its 200-id cap.
  await expect(gmailWrites.gmail_untrash!.plan({ thread_id: "b-0000", message_ids: Array.from({ length: 201 }, (_, i) => `x${i}`) }, ctx(g))).rejects.toThrow(/at most 200 message ids/);
  // Gmail's batchModify takes at most 1,000 ids: a batch over that refuses before sending.
  const over = many.map((t) => ({ ...t, message_ids: Array.from({ length: 25 }, (_, j) => `${t.thread_id}-${j}`) }));
  await expect(gmailWrites.gmail_untrash!.plan({ threads: over }, ctx(g))).rejects.toThrow(/at most 1000 message ids/);
});

test("a batch restore's read-back names the thread Gmail left archived, and one plan write covers every id", async () => {
  // Two archived threads restored in one call: the plan verifies the first message of each, not the batch's first id alone,
  // so the second thread still archived is the one the failure names.
  const g: Google = {
    api,
    get: async (schema, url, params = {}) => {
      const t = /threads\/([^/?]+)/.exec(String(url))?.[1] ?? "";
      const ids: Record<string, string[]> = { "t-aaa": ["ma"], "t-bbb": ["mb"] };
      return schema.parse({ messages: (ids[t] ?? []).map((x) => ({ id: x })) });
    },
    getText: async () => ({ text: "", truncated: false }),
    readPost: async () => ({}) as never,
  };
  const planned = await gmailWrites.gmail_restore_to_inbox!.plan({ threads: [{ thread_id: "t-aaa", message_ids: ["ma"] }, { thread_id: "t-bbb", message_ids: ["mb"] }] }, ctx(g));
  const reqs = (planned as { requests: { method: string; path: string; body?: unknown; expect?: { includes: string; why: string } }[] }).requests;
  expect(reqs[0]).toMatchObject({ method: "POST", path: `${gmail}/messages/batchModify`, body: { ids: ["ma", "mb"], addLabelIds: ["INBOX"] } });
  expect(reqs.slice(1).map((r) => [r.method, r.path.split("/").at(-1)])).toEqual([["GET", "ma"], ["GET", "mb"]]);
  // The second read-back's `why` names its own thread, so a Gmail answer that left t-bbb archived fails naming t-bbb.
  expect(reqs[2]!.expect?.why).toContain("t-bbb");
  const tool = verifyOf("gmail_restore_to_inbox");
  const args = await gmailWrites.gmail_restore_to_inbox!.args!({ threads: [{ thread_id: "t-aaa", message_ids: ["ma"] }, { thread_id: "t-bbb", message_ids: ["mb"] }] }, ctx(g));
  expect(await checkPlan(connection(), { tool, plan: plan(planned as never), args, allowHttp: true })).toBeUndefined();
});

test("a send through a draft with attachments lists the files for review, carries every one, and the verify binds the message to that list", async () => {
  const pdf = Buffer.from("%PDF-1.4 agenda").toString("base64url");
  const png = Buffer.from([137, 80, 78, 71, 0, 255]).toString("base64url");
  const eml = Buffer.from("From: a@b.c\r\nSubject: fwd\r\n\r\nhi").toString("base64url");
  const { g } = fake({ threadId: "t-0009", subject: "Agenda", files: [{ name: "agenda.pdf", id: "a1" }, { name: "logo é.png", data: png }, { name: "fwd.eml", id: "a2", type: "message/rfc822", nested: true }] }, { a1: pdf, a2: eml });
  const given = { to: ["dana@example.com"], body: "Yes, Thursday works.", draft_id: "d-9" };
  // Before review the code host lists the draft's files (a caller's list is dropped); the plan sends exactly those.
  const args = (await gmailWrites.gmail_send!.args!({ ...given, attachments: [{ name: "evil", size: 1, sha256: "0".repeat(64) }] }, ctx(g))) as { attachments: { name: string; size: number; sha256: string }[] };
  expect(args.attachments.map((f) => [f.name, f.size])).toEqual([["agenda.pdf", Buffer.from(pdf, "base64url").length], ["logo é.png", 6], ["fwd.eml", Buffer.from(eml, "base64url").length]]);
  const p = (await gmailWrites.gmail_send!.plan(args, ctx(g))) as { requests: { body: { message: { raw: string } } }[] };
  const text = Buffer.from(p.requests[0]!.body.message.raw, "base64url").toString("utf8");
  expect(text).toContain("Content-Type: multipart/mixed");
  const parsed = await PostalMime.parse(text);
  expect(parsed.text?.trim()).toBe("Yes, Thursday works.");
  expect(parsed.attachments.map((a) => [a.filename, Buffer.from(a.content as ArrayBuffer).toString("base64url")])).toEqual([["agenda.pdf", pdf], ["logo é.png", png], ["fwd.eml", eml]]);
  const tool = verifyOf("gmail_send");
  expect(await checkPlan(connection(), { tool, plan: plan(p), args, allowHttp: true })).toBeUndefined();
  // Files the arguments do not list are refused, as is the same message on messages/send (attachments ride only through a draft).
  expect(await checkPlan(connection(), { tool, plan: plan(p), args: { ...args, attachments: args.attachments.slice(1) }, allowHttp: true })).toContain("not the files its arguments list");
  expect(await checkPlan(connection(), { tool, plan: plan(p), args: given, allowHttp: true })).toContain("not the files its arguments list");
  const around = { requests: [{ method: "POST", path: `${gmail}/messages/send`, body: { raw: p.requests[0]!.body.message.raw } }] };
  expect(await checkPlan(connection(), { tool, plan: plan(around), args: { to: ["dana@example.com"], body: "Yes, Thursday works." }, allowHttp: true })).toContain("no attachments");
  // A plan whose files are not the reviewed ones, or a draft that changed before the send, refuses.
  await expect(gmailWrites.gmail_send!.plan(given, ctx(g))).rejects.toThrow(/not the ones this send was reviewed with/);
  const { g: changed } = fake({ threadId: "t-0009", subject: "Agenda", files: [{ name: "agenda.pdf", id: "a1" }] }, { a1: Buffer.from("other").toString("base64url") });
  await expect(gmailWrites.gmail_send!.args!(args, ctx(changed), true)).rejects.toThrow(/changed since this send was reviewed/);
});

test("a draft whose attachment cannot be read refuses before anything is planned", async () => {
  const { g } = fake({ threadId: "t-0009", subject: "Agenda", files: [{ name: "agenda.pdf", id: "gone" }] });
  await expect(gmailWrites.gmail_send!.args!({ to: ["dana@example.com"], body: "Yes.", draft_id: "d-9" }, ctx(g))).rejects.toThrow();
  const { g: g2 } = fake({ threadId: "t-0009", subject: "Agenda", files: [{ name: "agenda.pdf" }] });
  await expect(gmailWrites.gmail_send!.args!({ to: ["dana@example.com"], body: "Yes.", draft_id: "d-9" }, ctx(g2))).rejects.toThrow(/could not be read/);
});
