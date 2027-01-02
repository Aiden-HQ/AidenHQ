// A stand-in `codex app-server` (JSON-RPC over stdio) for the runner's steering tests: it answers the calls the runner makes and
// notifies as Codex does. FAKE_CODEX_MODE: `steer` (a steer is read at once; the turn completes once FAKE_CODEX_STEERS were),
// `refuse` (every steer is refused), `unread` (a steer is accepted, never read, and the turn completes), `missing` (the pinned
// registry answers a tool the thread's catalog lacks with a failed function-call output), `missing-provider` (the provider refuses
// it in an error notification), `interim` (a message, then a tool call, and the turn completes with no message after it), `reads-marker` (a tool's own output is the refusal text exactly, and the turn completes),
// `context-overflow` (the turn fails with Codex's context-window refusal), `context-overflow-info` (the structured
// `codexErrorInfo` alone names it), `context-overflow-rpc` (turn/start rejects with maximum-context wording),
// `context-overflow-exit` (the error notification ends the process), `context-overflow-retryable` (a retryable overflow
// notification ends the process), `max-output-tokens` (the turn ends failed with Codex's incomplete-response output-limit
// error), `pre-sampling-compact` (Codex writes a pre-sampling compaction failure to stderr and the process exits),
// `request-failure` (an unrelated request refusal), `interrupted` (the turn ends interrupted
// with error null, as Codex's instant interrupt does), `interrupted-error` (interrupted carrying an error message),
// `interrupted-retryable` (a retryable error notification, then interrupted with no error), `interrupted-terminal` (a
// terminal error notification, then interrupted with no error), `mcp-gated` (the aidenhq MCP server reports starting, then
// ready once FAKE_CODEX_MCP_GATE exists), `mcp-early-ready` (ready before the thread response), `mcp-null-ready` (thread-wide
// ready with no threadId), `mcp-null-than-exact` (thread-wide ready, then the exact thread's own gated ready), `mcp-failed`
// (startup fails), `mcp-error` (a terminal error notification during startup), `mcp-exit` (the process exits while starting),
// `mcp-hang` (starting forever), `subagent` (a child thread's turn fails with a refused model override while the parent
// turn completes), `subagent-error` (a child thread's terminal error while the parent turn ends interrupted with no error).
// Every other mode reports immediate ready. Events are appended as `{ name, at }` to
// FAKE_CODEX_EVENTS when set.
// `missing` and `missing-provider` never complete the turn. The turn ends by itself after FAKE_CODEX_HOLD_MS. Every steer's
// params are appended to FAKE_CODEX_LOG, and argv to FAKE_CODEX_ARGV.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.env.FAKE_CODEX_MODE ?? "steer";
const want = Number(process.env.FAKE_CODEX_STEERS ?? 1);
const hold = Number(process.env.FAKE_CODEX_HOLD_MS ?? 1500);
const log = process.env.FAKE_CODEX_LOG ?? "";
const eventsLog = process.env.FAKE_CODEX_EVENTS ?? "";
const argvLog = process.env.FAKE_CODEX_ARGV ?? "";
const mcpGate = process.env.FAKE_CODEX_MCP_GATE ?? "";
if (argvLog) writeFileSync(argvLog, JSON.stringify(process.argv.slice(2)));
const send = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);
const event = (name: string) => {
  if (eventsLog) appendFileSync(eventsLog, `${JSON.stringify({ name, at: Date.now() })}\n`);
};
let taken = 0;
let over = false;
// The app-server emits raw Response items only for a thread whose start opted in; `thread/resume` has no such option.
let raw = false;
let mcpReady = false;
const sendMcp = (threadId: string | null, status: string, extra: Record<string, unknown> = {}) =>
  send({ method: "mcpServer/startupStatus/updated", params: { threadId, name: "aidenhq", environmentId: null, status, durationMs: null, error: null, failureReason: null, ...extra } });
const whenGated = (then: () => void) => {
  const poll = () => (mcpGate && existsSync(mcpGate) ? then() : setTimeout(poll, 5));
  poll();
};
// The aidenhq MCP server's startup sequence for this thread, after (or for the early modes, before) the thread response.
const startMcp = () => {
  const thread = "thr-1";
  const exactReady = () => {
    mcpReady = true;
    event("mcp-ready");
    sendMcp(thread, "ready", { durationMs: 10 });
  };
  if (mode === "mcp-early-ready") {
    mcpReady = true;
    event("mcp-ready");
    sendMcp(thread, "ready", { durationMs: 0 });
    return;
  }
  if (mode === "mcp-null-ready") {
    mcpReady = true;
    event("mcp-null-ready");
    sendMcp(null, "ready", { durationMs: 0 });
    return;
  }
  if (mode === "mcp-null-than-exact") {
    event("mcp-null-ready");
    sendMcp(null, "ready", { durationMs: 0 });
    event("mcp-starting");
    sendMcp(thread, "starting");
    whenGated(exactReady);
    return;
  }
  event("mcp-starting");
  sendMcp(thread, "starting");
  if (mode === "mcp-gated") whenGated(exactReady);
  else if (mode === "mcp-failed") setTimeout(() => (event("mcp-failed"), sendMcp(thread, "failed", { error: "MCP client for `aidenhq` failed to start: connection refused" })), 20);
  else if (mode === "mcp-error") setTimeout(() => (event("mcp-error"), send({ method: "error", params: { error: { message: "MCP client for `aidenhq` failed to start: backend down" }, willRetry: false, threadId: thread, turnId: "" } })), 20);
  else if (mode === "mcp-exit") setTimeout(() => process.exit(7), 20);
  else if (mode === "mcp-hang") return;
  else {
    mcpReady = true;
    event("mcp-ready");
    sendMcp(thread, "ready", { durationMs: 0 });
  }
};
const startThread = (id: number, method: "thread/start" | "thread/resume", params?: unknown) => {
  raw = params !== undefined && typeof params === "object" && params !== null && "experimentalRawEvents" in params && params.experimentalRawEvents === true;
  const early = mode === "mcp-early-ready" || mode === "mcp-null-ready" || mode === "mcp-null-than-exact";
  if (early) startMcp();
  event(method);
  send({ id, result: { thread: { id: "thr-1" } } });
  if (!early) startMcp();
};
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
      event("turn/start");
      if (!mcpReady) {
        send({ id: m.id, error: { code: -32600, message: "turn/start before the aidenhq MCP server was ready" } });
        break;
      }
      if (mode === "context-overflow-rpc") {
        send({ id: m.id, error: { code: -32600, message: "This endpoint's maximum context length is 1048576 tokens." } });
        break;
      }
      send({ id: m.id, result: { turn: { id: "turn-1" } } });
      send({ method: "turn/started", params: { turn: { id: "turn-1" } } });
      if (mode === "subagent" || mode === "subagent-error") {
        // A spawned child thread's notifications arrive on the same connection; the parent turn is the one the run owns.
        const child = "thr-child";
        const error = { message: '{"error":{"code":400,"type":"model_not_allowed","message":"this session may not call ~openai/gpt-terra-latest"}}', codexErrorInfo: "badRequest" };
        send({ method: "turn/started", params: { threadId: child, turn: { id: "child-turn", status: "inProgress" } } });
        send({ method: "item/started", params: { threadId: child, turnId: "child-turn", item: { id: "child-cmd", type: "commandExecution", command: "child command", status: "inProgress" } } });
        send({ method: "item/completed", params: { threadId: child, turnId: "child-turn", item: { id: "child-cmd", type: "commandExecution", command: "child command", status: "completed" } } });
        send({ method: "item/completed", params: { threadId: child, turnId: "child-turn", item: { type: "agentMessage", text: "child said" } } });
        send({ method: "item/agentMessage/delta", params: { threadId: child, turnId: "child-turn", itemId: "child-msg", delta: "child delta" } });
        send({ method: "error", params: { threadId: child, turnId: "child-turn", error, willRetry: false } });
        if (mode === "subagent-error") {
          // The parent ends interrupted with no error: the child's terminal error must not turn it into a failure.
          setTimeout(() => {
            over = true;
            send({ method: "turn/completed", params: { threadId: "thr-1", turn: { id: "turn-1", status: "interrupted", error: null } } });
          }, hold);
          break;
        }
        send({ method: "turn/completed", params: { threadId: child, turn: { id: "child-turn", status: "failed", error } } });
        setTimeout(finish, hold);
        break;
      }
      if (mode === "missing") {
        // A tool the thread's catalog lacks, as the pinned registry answers it: a function-call output to the model, not an error,
        // and only on the raw item stream. Codex 0.166.0 serializes the output's body directly, as a string.
        if (raw) for (let i = 0; i < 2; i++) send({ method: "rawResponseItem/completed", params: { item: { type: "function_call_output", call_id: "", output: "unsupported call: core__task_get" } } });
        break;
      }
      if (mode === "missing-provider") {
        // A resumed thread's provider says the tool is not in the conversation: an error notification.
        for (let i = 0; i < 2; i++) send({ method: "error", params: { error: { message: 'Tool "core__task_get" does not exist in this conversation' } } });
        break;
      }
      if (mode === "interim") {
        send({ method: "item/completed", params: { item: { type: "agentMessage", text: "Let me check." } } });
        send({ method: "item/started", params: { item: { id: "m1", type: "mcpToolCall", server: "aidenhq", tool: "gh_read", status: "inProgress" } } });
        send({ method: "item/completed", params: { item: { id: "m1", type: "mcpToolCall", server: "aidenhq", tool: "gh_read", status: "completed" } } });
        send({ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
        break;
      }
      if (mode === "reads-marker") {
        // A tool's own output, even the refusal text exactly: its call id is the model's, so it is not the registry's answer.
        if (raw) send({ method: "rawResponseItem/completed", params: { item: { type: "function_call_output", call_id: "call-1", output: "unsupported call: core__task_get" } } });
        setTimeout(finish, hold);
        break;
      }
      if (mode === "context-overflow" || mode === "context-overflow-info" || mode === "context-overflow-exit" || mode === "context-overflow-retryable") {
        const message = mode === "context-overflow-info" ? "the model refused this turn" : "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.";
        const error = { message, codexErrorInfo: "contextWindowExceeded" };
        const willRetry = mode === "context-overflow-retryable";
        send({ method: "error", params: { error, threadId: "thr-1", turnId: "turn-1", willRetry } });
        if (mode === "context-overflow-exit" || willRetry) {
          setTimeout(() => process.exit(1), 50);
          break;
        }
        send({ method: "turn/completed", params: { turn: { id: "turn-1", status: "failed", error } } });
        break;
      }
      if (mode === "request-failure") {
        const error = { message: "the provider rejected the request: context deadline exceeded", codexErrorInfo: "badRequest" };
        send({ method: "error", params: { error, threadId: "thr-1", turnId: "turn-1", willRetry: false } });
        send({ method: "turn/completed", params: { turn: { id: "turn-1", status: "failed", error } } });
        break;
      }
      if (mode === "max-output-tokens") {
        const error = { message: "Incomplete response returned, reason: max_output_tokens" };
        send({ method: "turn/completed", params: { turn: { id: "turn-1", status: "failed", error } } });
        break;
      }
      if (mode === "pre-sampling-compact") {
        process.stderr.write("ERROR codex_core::session::turn: Failed to run pre-sampling compact\n");
        setTimeout(() => process.exit(1), 50);
        break;
      }
      if (mode === "interrupted" || mode === "interrupted-error" || mode === "interrupted-retryable" || mode === "interrupted-terminal") {
        if (mode === "interrupted-retryable") send({ method: "error", params: { error: { message: "stream disconnected before completion" }, threadId: "thr-1", turnId: "turn-1", willRetry: true } });
        if (mode === "interrupted-terminal") send({ method: "error", params: { error: { message: "the provider rejected the request" }, threadId: "thr-1", turnId: "turn-1", willRetry: false } });
        send({ method: "item/completed", params: { item: { type: "agentMessage", text: "NO_REPLY" } } });
        over = true;
        send({ method: "turn/completed", params: { turn: { id: "turn-1", status: "interrupted", error: mode === "interrupted-error" ? { message: "the provider cancelled the request" } : null } } });
        break;
      }
      // Codex 0.166.0's items: started, then completed with a status. Only what finished is progress (a failed MCP call is not),
      // and a command's output while it runs is a sign of life.
      send({ method: "item/started", params: { item: { id: "c1", type: "commandExecution", command: "bun test src/a.test.ts", status: "inProgress" } } });
      send({ method: "item/commandExecution/outputDelta", params: { itemId: "c1", delta: "1 pass" } });
      send({ method: "item/commandExecution/outputDelta", params: { itemId: "c1", delta: "2 pass" } });
      send({ method: "item/completed", params: { item: { id: "c1", type: "commandExecution", command: "bun test src/a.test.ts", status: "completed" } } });
      send({ method: "item/started", params: { item: { id: "m1", type: "mcpToolCall", server: "aidenhq", tool: "gh_read", arguments: { q: "pr 7" }, status: "inProgress" } } });
      send({ method: "item/completed", params: { item: { id: "m1", type: "mcpToolCall", server: "aidenhq", tool: "gh_read", arguments: { q: "pr 7" }, status: "completed" } } });
      send({ method: "item/started", params: { item: { id: "m2", type: "mcpToolCall", server: "aidenhq", tool: "gh_read", arguments: { q: "pr 8" }, status: "inProgress" } } });
      send({ method: "item/completed", params: { item: { id: "m2", type: "mcpToolCall", server: "aidenhq", tool: "gh_read", arguments: { q: "pr 8" }, status: "failed" } } });
      send({ method: "item/started", params: { item: { id: "c2", type: "commandExecution", command: "sleep 3600", status: "inProgress" } } });
      send({ method: "item/completed", params: { item: { id: "f1", type: "fileChange", changes: [{ path: "src/a.ts" }], status: "completed" } } });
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
      startThread(m.id, "thread/start", m.params);
      break;
    case "thread/resume":
      startThread(m.id, "thread/resume", m.params);
      break;
    default:
      send({ id: m.id, result: {} });
  }
}
