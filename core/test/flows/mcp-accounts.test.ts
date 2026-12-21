import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentId, AttemptId, TaskId } from "../../src/kinds/index.ts";
import { netPolicy } from "../../src/modhost/index.ts";
import { fakeMcp, type FakeTool } from "../fakes/mcp-server.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// A connection holding several accounts lists the vendor's tools for every live account: the default account's list is the base,
// and a tool it lacks is offered from the first other account that lists it, and called with that account's sign-in.

let h: HostWorld | undefined;
let vendor: Awaited<ReturnType<typeof fakeMcp>> | undefined;
afterEach(async () => {
  await h?.close();
  await vendor?.close();
  h = undefined;
  vendor = undefined;
}, 30_000);

const obj = (properties: Record<string, unknown>): Record<string, unknown> => ({ type: "object", properties });
const text = { type: "string" };
const tool = (name: string, properties: Record<string, unknown> = { query: text }, readOnly = true): FakeTool => ({ name, inputSchema: obj(properties), ...(readOnly ? { annotations: { readOnlyHint: true } } : {}) });
const ONE = "Bearer token-one";
const TWO = "Bearer token-two";

async function setup(lists: { one: FakeTool[]; two: FakeTool[] }, manifestTools = "{ read: [search, lookup], write: [post] }") {
  vendor = await fakeMcp({ tools: [] });
  const v = vendor;
  v.state.toolsFor = (auth) => (auth === TWO ? lists.two : lists.one);
  const root = mkdtempSync(join(tmpdir(), "ahq-mcp-accounts-"));
  mkdirSync(join(root, "chat"), { recursive: true });
  writeFileSync(
    join(root, "chat", "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^3.0.0
name: chat
title: Chat
description: A vendor MCP with two accounts, written by a test.
connections:
  chat:
    transport: { kind: mcp, url: "${v.url}", auth: { kind: oauth, register: dynamic, scopes: { always: [] } } }
    accounts: many
    tools: ${manifestTools}
${manifestTools.includes("post") ? `    sends:
      post: { none: "a test write" }
` : ""}`,
  );
  h = await hostWorld({ dirs: { official: root }, livenessMs: 10_000, net: netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true }), credentials: { "chat/default": { authorization: ONE }, "chat/one": { authorization: ONE }, "chat/two": { authorization: TWO } } });
  const w = h;
  await w.host.credentials.put("chat", "one", { access_token: "token-one" });
  await w.host.credentials.put("chat", "two", { access_token: "token-two" });
  await w.host.refresh();
  const rows = async () => Object.fromEntries((await w.q("select tool, drift, account, input_schema from core.tools where workspace_id = $1 and connection = 'chat' order by tool", [w.ws])).map((r) => [String(r.tool), r]));
  const read = (name: string, args: unknown = { query: "x" }) => w.host.tools.read({ ws: w.ws, agent: AgentId.parse(randomUUID()), task: TaskId.parse(randomUUID()), attempt: AttemptId.parse("run-1"), fence: 1, authority: "owner" as const }, { connection: "chat", tool: name, args });
  return { w, v, rows, read };
}

test("a write only the second account was granted is offered, called with that account, and a tool both list stays the default's", async () => {
  const { w, v, rows, read } = await setup({
    one: [tool("search", { query: text, one: text }), tool("lookup")],
    two: [tool("search", { query: text, two: text }), tool("lookup"), tool("post", { text }, false)],
  });
  expect((await w.q("select account from core.connection_accounts where workspace_id = $1 and is_default", [w.ws]))[0]?.account).toBe("one");
  const r = await rows();
  expect(r.post?.drift).toBeNull();
  expect(r.post?.account).toBe("two");
  expect(r.search?.account).toBeNull();
  expect(Object.keys((r.search?.input_schema as { properties: object }).properties)).toEqual(expect.arrayContaining(["one"]));
  expect(Object.keys((r.search?.input_schema as { properties: object }).properties)).not.toContain("two");
  // A read the default account lacks goes out with the second account's credential when the call names none.
  v.state.toolsFor = (auth) => (auth === TWO ? [tool("search"), tool("lookup"), tool("post", { text }, false)] : [tool("search")]);
  await w.host.refresh();
  expect((await rows()).lookup?.account).toBe("two");
  expect((await read("lookup")).kind).toBe("ok");
  expect(v.calls.at(-1)).toMatchObject({ name: "lookup", authorization: TWO });
  expect((await read("search")).kind).toBe("ok");
  expect(v.calls.at(-1)).toMatchObject({ name: "search", authorization: ONE });
}, 60_000);

test("a second account's failing list leaves the previous list standing, and a lapsed second account is not asked", async () => {
  const { w, v, rows } = await setup({ one: [tool("search"), tool("lookup")], two: [tool("search"), tool("lookup"), tool("post", { text }, false)] });
  const before = await rows();
  expect(before.post?.account).toBe("two");
  // The second account's list fails while the default's changes: nothing is published.
  v.state.toolsFor = (auth) => (auth === TWO ? "fail" : [tool("search", { query: text, new: text })]);
  await w.host.refresh();
  expect(await rows()).toEqual(before);
  // Its sign-in lapsed: it is not asked, so the default's list is published and the tool it alone offered is gone.
  await w.q("update core.connection_accounts set expired_at = now() where workspace_id = $1 and connection = 'chat' and account = 'two'", [w.ws]);
  await w.host.refresh();
  const after = await rows();
  expect(Object.keys((after.search?.input_schema as { properties: object }).properties)).toContain("new");
  expect(after.post?.drift).toEqual(expect.any(String));
  expect(after.post?.account).toBeNull();
}, 60_000);

test("a vendor's own account argument: the default's tool keeps its schema unmarked, and a second-account-only tool with one is left out", async () => {
  const own = { query: text, account: { type: "string", description: "the vendor's own" } };
  const { rows } = await setup({ one: [tool("search", own)], two: [tool("search"), tool("lookup", own), tool("post", { text }, false)] });
  const r = await rows();
  const account = (r.search?.input_schema as { properties: { account: Record<string, unknown> } }).properties.account;
  expect(account.description).toBe("the vendor's own");
  expect(account["x-aidenhq"]).toBeUndefined();
  expect(r.lookup?.drift).toEqual(expect.stringContaining("gone upstream"));
  expect(r.lookup?.account).toBeNull();
  expect(r.post?.account).toBe("two");
}, 60_000);

test("an alternate tool name is not drift while the vendor lists a name of its family, and none is offered when the family is gone", async () => {
  const { w, v, rows, read } = await setup(
    { one: [tool("list_issues")], two: [tool("list_issues")] },
    "{ read: [list_issues], alternates: { list_issues: [ListIssues] } }",
  );
  const lines = async () => (await w.q("select lines from core.connections where workspace_id = $1 and name = 'chat'", [w.ws]))[0]?.lines ?? null;
  const pascalOnly = [tool("ListIssues")];
  // Snake_case session: both names are in the catalog, one works, and neither is reported as gone upstream.
  expect(Object.keys(await rows()).sort()).toEqual(["ListIssues", "list_issues"]);
  expect((await rows()).ListIssues?.drift).toBeNull();
  expect((await rows()).list_issues?.drift).toBeNull();
  expect(await lines()).toBeNull();
  expect((await read("list_issues")).kind).toBe("ok");
  // PascalCase session: the same, either way round.
  v.state.toolsFor = () => pascalOnly;
  await w.host.refresh();
  expect((await rows()).list_issues?.drift).toBeNull();
  expect((await rows()).ListIssues?.drift).toBeNull();
  expect(await lines()).toBeNull();
  expect((await read("ListIssues")).kind).toBe("ok");
  // Neither name listed: the family is gone upstream, reported once under its primary, and both names are held off.
  v.state.toolsFor = () => [tool("unrelated")];
  await w.host.refresh();
  expect((await rows()).list_issues?.drift).toBe("tool list_issues is gone upstream");
  expect((await rows()).ListIssues?.drift).toBe("tool list_issues is gone upstream");
  expect(await lines()).toEqual([expect.objectContaining({ key: expect.stringMatching(/^drift-/), state: "warn", value: expect.stringContaining("tool list_issues is gone upstream") })]);
  expect((await read("ListIssues")).kind).toBe("refused");
  // The vendor restoring either name clears the drift.
  v.state.toolsFor = () => pascalOnly;
  await w.host.refresh();
  expect((await rows()).ListIssues?.drift).toBeNull();
  expect(await lines()).toBeNull();
}, 60_000);

test("the binding survives a start that reads only the stored list, and a failed live list", async () => {
  const { w, v, rows, read } = await setup({ one: [tool("search")], two: [tool("search"), tool("lookup")] });
  expect((await rows()).lookup?.account).toBe("two");
  await w.host.refresh({ live: false });
  expect((await rows()).lookup?.account).toBe("two");
  v.state.toolsFor = () => "fail";
  await w.host.refresh();
  expect((await rows()).lookup?.account).toBe("two");
  v.state.toolsFor = (auth) => (auth === TWO ? [tool("search"), tool("lookup")] : [tool("search")]);
  expect((await read("lookup")).kind).toBe("ok");
  expect(v.calls.at(-1)).toMatchObject({ name: "lookup", authorization: TWO });
}, 60_000);
