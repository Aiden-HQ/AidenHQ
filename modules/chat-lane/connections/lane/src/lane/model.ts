// One lane turn's model loop: streamed Responses calls through the instance gateway (the SDK's one reader) with the agent's lane tools, at most `maxSteps` calls. The gateway credential is a per-turn token signed with gateway_lane_secret (accepted for a capped agent call only). The model is a role id (`role:chat`) or the agent's own; a plan limit (`quota`, `auth`) reaches the caller as a ModelError at once, never retried here.
import { createHmac } from "node:crypto";
import { respond, type Item } from "@aidenhq/sdk/responses";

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

export async function complete(o: { gatewayUrl: string; token: string; body: { model: string; reasoning?: { effort?: string; enabled?: boolean }; messages: ChatMsg[] }; signal?: AbortSignal; onText?: (piece: string) => void }): Promise<{ text: string; toolCalls: ToolCall[]; incomplete?: string }> {
  const { instructions, input } = asInput(o.body.messages);
  const r = await respond({
    url: apiOf(o.gatewayUrl), headers: { authorization: `Bearer ${o.token}` }, model: o.body.model,
    effort: o.body.reasoning?.enabled === false ? "none" : o.body.reasoning?.effort,
    ...(instructions ? { instructions } : {}), input, ...(o.signal ? { signal: o.signal } : {}), ...(o.onText ? { onText: o.onText } : {}),
  });
  return { text: r.text, toolCalls: r.calls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments } })), ...(r.incomplete ? { incomplete: r.incomplete } : {}) };
}

const FINAL = "You have used all your tool steps. Answer now in plain words from the tool results above; say what you could not check. Write no tool calls.";

/** The tool loop: call the model, run tool calls, repeat until it answers in text or `maxSteps` is spent. The last call is sent without tools and with an instruction to answer from the results so far; if its text is empty (`clean` reads what would be shown), it is asked once more. */
export async function runLoop(o: {
  gatewayUrl: string;
  token: string;
  model: string;
  reasoning: "off" | "low";
  messages: ChatMsg[];
  tools: ToolDef[];
  callTool: (name: string, args: Record<string, unknown>) => Promise<string>;
  maxSteps?: number;
  /** The text a reader would see (tool-call markup removed); empty means the model did not answer. */
  clean?: (raw: string) => string;
  signal?: AbortSignal;
  onText?: (piece: string) => void;
}): Promise<{ text: string; steps: number; tools: string[]; incomplete?: string; spent?: boolean }> {
  const used: string[] = [];
  const max = o.maxSteps ?? 12;
  const clean = o.clean ?? ((t: string) => t.trim());
  const { instructions, input: first } = asInput(o.messages);
  let input: Item[] = first;
  for (let step = 1; step <= max; step++) {
    const last = step === max;
    const system = last && max > 1 ? [instructions, FINAL].filter(Boolean).join("\n\n") : instructions;
    const call = () => respond({
      url: apiOf(o.gatewayUrl), headers: { authorization: `Bearer ${o.token}` }, model: o.model, effort: o.reasoning === "low" ? "low" : "none",
      ...(system ? { instructions: system } : {}), input,
      ...(!last && o.tools.length ? { tools: o.tools.map((t) => ({ name: t.function.name, description: t.function.description ?? "", parameters: t.function.parameters as object, run: () => "" })) } : {}),
      ...(o.signal ? { signal: o.signal } : {}), ...(o.onText ? { onText: o.onText } : {}),
    });
    let r = await call();
    if (last && !clean(r.text)) {
      const again = await call();
      // A retry with no answer either keeps the first call's cut-off, so the lane interrupts (keeps the ask) instead of posting a non-answer.
      r = !clean(again.text) && !again.incomplete && r.incomplete ? { ...again, incomplete: r.incomplete } : again;
    }
    if (r.incomplete) return { text: r.text.trim(), steps: step, tools: used, incomplete: r.incomplete };
    if (!r.calls.length || last) return { text: r.text.trim(), steps: step, tools: used, ...(last && used.length ? { spent: true } : {}) };
    const results = await Promise.all(r.calls.map(async (c) => {
      o.signal?.throwIfAborted(); // an expired turn starts no more tools
      used.push(c.name);
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(c.arguments || "{}"); } catch { return { type: "function_call_output", call_id: c.id, output: "error: the arguments were not valid JSON" }; }
      return { type: "function_call_output", call_id: c.id, output: await o.callTool(c.name, args).catch((e: Error) => `error: ${e.message}`) };
    }));
    input = [...input, ...r.output, ...results];
  }
  return { text: "", steps: max, tools: used, spent: true };
}
