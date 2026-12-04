// The review fixes: chat_send settles the row of the task that answered (not just the oldest one); a task filed before a
// failure — a cut-off answer or a plan stop — is tracked, never re-filed by a Resume; a chat wake carries its own stable id,
// so taking it again after a restart posts under the same key.
import http from "node:http";
import { afterEach, describe, expect, it } from "bun:test";
import { lineOf, type Chat } from "../src/lane/chat.js";
import type { LaneAgent } from "../src/lane/config.js";
import { makeLane } from "../src/lane/lane.js";
import { openLaneStore } from "../src/lane/store.js";

const servers: http.Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));
const serve = (h: http.RequestListener) => new Promise<string>((r) => { const s = http.createServer(h).listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}`)); servers.push(s); });
const quiet = { info() {}, warn() {} };
const agent: LaneAgent = { key: "aria", id: "ag-aria", name: "Aria", chatTask: "i-chat", model: "m", reasoning: "low", deadlineS: 8, prompt: "You are Aria.", tools: [{ connection: "paperclip_tasks", name: "task_create" }] };
const until = async (ok: () => boolean) => { for (let i = 0; i < 150 && !ok(); i++) await new Promise((r) => setTimeout(r, 20)); };

/** A chat task as the kernel keeps it: each lane post once per key, so a rerun under the same key adds nothing. */
function memChat(now: () => number = Date.now) {
  const comments: { id: string; body: string; authorAgentId?: string; authorUserId?: string; createdAt: string }[] = [];
  const keys = new Set<string>();
  const add = (c: { body: string; authorAgentId?: string; authorUserId?: string }) => comments.push({ id: `c${comments.length + 1}`, createdAt: new Date(now()).toISOString(), ...c });
  const chat: Chat = {
    history: async (a, since, limit) => comments.map((c) => lineOf(a, c)).filter((l) => l.at >= since).slice(-limit),
    said: async (_a, key, text, via) => { if (!keys.has(`${key}|owner`)) add({ body: `[${via}] ${text}\n\n<!-- aidenhq:job=lane-${key} kind=owner -->`, authorUserId: "u-owner" }); keys.add(`${key}|owner`); },
    reply: async (a, key, text) => { if (!keys.has(`${key}|agent`)) add({ body: `${text}\n\n<!-- aidenhq:job=lane-${key} kind=lane -->`, authorAgentId: a.id }); keys.add(`${key}|agent`); },
  };
  return { chat, owner: (t: string) => add({ body: t, authorUserId: "u-owner" }), texts: () => comments.map((c) => lineOf(agent, c).text) };
}

describe("chat_send settles the task that answered", () => {
  it("a second task's follow-up settles its own row, not the older one", async () => {
    const store = openLaneStore(":memory:");
    const older = store.owe("aria", "task", "older ask", Date.now() - 60_000, Date.now() - 60_000, undefined, "WOR-1");
    const newer = store.owe("aria", "task", "newer ask", Date.now() - 60_000, Date.now() - 60_000, undefined, "WOR-2");
    const lane = makeLane({ memory: async () => "", store, chat: memChat().chat, agents: () => ({ aria: agent }), gatewayUrl: "http://127.0.0.1:1", laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    await lane.followUp("aria", "On your ask: the newer one is done.", "WOR-2");
    // Only the newer row is settled: the older task still has its stall notice.
    const due = store.due("task", Date.now() + 1);
    expect(due.map((r) => r.id)).toEqual([older]);
    expect(newer).toBeGreaterThan(older);
  });
});

describe("a filed task is honored on every failure path", () => {
  it("a continuation whose task_create succeeded but whose answer was cut off is tracked, not retried", async () => {
    let n = 0;
    const gw = await serve((req, res) => {
      req.resume().on("end", () => {
        if (++n === 1) {
          const out = [{ type: "function_call", call_id: "c1", name: "task_create", arguments: '{"title":"research"}' }];
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: out, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
        } else {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({ type: "response.incomplete", response: { model: "m", incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
        }
      });
    });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const created: string[] = [];
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [{ type: "function", function: { name: "task_create", parameters: { type: "object" } } }], call: async (_a, name) => (created.push(name), '{"ok":true,"identifier":"WOR-7"}') }, telegram: async () => {} });
    const owed = store.owe("aria", "continue", "research the market", Date.now(), Date.now());
    await lane.poke("aria").catch(() => {});
    expect(created).toEqual(["task_create"]);
    expect(store.owesContinue("aria")).toBe(false); // settled: never run again
    const due = store.due("task", Date.now() + 3600_000 * 24);
    expect(due).toHaveLength(1); // the stalled task is tracked, by its own id
    expect(due[0]!.task).toBe("WOR-7");
    expect(owed).toBeGreaterThan(0);
    expect(m.texts().at(-1)).toMatch(/^On it/);
  });
});

describe("a chat wake's stable id", () => {
  it("a wake taken again after a restart runs under the same key: no second board answer", async () => {
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text: "It is Monday." }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    // The same wake, taken again (a restart before wakeDone): both runs post under the one key, so the board keeps one answer.
    await Promise.all([lane.wake("aria", "the offsite is on Monday", "41"), lane.wake("aria", "the offsite is on Monday", "41")]);
    expect(m.texts()).toEqual(["It is Monday."]); // once per key
  });
});

describe("a turn's own send never carries tool-call markup", () => {
  it("prose plus a tool_call block posts the prose only, and markup alone posts a plain line, in the chat and in Telegram", async () => {
    const bodies = [
      "Here you go\n<tool_call>glean<arg_key>query</arg_key><arg_value>{}</arg_value></tool_call>",
      "<tool_call>glean<arg_key>query</arg_key><arg_value>{}</arg_value></tool_call>",
    ];
    let n = 0;
    // The promise judge is its own request (`JUDGE` is the system message): answer FINAL without consuming a turn's body, so
    // each turn really gets the markup-only reply it is meant to test.
    const gw = await serve((req, res) => { let body = ""; req.on("data", (c) => (body += c)).on("end", () => {
      const judge = body.includes("You check one chat reply");
      const text = judge ? "FINAL" : bodies[n++]!;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
    }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const telegram: string[] = [];
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: { ...agent, telegramToken: "tok" } }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async (_a, text) => void telegram.push(text) });
    // Away from the board, the owner wrote on Telegram: the reply goes to the board and to the bot.
    m.chat.said(agent, "tg-1", "find the HR directory", "telegram");
    await lane.poke("aria");
    m.chat.said(agent, "tg-2", "and the office list", "telegram");
    await lane.poke("aria");
    const prose = bodies[0]!.split("\n")[0]!;
    expect(m.texts().filter((t) => t !== "find the HR directory" && t !== "and the office list")).toEqual([prose, "I couldn't get to an answer on that one. Could you rephrase, or shall I look into it properly?"]);
    expect(telegram).toEqual(["Here you go", "I couldn't get to an answer on that one. Could you rephrase, or shall I look into it properly?"]);
    expect(m.texts().join("\n") + telegram.join("\n")).not.toContain("<tool_call>");
  });
});

describe("a call above the answer's prose goes, the prose stays", () => {
  it("a call on the first line, then the answer, posts both with the call dropped", async () => {
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text: "<tool_call>glean<arg_key>query</arg_key></tool_call>\nI couldn't find the HR directory." }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const telegram: string[] = [];
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: { ...agent, telegramToken: "tok" } }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async (_a, text) => void telegram.push(text) });
    m.chat.said(agent, "tg-1", "find the HR directory", "telegram");
    await lane.poke("aria");
    expect(m.texts().at(-1)).toBe("I couldn't find the HR directory.");
    expect(telegram).toEqual(["I couldn't find the HR directory."]);
  });
});

describe("a cut-off answer's notice stays, and the markup before it goes", () => {
  it("a partial that ends in a tool_call block posts the prose and the Interrupted line, never the call", async () => {
    // The stream dies mid-call: the model had written its prose and started a tool_call block when the output limit hit.
    const gw = await serve((req, res) => { req.resume().on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const delta of ["Here's what I found", "\n<tool_call>glean<arg_key>query</arg_key>"])
        res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta })}\n\n`);
      res.end(`data: ${JSON.stringify({ type: "response.incomplete", response: { model: "m", incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
    }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const telegram: string[] = [];
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: { ...agent, telegramToken: "tok" } }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async (_a, text) => void telegram.push(text) });
    m.chat.said(agent, "tg-1", "find the HR directory", "telegram");
    await lane.poke("aria");
    const agentLine = m.texts().at(-1)!;
    expect(agentLine).toBe("Here's what I found\n\nInterrupted: the answer was cut off (max_output_tokens). Reply \"Resume\" and I'll run it again.");
    expect(telegram.at(-1)).toBe(agentLine);
    expect(agentLine).not.toContain("<tool_call>");
  });
});

describe("a cut-off call's half-written argument is not posted as prose", () => {
  it("the output limit lands inside <arg_value>: the interruption notice goes, the argument does not", async () => {
    const gw = await serve((req, res) => { req.resume().on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const delta of ["Here's what I found", "\n<tool_call>glean<arg_key>query</arg_key><arg_value>unfinished search query"])
        res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta })}\n\n`);
      res.end(`data: ${JSON.stringify({ type: "response.incomplete", response: { model: "m", incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
    }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const telegram: string[] = [];
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: { ...agent, telegramToken: "tok" } }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async (_a, text) => void telegram.push(text) });
    m.chat.said(agent, "tg-1", "find the HR directory", "telegram");
    await lane.poke("aria");
    const line = m.texts().at(-1)!;
    expect(line).toBe("Here's what I found\n\nInterrupted: the answer was cut off (max_output_tokens). Reply \"Resume\" and I'll run it again.");
    expect(line).not.toContain("unfinished search query");
    expect(telegram.at(-1)).toBe(line);
  });

  it("a fenced example with a self-closing parameter is the reply's own words and keeps its text", async () => {
    const text = "Write it like this:\n```xml\n<tool_call>search<parameter name=\"query\"/>\n```\nand then save.";
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    m.chat.said(agent, "tg-1", "how do I write the call?", "telegram");
    await lane.poke("aria");
    expect(m.texts().at(-1)).toBe(text);
  });

  it("a DSML argument cut off mid-payload never posts the payload", async () => {
    const text = "Searching now.\n<｜DSML｜function_calls>\n<｜DSML｜invoke name=\"search\">\n<｜DSML｜parameter name=\"query\" string=\"true\">unfinished search query";
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    m.chat.said(agent, "tg-1", "find the HR directory", "telegram");
    await lane.poke("aria");
    expect(m.texts().at(-1)).toBe("Searching now.");
  });

  it("a bare DSML invoke cut off inside its parameter never posts the payload", async () => {
    const text = "Searching now.\n<｜DSML｜invoke name=\"search\">\n<｜DSML｜parameter name=\"query\" string=\"true\">unfinished search query";
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    m.chat.said(agent, "tg-1", "find the HR directory", "telegram");
    await lane.poke("aria");
    expect(m.texts().at(-1)).toBe("Searching now.");
  });

  it("a tool tag the reply quotes in inline code is not a call, so a later named <parameter> keeps its words", async () => {
    const text = "Use `<tool_call>` to start. The <parameter> tag takes a name attribute.";
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    m.chat.said(agent, "tg-1", "how do I write the call?", "telegram");
    await lane.poke("aria");
    expect(m.texts().at(-1)).toBe("Use `<tool_call>` to start. The tag takes a name attribute.");
  });

  it("a call cut off inside its JSON payload after the tool name never posts the payload", async () => {
    const text = "Here you go\n<tool_call>glean{\"query\":\"unfinished search";
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    m.chat.said(agent, "tg-1", "find the HR directory", "telegram");
    await lane.poke("aria");
    expect(m.texts().at(-1)).toBe("Here you go");
  });

  it("a call cut off inside a <tool_calls> wrapper's nested call never posts the payload", async () => {
    const text = "Here you go\n<tool_calls>\n<tool_call>glean{\"query\":\"unfinished search query";
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    m.chat.said(agent, "tg-1", "find the HR directory", "telegram");
    await lane.poke("aria");
    expect(m.texts().at(-1)).toBe("Here you go");
  });

  it("a four-backtick fence keeps a three-backtick line and a call-looking example inside it", async () => {
    const text = "Write it like this:\n````md\n```xml\n<tool_call>search<arg_value>example\n```\n````\nand then save.";
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    m.chat.said(agent, "tg-1", "how do I write the call?", "telegram");
    await lane.poke("aria");
    expect(m.texts().at(-1)).toBe(text);
  });

  it("a complete JSON call with no closing tag keeps the answer written after it", async () => {
    const text = "Here you go\n<tool_call>search{\"query\":\"HR\"}\nI couldn't find the directory.";
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    m.chat.said(agent, "tg-1", "find the HR directory", "telegram");
    await lane.poke("aria");
    expect(m.texts().at(-1)).toBe("Here you go\nI couldn't find the directory.");
  });

  it("a tool tag quoted with double backticks is not a call, so a later named <parameter> keeps its words", async () => {
    const text = "Use ``<tool_call>`` to start. The <parameter> tag takes a name attribute.";
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    m.chat.said(agent, "tg-1", "how do I write the call?", "telegram");
    await lane.poke("aria");
    expect(m.texts().at(-1)).toBe("Use ``<tool_call>`` to start. The tag takes a name attribute.");
  });

  it("a <parameter> tag the reply names in prose keeps the words after it", async () => {
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text: "Wrap it in <parameter> tags." }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    m.chat.said(agent, "tg-1", "how do I write the call?", "telegram");
    await lane.poke("aria");
    expect(m.texts().at(-1)).toBe("Wrap it in tags.");
  });
});

describe("the lane's own notice survives an ask that quotes markup", () => {
  it("a failed continuation quotes a blockquoted call in the ask but keeps the retry instruction whole", async () => {
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text: "" }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    store.owe("aria", "continue", "> <tool_call>search<arg_value>query", Date.now(), Date.now());
    await lane.poke("aria");
    const line = m.texts().at(-1)!;
    expect(line).toContain("Retrying in a minute.");
    expect(line).toContain("Couldn't finish");
  });
});

describe("a notice quotes an ask in its final context, the same on the board and in Telegram", () => {
  it("a retry notice for a blockquoted call carries the same text to both channels, with no markup in either", async () => {
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text: "" }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const telegram: string[] = [];
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: { ...agent, telegramToken: "tok" } }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async (_a, text) => void telegram.push(text) });
    store.owe("aria", "continue", "> <tool_call>search<arg_value>query", Date.now(), Date.now());
    await lane.poke("aria");
    const line = m.texts().at(-1)!;
    expect(line).toContain("Couldn't finish");
    expect(line).toContain("Retrying in a minute.");
    expect(line).not.toContain("<tool_call>");
    expect(line).not.toContain("<arg_value>");
    expect(telegram.at(-1)).toBe(line);
  });

  it("a stall notice for a blockquoted call carries the same text to both channels", async () => {
    const store = openLaneStore(":memory:");
    const m = memChat();
    const telegram: string[] = [];
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: { ...agent, telegramToken: "tok" } }), gatewayUrl: "http://127.0.0.1:1", laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async (_a, text) => void telegram.push(text) });
    store.owe("aria", "task", "> <tool_call>search<arg_value>query", Date.now() - 3600_000, Date.now() - 3600_000, undefined, "WOR-9");
    await lane.tick();
    const line = m.texts().at(-1)!;
    expect(line).toContain("it may have stalled");
    expect(line).not.toContain("<tool_call>");
    expect(line).not.toContain("<arg_value>");
    expect(telegram.at(-1)).toBe(line);
  });
});

describe("the lane's own stall notice quotes the ask but survives markup in it", () => {
  it("a stalled task's notice keeps its text when the ask quotes a bare <tool_call>{", async () => {
    const store = openLaneStore(":memory:");
    const m = memChat();
    const telegram: string[] = [];
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: { ...agent, telegramToken: "tok" } }), gatewayUrl: "http://127.0.0.1:1", laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async (_a, text) => void telegram.push(text) });
    store.owe("aria", "task", "What does <tool_call>{ mean?", Date.now() - 3600_000, Date.now() - 3600_000, undefined, "WOR-9");
    await lane.tick();
    const line = m.texts().at(-1)!;
    expect(line).toContain("No result yet on");
    expect(line).toContain("it may have stalled");
    expect(line).not.toContain("<tool_call>");
    expect(telegram.at(-1)).toBe(line);
  });
});

describe("a background task's follow-up carries no tool markup on either path", () => {
  it("chat_send's Telegram copy is sanitised like its board copy", async () => {
    const store = openLaneStore(":memory:");
    const m = memChat();
    const telegram: string[] = [];
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: { ...agent, telegramToken: "tok" } }), gatewayUrl: "http://127.0.0.1:1", laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async (_a, text) => void telegram.push(text) });
    const sent = await lane.followUp("aria", "Here you go\n<tool_call>glean<arg_key>query</arg_key><arg_value>{}</arg_value></tool_call>", "WOR-9");
    expect(sent.ok).toBe(true);
    expect(m.texts().at(-1)).toBe("Here you go");
    expect(telegram.at(-1)).toBe("Here you go");
  });

  it("a follow-up that is only markup is refused, so the task is not settled on a stand-in", async () => {
    const store = openLaneStore(":memory:");
    const m = memChat();
    const telegram: string[] = [];
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: { ...agent, telegramToken: "tok" } }), gatewayUrl: "http://127.0.0.1:1", laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async (_a, text) => void telegram.push(text) });
    const owed = store.owe("aria", "task", "find the HR directory", Date.now() - 60_000, Date.now() - 60_000, undefined, "WOR-9");
    const sent = await lane.followUp("aria", "<tool_call>glean<arg_key>query</arg_key><arg_value>{}</arg_value></tool_call>", "WOR-9");
    expect(sent.ok).toBe(false);
    expect(m.texts()).toEqual([]);
    expect(telegram).toEqual([]);
    expect(store.due("task", Date.now() + 3600_000 * 24).some((r) => r.id === owed)).toBe(true); // still awaits a real answer
  });
});

describe("a wake whose reply is SKIP plus a stray call stays silent", () => {
  it("no board post for a SKIP the sanitiser would leave alone", async () => {
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text: "SKIP\n<tool_call>glean<arg_key>query</arg_key><arg_value>{}</arg_value></tool_call>" }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    await lane.wake("aria", "the offsite moved", "42");
    expect(m.texts()).toEqual([]);
  });
});

describe("a continuation whose whole answer was markup is still no answer", () => {
  it("an owed continuation posts the could-not-finish line and stays owed, never posts the markup", async () => {
    const gw = await serve((req, res) => { req.resume().on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text: "<tool_call>glean<arg_key>query</arg_key><arg_value>{}</arg_value></tool_call>" }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`); }); });
    const store = openLaneStore(":memory:");
    const m = memChat();
    const lane = makeLane({ memory: async () => "", store, chat: m.chat, agents: () => ({ aria: agent }), gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: quiet, tools: { defs: async () => [], call: async () => "" }, telegram: async () => {} });
    store.owe("aria", "continue", "find the HR directory", Date.now(), Date.now());
    await lane.poke("aria");
    const line = m.texts().at(-1)!;
    expect(line).toContain("Couldn't finish");
    expect(line).not.toContain("<tool_call>");
    expect(store.owesContinue("aria")).toBe(true); // the retry path, not a settled success
  });
});
