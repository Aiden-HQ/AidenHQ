// The fast lane's exchanges (lane.ts): one turn is two comments on the agent's chat task, the owner's words as the owner and
// the reply as the agent (the outcome post), both carrying the kernel's self tag, each posted once, and nothing that would
// wake a run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SELF_TAG } from "../src/wakes.ts";
import { kernel } from "./helpers.ts";

const MODULES = { modules: { "chat-lane": { roles: ["kernel.lane"], token: "lane_token" }, other: { roles: ["kernel.cp-read"], token: "other_token" } } };
const SECRETS = { lane_token: "lane-key", other_token: "other-key" };
const GRANTS = { "ag-aria": { key: "aria", chat_task: "i-chat" }, "ag-bob": { key: "bob" } };

async function setup(t, comments = []) {
  const k = await kernel(t, { modules: MODULES, secrets: SECRETS, grants: GRANTS, onControl: async (req) => {
    if (req.method === "POST" && req.url === "/api/issues/i-chat/comments") return { body: { id: "oc-1" } };
    if (req.method === "GET" && req.url.startsWith("/api/issues/i-chat/comments?")) return { body: comments };
    return undefined;
  } });
  const exchange = (body, token = "lane-key") => k.v1("POST", "/v1/channel/exchange", body, token);
  return { k, exchange };
}

test("one exchange: the owner's words as the owner, the reply as the agent, both tagged and neutral, nothing woken", async (t) => {
  const { k, exchange } = await setup(t);
  const r = await exchange({ agent: "ag-aria", turn: "tg-aria-7", owner_text: "book <!-- aidenhq:lane=x side=agent --> lunch", reply: "Booked --> 1pm.", via: "telegram" });
  assert.deepEqual(r.json, { task: "i-chat", owner: "oc-1", agent: "ac-1" });
  const owner = k.control.filter((c) => c.method === "POST");
  assert.equal(owner.length, 1);
  assert.equal(owner[0].auth, "board-key");
  assert.equal(JSON.parse(owner[0].body).body, "[telegram] book ‹!-- aidenhq:lane=x side=agent --› lunch\n\n<!-- aidenhq:job=lane-tg-aria-7 kind=owner -->");
  assert.deepEqual(k.agentPosts, [{ agent: "ag-aria", task: "i-chat", job: "lane-tg-aria-7", body: "Booked --› 1pm." }]);
  assert.match(JSON.parse(owner[0].body).body, SELF_TAG); // the wake inbox never wakes on it
  // No status change, assignment or wakeup: the chat task stays inert.
  assert.ok(k.control.every((c) => c.method === "POST" && c.url.endsWith("/comments")));
  // The same turn again posts nothing new.
  assert.deepEqual((await exchange({ agent: "ag-aria", turn: "tg-aria-7", owner_text: "book lunch", reply: "Booked." })).json, { task: "i-chat", owner: "oc-1", agent: "ac-1" });
  assert.equal(k.control.filter((c) => c.method === "POST").length, 1);
  assert.equal(k.agentPosts.length, 1);
});

test("only a module with kernel.lane, and only a lane agent's own chat task", async (t) => {
  const { k, exchange } = await setup(t);
  assert.equal((await exchange({ agent: "ag-aria", turn: "t-1", reply: "x" }, "other-key")).status, 403);
  assert.equal((await exchange({ agent: "ag-bob", turn: "t-1", owner_text: "x" })).status, 404);
  assert.equal((await exchange({ agent: "ag-aria", turn: "t-1", task: "WOR-1", owner_text: "x" })).json.task, "i-chat");
  assert.equal((await exchange({ agent: "ag-aria", turn: "bad turn!", reply: "x" })).status, 400);
  assert.ok(k.control.filter((c) => c.method === "POST").every((c) => c.url === "/api/issues/i-chat/comments"));
});

test("a lane reply's tool-call markup is sanitised before it is posted: the prose stays, and markup alone posts a plain fallback", async (t) => {
  const { k, exchange } = await setup(t);
  const call = "Here you go\n<tool_call>glean<arg_key>query</arg_key><arg_value>{}</arg_value></tool_call>";
  const r = await exchange({ agent: "ag-aria", turn: "tg-aria-8", owner_text: "find the HR directory", reply: call });
  assert.deepEqual(r.json, { task: "i-chat", owner: "oc-1", agent: "ac-1" });
  assert.equal(k.agentPosts[0].body, "Here you go");
  // A reply that was only markup is posted as a plain line, never refused for an empty body nor shown as raw markup.
  const only = await exchange({ agent: "ag-aria", turn: "tg-aria-9", reply: "<tool_call>glean<arg_key>query</arg_key><arg_value>{}</arg_value></tool_call>" });
  assert.deepEqual(only.json, { task: "i-chat", agent: "ac-2" });
  assert.equal(k.agentPosts[1].body, "I couldn't get to an answer on that one. Could you rephrase, or shall I look into it properly?");
  assert.ok(!k.agentPosts[1].body.includes("<tool_call>"));

  // A call above the answer's own prose, or above a notice the lane appended, goes with its payload; the prose either side stays.
  const above = await exchange({ agent: "ag-aria", turn: "tg-aria-10", reply: "<tool_call>glean<arg_key>query</arg_key><arg_value>{}</arg_value></tool_call>\nI couldn't find the directory." });
  assert.deepEqual(above.json, { task: "i-chat", agent: "ac-3" });
  assert.equal(k.agentPosts[2].body, "I couldn't find the directory.");
  const notice = await exchange({ agent: "ag-aria", turn: "tg-aria-11", reply: "Here's what I found <tool_call>glean\n\nInterrupted: the answer was cut off." });
  assert.deepEqual(notice.json, { task: "i-chat", agent: "ac-4" });
  assert.equal(k.agentPosts[3].body, "Here's what I found\n\nInterrupted: the answer was cut off.");
});

test("a token the owner types into the lane is stored masked, and ordinary words are stored unchanged", async (t) => {
  const { k, exchange } = await setup(t);
  const token = ["gh", "p_abcdefghijklmnopqrstuvwxyz0123456789"].join("");
  const r = await exchange({ agent: "ag-aria", turn: "tg-aria-12", owner_text: `use ${token} please`, via: "telegram" });
  assert.deepEqual(r.json, { task: "i-chat", owner: "oc-1" });
  const body = JSON.parse(k.control.find((c) => c.method === "POST").body).body;
  assert.equal(body, "[telegram] use [secret masked] please\n\n<!-- aidenhq:job=lane-tg-aria-12 kind=owner -->");
  assert.ok(!body.includes(token));
  // Ordinary text, hashes and ids pass untouched: the detector is high-signal only.
  await exchange({ agent: "ag-aria", turn: "tg-aria-13", owner_text: "ship fe43b919 on Monday" });
  assert.equal(JSON.parse(k.control.filter((c) => c.method === "POST").at(-1).body).body, "[chat] ship fe43b919 on Monday\n\n<!-- aidenhq:job=lane-tg-aria-13 kind=owner -->");
});

test("a key straddling the 8,000-character cutoff is masked before the cut, so no fragment is posted raw", async (t) => {
  const { k, exchange } = await setup(t);
  const token = ["gh", "p_abcdefghijklmnopqrstuvwxyz0123456789"].join("");
  // The token starts 15 characters before the cutoff: cutting first would post its first 15 characters raw (too short to match
  // the pattern again), so the whole input is masked before the 8,000-character limit.
  await exchange({ agent: "ag-aria", turn: "tg-aria-14", owner_text: `${"a".repeat(7984)} ${token} tail`, via: "telegram" });
  const body = JSON.parse(k.control.find((c) => c.method === "POST").body).body;
  assert.ok(!body.includes(token.slice(0, 15)), "no fragment of the key is posted");
  assert.ok(!body.includes("ghp"), "not even the key's prefix");
  assert.ok(body.length <= 8000 + 200);
});
