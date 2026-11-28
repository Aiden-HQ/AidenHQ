// One lane turn's model loop: streamed Responses calls through the instance gateway (the SDK's one reader), with the agent's
// lane tools, at most `maxSteps` model calls. The gateway credential is a per-turn token signed with gateway_lane_secret (the
// gateway accepts it for a capped agent call only). The model is a role id (`role:chat`) or an agent's own model id; a plan
// limit (`quota`, `auth`) reaches the caller as a ModelError at once, never retried here.
import { createHmac } from "node:crypto";
import { ModelError, respond, respondLoop } from "../aidenhq-sdk/responses.js";

export type ChatMsg = { role: "system" | "user" | "assistant"; content: string };
export interface ToolDef { type: "function"; function: { name: string; description?: string; parameters: unknown } }
export interface ToolCall { id: string; type: "function"; function: { name: string; arguments: string } }

/** Same format as services/gateway/token.ts: `ahqj_<payload>.<hmac>`, kind agent. */
export function laneToken(secret: string, agentId: string, name: string, ttlMs = 10 * 60_000, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ k: "agent", a: agentId, i: null, c: name, x: now + ttlMs })).toString("base64url");
  return `ahqj_${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

const apiOf = (gatewayUrl: string) => `${gatewayUrl.replace(/\/$/, "")}/api/v1`;
const asInput = (messages: ChatMsg[]) => ({
  instructions: messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n"),
  input: messages.filter((m) => m.role !== "system").map(({ role, content }) => ({ role, content })),
});

/** One streamed call (`body`: model, optional `reasoning` and the messages): the text it produced and any tool calls it asked for. `onText` sees each piece as it arrives. */
export async function complete(o: { gatewayUrl: string; token: string; body: { model: string; reasoning?: { effort?: string; enabled?: boolean }; messages: ChatMsg[] }; signal?: AbortSignal; onText?: (piece: string) => void }): Promise<{ text: string; toolCalls: ToolCall[] }> {
  const { instructions, input } = asInput(o.body.messages);
  const r = await respond({
    url: apiOf(o.gatewayUrl), headers: { authorization: `Bearer ${o.token}` }, model: o.body.model,
    effort: o.body.reasoning?.enabled === false ? "none" : o.body.reasoning?.effort,
    ...(instructions ? { instructions } : {}), input, ...(o.signal ? { signal: o.signal } : {}), ...(o.onText ? { onText: o.onText } : {}),
  });
  return { text: r.text, toolCalls: r.calls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments } })) };
}

/**
 * The tool loop: call the model; run any tool calls (through `callTool`); repeat until it answers in text or `maxSteps`
 * model calls are spent (a model still asking for tools then has no answer: `text` is empty).
 */
export async function runLoop(o: {
  gatewayUrl: string;
  token: string;
  model: string;
  reasoning: "off" | "low";
  messages: ChatMsg[];
  tools: ToolDef[];
  callTool: (name: string, args: Record<string, unknown>) => Promise<string>;
  maxSteps?: number;
  signal?: AbortSignal;
  onText?: (piece: string) => void;
}): Promise<{ text: string; steps: number; tools: string[] }> {
  const used: string[] = [];
  const max = o.maxSteps ?? 6;
  const { instructions, input } = asInput(o.messages);
  try {
    const r = await respondLoop({
      url: apiOf(o.gatewayUrl), headers: { authorization: `Bearer ${o.token}` }, model: o.model, effort: o.reasoning === "low" ? "low" : "none",
      ...(instructions ? { instructions } : {}), input, maxTurns: max,
      tools: o.tools.map((t) => ({
        name: t.function.name, description: t.function.description ?? "", parameters: t.function.parameters as object,
        run: (args) => (used.push(t.function.name), o.callTool(t.function.name, args).catch((e: Error) => `error: ${e.message}`)),
      })),
      ...(o.signal ? { signal: o.signal } : {}), ...(o.onText ? { onText: o.onText } : {}),
    });
    return { text: r.text.trim(), steps: r.turns, tools: used };
  } catch (e) {
    if (e instanceof ModelError && e.kind === "other" && e.message.startsWith("max_turns")) return { text: "", steps: max, tools: used };
    throw e;
  }
}
