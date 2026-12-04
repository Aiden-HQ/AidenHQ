// callTool refuses a call that breaks the tool's declared inputSchema before the tool runs: a missing `body` on task_comment
// used to post the literal text "undefined", and a typo was silently dropped. The check is generic, over every tasks tool.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bridge, parse } from "./helpers.ts";

const issues = { "WOR-1": { id: "c-1", identifier: "WOR-1", title: "t", status: "todo", description: "d" } };

function fakePaperclip() {
  const posts: { path: string; body: unknown }[] = [];
  const handler = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const url = req.url ?? "";
      const send = (x: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(x));
      const ref = url.startsWith("/api/issues/") ? decodeURIComponent(url.slice("/api/issues/".length).split("/")[0]) : "";
      if (req.method === "POST" && /\/comments$/.test(url)) {
        posts.push({ path: url, body: JSON.parse(raw || "{}") });
        return send({ id: "comment-1", body: JSON.parse(raw || "{}").body });
      }
      if (url === "/api/agents/me") return send({ id: "me", name: "Rhea", companyId: "co" });
      if (url.endsWith("/agents")) return send([]);
      if (req.method === "GET" && issues[ref]) return send(issues[ref]);
      send([]);
    });
  };
  return { handler, posts };
}

const setup = () => {
  const fake = fakePaperclip();
  const { call } = bridge({ handler: fake.handler, agents: { me: { key: "alpha" } }, task: "task-a", run: "run-a" });
  return { call, posts: fake.posts };
};

test("task_comment without `body` is refused and posts nothing", async () => {
  for (const args of [{ issue: "WOR-1" }, { issue: "WOR-1", body: undefined }, { issue: "WOR-1", body: null }]) {
    const { call, posts } = setup();
    const refused = parse(await call("task_comment", args));
    assert.match(refused.error ?? "", /expected string, received (undefined|null) at body/, JSON.stringify(refused));
    assert.deepEqual(posts, [], "no comment POST for a call that breaks the schema");
  }
});

test("task_comment with a non-string `body` is refused and posts nothing", async () => {
  const { call, posts } = setup();
  const refused = parse(await call("task_comment", { issue: "WOR-1", body: 42 }));
  assert.match(refused.error ?? "", /expected string, received number at body/);
  assert.deepEqual(posts, []);
});

test("a valid task_comment still posts its body", async () => {
  const { call, posts } = setup();
  const ok = parse(await call("task_comment", { issue: "WOR-1", body: "Also the header." }));
  assert.ok(ok.out, JSON.stringify(ok));
  assert.equal(ok.out.comment_id, "comment-1");
  assert.deepEqual(posts.map((p) => [p.path, (p.body as { body: string }).body]), [["/api/issues/WOR-1/comments", "Also the header."]]);
});

test("the check is generic over every tasks tool: a missing required argument and an unknown key are refused", async () => {
  const { call, posts } = setup();
  // task_get requires `issue`.
  assert.match(parse(await call("task_get", {})).error ?? "", /expected string, received undefined at issue/);
  // A typo on task_comment's declared key is refused, not silently dropped.
  assert.match(parse(await call("task_comment", { issue: "WOR-1", body: "x", reopne: true })).error ?? "", /unexpected key `reopne` at reopne/);
  assert.match(parse(await call("task_list", { status: "todo" })).error ?? "", /unexpected key `status` at status/);
  // A key Object.prototype has is still an unknown key.
  assert.match(parse(await call("task_comment", { issue: "WOR-1", body: "x", toString: "y" })).error ?? "", /unexpected key `toString`/);
  // A wrong type on a non-required field, and a value outside an enum.
  assert.match(parse(await call("task_comment", { issue: "WOR-1", body: "x", reopen: "false" })).error ?? "", /expected boolean, received string at reopen/);
  assert.match(parse(await call("task_list", { attention: "everyone" })).error ?? "", /expected one of any, owner, agent, reviewer, received "everyone" at attention/);
  // Array items are checked too: an array of the wrong items is refused by index.
  assert.match(parse(await call("task_block", { blocked_by: ["WOR-1", 7] })).error ?? "", /expected string, received number at blocked_by\[1\]/);
  // Nested object arguments are checked too: task_create's recurring.owner_words is a string.
  assert.match(parse(await call("task_create", { title: "t", description: "d", recurring: { owner_words: 7 } })).error ?? "", /expected string, received number at recurring\.owner_words/);
  assert.deepEqual(posts, [], "nothing was posted");
});

test("an `anyOf` field accepts any one matching branch, and task_create still takes a recurring request without `marker`", async () => {
  const { call, posts } = setup();
  // self_change's event.resource is `anyOf` string / array of strings: both forms conform.
  for (const resource of ["C1", ["C1", "C2"]]) {
    const err = parse(await call("self_change", { changes: [{ kind: "routine_def", key: "k", routine: { title: "t", event: { connection: "slack", resource } } }], why: "w" })).error ?? "";
    assert.doesNotMatch(err, /expected .* at resource/, `resource ${JSON.stringify(resource)} is a valid branch`);
  }
  // A list with a wrong item is named by the item, not as a wrong type for the whole union.
  const bad = parse(await call("self_change", { changes: [{ kind: "routine_def", key: "k", routine: { title: "t", event: { connection: "slack", resource: ["C1", 2] } } }], why: "w" })).error ?? "";
  assert.match(bad, /expected string, received number at changes\[0\]\.routine\.event\.resource\[1\]/);
  // task_create requires `marker`, or `recurring` in its place (its run checks that, before anything is written).
  assert.match(parse(await call("task_create", { title: "t", description: "d" })).error ?? "", /marker is required/);
  const recurring = parse(await call("task_create", { title: "t", description: "d", recurring: { owner_words: "11111111-2222-4333-8444-555555555555" } }));
  assert.doesNotMatch(recurring.error ?? "", /marker/, JSON.stringify(recurring));
  assert.deepEqual(posts, []);
});
