// An app thread: a viewer's asks on the app's task, answered by the owning agent's lane. The viewer's line reaches the model
// fenced as theirs (never the owner's), another viewer's line and the owner's note on the same task never enter, an action
// arrives as the kernel wrote it (name, what it does, inputs), and the reply answers that viewer's ask with no Telegram.
import http from "node:http";
import { afterEach, describe, expect, it } from "bun:test";
import { kernelChat } from "../src/lane/chat.js";
import type { LaneAgent } from "../src/lane/config.js";
import { makeLane } from "../src/lane/lane.js";
import { appThreads } from "../src/lane/serve.js";
import { openLaneStore } from "../src/lane/store.js";

const servers: http.Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));
const serve = (h: http.RequestListener) => new Promise<string>((r) => { const s = http.createServer(h).listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}`)); servers.push(s); });
const say = (res: http.ServerResponse, text: string) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const e of [{ type: "response.output_text.delta", delta: text }, { type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 1, output_tokens: 1 } } }]) res.write(`data: ${JSON.stringify(e)}\n\n`);
  res.end();
};
const AGENT = "ag-tracker";
const ANN = "a0a0a0a0a0", BOB = "b0b0b0b0b0";
const base: LaneAgent = { key: "tracker", id: AGENT, name: "Tracker", chatTask: "chat-task", model: "m", reasoning: "off", deadlineS: 8, prompt: "You run the tracker.", tools: [], telegramToken: "tok" };

describe("app threads", () => {
  it("answers one viewer's ask, fenced as theirs, from that viewer's lines only, and answers it without Telegram", async () => {
    const at = (n: number) => new Date(Date.now() - 60_000 + n * 1000).toISOString();
    const comments = [
      { id: "c1", body: `bob@example.com (member) in tracker, asking\nWhat did ann ask?\n\n<!-- aidenhq:job=lane-v${BOB}-000000000002 kind=viewer -->`, authorAgentId: AGENT, createdAt: at(1) },
      { id: "c2", body: "Owner's note: ship the weekly digest on Fridays.", authorUserId: "u-owner", createdAt: at(2) },
      { id: "c3", body: `ann@example.com (member) in tracker, pressed the action nudge_reviewer\nPing the requested reviewer about this PR\nInputs: {"pr":"7"}\n\n<!-- aidenhq:job=lane-v${ANN}-000000000003 kind=viewer -->`, authorAgentId: AGENT, createdAt: at(3) },
    ];
    const exchanges: Record<string, unknown>[] = [];
    const kernel = async (method: string, _path: string, body?: unknown) => {
      if (method === "GET") return [...comments].reverse();
      exchanges.push(body as Record<string, unknown>);
      return {};
    };
    const prompts: unknown[] = [];
    const gw = await serve((req, res) => {
      let b = "";
      req.on("data", (d) => (b += d)).on("end", () => {
        prompts.push(JSON.parse(b));
        say(res, "Nudged the reviewer on PR 7.");
      });
    });
    const threads = appThreads({ agents: () => ({ tracker: base }), list: async () => [{ agent: AGENT, app: "tracker", task: "app-task", viewer: ANN, open: ["req_000000000003"] }] });
    const [key] = await threads.refresh();
    const telegram: string[] = [];
    const lane = makeLane({ memory: async () => "", store: openLaneStore(":memory:"), chat: kernelChat(kernel), agents: threads.all, gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: { info() {}, warn() {} },
      tools: { defs: async () => [], call: async () => "" }, telegram: async (_a, t) => void telegram.push(t) });
    await lane.poke(key!);

    const input = JSON.stringify(prompts[0]);
    expect(input).toContain("ann@example.com (member) in tracker, pressed the action nudge_reviewer in the app; not Sam");
    expect(input).toContain('Ping the requested reviewer about this PR\\nInputs: {\\"pr\\":\\"7\\"}');
    expect(input).toContain("answering one person in your app tracker");
    expect(input).not.toContain("What did ann ask?");
    expect(input).not.toContain("Owner's note");
    expect(exchanges).toEqual([{ agent: AGENT, turn: `a${ANN}-t1`, reply: "Nudged the reviewer on PR 7.", answers: "c3", app: "tracker", requests: ["req_000000000003"] }]);
    expect(telegram).toEqual([]);
  });

  it("a viewer's turn that spends its steps files a task, keeps the request open, and the job's chat_send answers that request", async () => {
    const REQ = "req_000000000003";
    const comments = [{ id: "c3", body: `ann@example.com (member) in tracker, asking\nWho needs help this week?\n\n<!-- aidenhq:job=lane-v${ANN}-000000000003 kind=viewer -->`, authorAgentId: AGENT, createdAt: new Date(Date.now() - 5000).toISOString() }];
    const exchanges: Record<string, unknown>[] = [];
    const kernel = async (method: string, _path: string, body?: unknown) => {
      if (method === "GET") return [...comments].reverse();
      exchanges.push(body as Record<string, unknown>);
      return {};
    };
    let modelCalls = 0;
    const gw = await serve((req, res) => {
      let b = "";
      req.on("data", (d) => (b += d)).on("end", () => {
        modelCalls++;
        if (JSON.parse(b).tools) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          for (const e of [{ type: "response.completed", response: { model: "m", output: [{ type: "function_call", call_id: "c1", name: "app_query", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } } }]) res.write(`data: ${JSON.stringify(e)}\n\n`);
          res.end();
        } else say(res, "Partial.");
      });
    });
    const tooled: LaneAgent = { ...base, tools: [{ connection: "apps", name: "app_query" }, { connection: "paperclip_tasks", name: "task_create" }] };
    const threads = appThreads({ agents: () => ({ tracker: tooled }), list: async () => [{ agent: AGENT, app: "tracker", task: "app-task", viewer: ANN, open: [REQ] }] });
    const [key] = await threads.refresh();
    const filed: Record<string, any>[] = [];
    const lane = makeLane({ memory: async () => "", store: openLaneStore(":memory:"), chat: kernelChat(kernel), agents: threads.all, gatewayUrl: gw, laneSecret: "s", timezone: "UTC", ownerName: "Sam", log: { info() {}, warn() {} },
      tools: { defs: async () => [{ type: "function", function: { name: "app_query", parameters: { type: "object" } } }], call: async (_a, name, args) => { if (name === "task_create") { filed.push(args); return '{"identifier":"WOR-9"}'; } return "rows"; } }, telegram: async () => {} });
    await lane.poke(key!);
    expect(filed.length).toBe(1);
    expect(filed[0]!.assignee).toBe("tracker");
    expect(filed[0]!.marker).toBe(`lane-spent:${REQ}`);
    expect(filed[0]!.deliverable).toEqual({ kind: "none" });
    expect(filed[0]!.description).toContain("app_query");
    expect(filed[0]!.description).toContain(REQ);
    expect(exchanges).toEqual([{ agent: AGENT, turn: `a${ANN}-t1`, reply: "I've started on it; I'll post the answer here.", app: "tracker" }]); // no `answers`, no `requests`: the ask stays open
    const calls = modelCalls;
    await lane.poke(key!);
    expect(modelCalls).toBe(calls); // the open request is not run again

    expect(await lane.followUpRequest("someone-else", REQ, "x")).toEqual({ ok: false, reason: `${REQ} is not an open ask in one of your apps` });
    expect(await lane.followUpRequest(AGENT, REQ, "Ann: two PRs are stuck.")).toEqual({ ok: true });
    expect(exchanges.at(-1)).toMatchObject({ agent: AGENT, reply: "Ann: two PRs are stuck.", app: "tracker", requests: [REQ] });
    expect(String(exchanges.at(-1)!.turn)).toStartWith(`a${ANN}-f`);
  });
});
