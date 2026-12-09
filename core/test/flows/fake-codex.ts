// A stand-in `codex app-server` (JSON-RPC over stdio) for the runner's steering tests: it answers the calls the runner makes and
// notifies as Codex does. FAKE_CODEX_MODE: `steer` (a steer is read at once; the turn completes once FAKE_CODEX_STEERS were),
// `refuse` (every steer is refused), `unread` (a steer is accepted, never read, and the turn completes), `missing` (the pinned
// registry answers a tool the thread's catalog lacks with a failed function-call output), `missing-provider` (the provider refuses
// it in an error notification), `reads-marker` (command output that merely mentions the refusal words, and the turn completes).
// `missing` and `missing-provider` never complete the turn. The turn ends by itself after FAKE_CODEX_HOLD_MS. Every steer's
// params are appended to FAKE_CODEX_LOG.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.env.FAKE_CODEX_MODE ?? "steer";
const want = Number(process.env.FAKE_CODEX_STEERS ?? 1);
const hold = Number(process.env.FAKE_CODEX_HOLD_MS ?? 1500);
const log = process.env.FAKE_CODEX_LOG ?? "";
const send = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);
let taken = 0;
let over = false;
// The app-server emits raw Response items only for a thread whose start opted in; `thread/resume` has no such option.
let raw = false;
const finish = () => {
  if (over) return;
  over = true;
  // The message streams before it completes, as Codex's `item/agentMessage/delta` notifications.
  send({ method: "item/agentMessage/delta", params: { itemId: "msg-1", delta: "all " } });
  send({ method: "item/agentMessage/delta", params: { itemId: "msg-1", delta: "done" } });
  send({ method: "item/completed", params: { item: { type: "agentMessage", text: "all done" } } });
  send({ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
};

for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.id === undefined) continue;
  switch (m.method) {
    case "turn/start":
      send({ id: m.id, result: { turn: { id: "turn-1" } } });
      send({ method: "turn/started", params: { turn: { id: "turn-1" } } });
      if (mode === "missing") {
        // A tool the thread's catalog lacks, as the pinned registry answers it: a function-call output to the model, not an error,
        // and only on the raw item stream. Codex 0.166.0 serializes the output's body directly, as a string.
        if (raw) for (let i = 0; i < 2; i++) send({ method: "rawResponseItem/completed", params: { item: { type: "function_call_output", output: "unsupported call: core__task_get" } } });
        break;
      }
      if (mode === "missing-provider") {
        // A resumed thread's provider says the tool is not in the conversation: an error notification.
        for (let i = 0; i < 2; i++) send({ method: "error", params: { error: { message: 'Tool "core__task_get" does not exist in this conversation' } } });
        break;
      }
      if (mode === "reads-marker") {
        // A grep or a cat of the harness itself: the words are in the output, but this is not the registry's refusal.
        if (raw) send({ method: "rawResponseItem/completed", params: { item: { type: "function_call_output", output: "core/image/runner/harness-codex.ts:33: unsupported call: <name>\ncore/image/runner/harness-codex.ts:34: does not exist in this conversation" } } });
        setTimeout(finish, hold);
        break;
      }
      send({ method: "item/started", params: { item: { type: "commandExecution", command: "bun test src/a.test.ts" } } });
      send({ method: "item/started", params: { item: { type: "mcpToolCall", server: "aidenhq", tool: "gh_read", arguments: { q: "pr 7" } } } });
      send({ method: "item/completed", params: { item: { type: "fileChange", changes: [{ path: "src/a.ts" }] } } });
      setTimeout(finish, hold);
      break;
    case "turn/steer":
      if (log) appendFileSync(log, `${JSON.stringify(m.params)}\n`);
      if (mode === "refuse" || m.params.expectedTurnId !== "turn-1") {
        send({ id: m.id, error: { message: "no active turn to steer" } });
        break;
      }
      send({ id: m.id, result: { turnId: "turn-1" } });
      if (mode === "unread") {
        finish();
        break;
      }
      send({ method: "item/started", params: { item: { type: "userMessage", content: m.params.input } } });
      taken += m.params.input.length;
      if (taken >= want) setTimeout(finish, 100);
      break;
    case "thread/start":
      raw = m.params?.experimentalRawEvents === true;
      send({ id: m.id, result: { thread: { id: "thr-1" } } });
      break;
    case "thread/resume":
      raw = m.params?.experimentalRawEvents === true;
      send({ id: m.id, result: { thread: { id: "thr-1" } } });
      break;
    default:
      send({ id: m.id, result: {} });
  }
}
