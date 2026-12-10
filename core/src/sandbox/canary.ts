import { z } from "zod";
import { closeEnvelope, reserveEnvelope } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
import { errText, isMap, type WorkspaceId } from "../kinds/index.ts";
import { emitted, forwardModel, type BoxProvider, type GatewayDeps, type ModelRoute } from "./gateway.ts";

// The post-update model canary: one minimal request per configured model, a second only after a refused probe, sent through
// `forwardModel`, the very path an agent's box takes (the body rewrite, the spend envelope, the upstream call), so a release
// that breaks calls to one model is told at the update and not by the runs that fail on it. A 4xx that is not a rate limit,
// a lost sign-in or a spend limit is the model's
// endpoint refusing the request: a problem. Anything else (a limit, a 5xx, a timeout, a stream that failed after output) says
// nothing about the release and is not one.

export type CanaryProblem = { model: string; provider: BoxProvider; route: ModelRoute; status: number; error: string };
/** A review combo's engine and the harness a `skill:` combo runs under, as the code-review module exports it. */
export type ReviewTarget = { engine: string; model: string; harness?: string | undefined; route: ModelRoute };
/** A model, the provider whose gateway path calls it and, for code review, the engine's route: agents' picks go through the provider in use, code review's through OpenRouter. */
export type CanaryTarget = { model: string; provider: BoxProvider; engine?: string; route?: ModelRoute };
/** `ok`: the targets whose probe the model answered with output (the recovery evidence for a model an earlier canary named). */
export type CanaryReport = { release: string; problems: CanaryProblem[]; ok: { model: string; provider: BoxProvider; route: ModelRoute }[]; checked: number; costUsd: number };

/** Whether a 2xx stream carried output: the model took the request (anything else proves nothing either way). */
const answered = (a: Answer) => a.status >= 200 && a.status < 300 && a.text.split("\n").some((line) => line.startsWith("data:") && eventOf(line.slice(5).trim()).output);

// What a harness call looks like: Responses, streamed, one small function. An output bound the vendors all accept (OpenAI's floor is 16).
const BODY = {
  input: [{ role: "user", content: "Reply with the single word: ok." }],
  tools: [{ type: "function", name: "canary", description: "Not needed: answer in text.", parameters: { type: "object", properties: {}, additionalProperties: false } }],
  stream: true,
  max_output_tokens: 256,
};
const MESSAGE_TOOL = { name: "canary", description: "Not needed: answer in text.", input_schema: { type: "object", properties: {}, additionalProperties: false } };
const CHAT_TOOL = { type: "function", function: { name: "canary", description: "Not needed: answer in text.", parameters: { type: "object", properties: {}, additionalProperties: false } } };
// A Messages or Chat Completions call: one small user message and function, streamed, the same output bound.
const MESSAGES_BODY = {
  messages: [{ role: "user", content: "Reply with the single word: ok." }],
  tools: [MESSAGE_TOOL],
  max_tokens: 256,
  stream: true,
};
const CHAT_BODY = {
  messages: [{ role: "user", content: "Reply with the single word: ok." }],
  tools: [CHAT_TOOL],
  max_tokens: 256,
  stream: true,
};
const PATH: Record<ModelRoute, string> = { responses: "/v1/responses", "chat/completions": "/v1/chat/completions", messages: "/v1/messages" };
const ENVELOPE_USD = 0.5;
// How long a probe's upstream may stay silent before the gateway cuts it; a probe still open after twice that is given up on.
const PROBE_IDLE_MS = 60_000;
const MESSAGE_MAX = 300;

type Answer = { status: number; text: string };

/** A stream event as the gateway reads it: whether it carries output, and whether it is a failure the stream reports (`error`, `response.failed`). */
function eventOf(data: string): { output: boolean; failure: boolean } {
  try {
    const j: unknown = JSON.parse(data);
    if (!isMap(j)) return { output: false, failure: false };
    return { output: emitted(j), failure: j["type"] === "error" || j["type"] === "response.failed" || isMap(j["error"]) };
  } catch {
    return { output: false, failure: false };
  }
}

/**
 * The problem a probe's answer shows, or undefined when the model took the request or the answer says nothing about it. The provider's
 * own reading (`classify`) decides what a refusal is, so what the canary alerts on is what the gateway would pause a run for.
 */
export function problemOf(model: string, provider: BoxProvider, route: ModelRoute, a: Answer, classify: GatewayDeps["classify"]): CanaryProblem | undefined {
  if (!classify) return undefined;
  if (a.status >= 200 && a.status < 300) {
    // A failed stream rides a 200: a failure event before any output is the vendor refusing a call it never ran.
    for (const line of a.text.split("\n")) {
      const data = line.startsWith("data:") ? line.slice(5).trim() : "";
      const e = data ? eventOf(data) : undefined;
      if (!e) continue;
      if (e.output) return undefined;
      const c = e.failure ? classify(provider, a.status, data) : undefined;
      if (c?.kind === "request" || c?.kind === "model_unavailable") return { model, provider, route, status: a.status, error: c.message.slice(0, MESSAGE_MAX) };
    }
    return undefined;
  }
  // The gateway answers a terminal upstream failure as a 400 whose `error.type` is its outcome: only a request the model would not
  // take, or a model with no route, is the release's to answer for (a 402 is the gateway's own spend refusal, never the model's).
  if (a.status !== 400) return undefined;
  const t = Typed.safeParse(safeJson(a.text));
  // A catalog that never loaded says nothing about the model: no request reached any provider.
  if (!t.success || t.data.error.cold === true || !["request", "model_unavailable", "model_not_allowed"].includes(t.data.error.type)) return undefined;
  return { model, provider, route, status: a.status, error: t.data.error.message.slice(0, MESSAGE_MAX) };
}
const Typed = z.looseObject({ error: z.looseObject({ type: z.string(), message: z.string(), cold: z.boolean().optional() }) });
const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export type CanaryDeps = {
  store: Store;
  ws: WorkspaceId;
  gateway: GatewayDeps;
  /** The release this kernel is, in the report. */
  release: string;
  log(msg: string, fields?: Record<string, unknown>): void;
  idleMs?: number;
  /** How long a refused probe waits before it is asked again (a transient routing answer passes in that time). */
  confirmMs?: number;
};
const CONFIRM_MS = 20_000;

/**
 * Probes every target, in parallel, and returns what failed. A refused probe is asked once more, so a transient routing answer is not
 * blamed on the release; only the second probe's answer is reported. A model the spend limits cannot take a few tokens for is skipped.
 */
export async function runCanary(d: CanaryDeps, targets: CanaryTarget[]): Promise<CanaryReport> {
  const distinct = [...new Map(targets.map((t) => [`${t.provider}:${t.route ?? "responses"}:${t.model}`, t])).values()];
  if (!distinct.length) return { release: d.release, problems: [], ok: [], checked: 0, costUsd: 0 };
  const check = `canary:${d.release}:${crypto.randomUUID()}`;
  const env = await d.store.tx(async (tx) => reserveEnvelope(tx, { ws: d.ws, check }, "canary", ENVELOPE_USD, await d.gateway.limits(tx, d.ws)));
  if ("kind" in env) {
    d.log("model canary: skipped, no room under the spend limits", { why: env.why });
    return { release: d.release, problems: [], ok: [], checked: 0, costUsd: 0 };
  }
  const ref = { ws: d.ws, id: env.id };
  // The gateway cuts a silent upstream at its idle bound, so every call has ended (settled or aborted) before the envelope closes.
  const gateway = { ...d.gateway, idleMs: d.idleMs ?? PROBE_IDLE_MS, firstTokenMs: d.idleMs ?? PROBE_IDLE_MS };
  const probeOnce = async ({ model, provider, route = "responses" }: CanaryTarget, confirm = false): Promise<CanaryProblem | "answered" | "skipped"> => {
    const body = route === "responses" ? BODY : route === "messages" ? MESSAGES_BODY : CHAT_BODY;
    // The probe's own deadline ends the gateway's retries too: nothing outlives the check.
    const stop = new AbortController();
    const req = new Request(`http://gateway.invalid${PATH[route]}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, model }), signal: stop.signal });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const asked = (async () => {
        const res = await forwardModel({ env: ref, models: null, route, req, token: "", provider, affinity: `${d.ws}:canary`, ...(confirm ? { confirm } : {}) }, gateway);
        // Read to its end: the call settles on its usage. Neither a problem nor output (a limit, a 5xx): it says nothing.
        const a = { status: res.status, text: await res.text() };
        const p = problemOf(model, provider, route, a, gateway.classify);
        return p ?? (answered(a) ? "answered" : "skipped");
      })();
      // An upstream that keeps the stream alive without finishing holds no other model's answer back; its call is settled by the close below.
      return await Promise.race([asked, new Promise<"skipped">((r) => (timer = setTimeout(() => (stop.abort(), r("skipped")), 2 * gateway.idleMs)))]);
    } catch (e) {
      // A stream cut off, or a call that could not run: nothing to say about the model.
      d.log("model canary: the probe failed to run", { model, err: errText(e).slice(0, 200) });
      return "skipped";
    } finally {
      clearTimeout(timer);
      stop.abort();
    }
  };
  const probe = async (target: CanaryTarget): Promise<CanaryProblem | "answered" | "skipped"> => {
    const first = await probeOnce(target);
    if (first === "answered" || first === "skipped") return first;
    // A refusal once can be the provider's routing (a transient ZDR 404), not the release: ask the same provider, model and route
    // once more after a pause (bypassing what the gateway remembered), and report only that answer.
    await Bun.sleep(d.confirmMs ?? CONFIRM_MS);
    return await probeOnce(target, true);
  };
  const results = await Promise.all(distinct.map(probe));
  const costUsd = await d.store.tx(async (tx) => {
    await closeEnvelope(tx, ref, gateway.trueUp ? { trueUp: gateway.trueUp } : {});
    const { rows } = await tx.query("select coalesce(sum(coalesce(cost_usd, reserved_usd)), 0)::float8 as usd from core.spend where workspace_id = $1 and parent_id = $2", [d.ws, ref.id]);
    return Number(rows[0]?.usd ?? 0);
  });
  const problems = results.filter((r): r is CanaryProblem => typeof r === "object");
  d.log("model canary", { release: d.release, models: distinct.length, problems: problems.length, costUsd });
  const ok = distinct.flatMap((t, i): CanaryReport["ok"] => (results[i] === "answered" ? [{ model: t.model, provider: t.provider, route: t.route ?? "responses" }] : []));
  return { release: d.release, problems, ok, checked: results.filter((r) => r !== "skipped").length, costUsd };
}
