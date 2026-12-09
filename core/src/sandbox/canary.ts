import { refusedInBand, refusalStatus } from "../models/index.ts";
import { closeEnvelope, reserveEnvelope } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
import { errText, type WorkspaceId } from "../kinds/index.ts";
import { forwardModel, type BoxProvider, type GatewayDeps } from "./gateway.ts";

// The post-update model canary: one minimal request per configured model, sent through `forwardModel`, the very path an agent's
// box takes (the body rewrite, the spend envelope, the upstream call), so a release that breaks calls to one model is told at
// the update and not by the runs that fail on it. A 4xx that is not a rate limit, a lost sign-in or a spend limit is the model's
// endpoint refusing the request: a problem. Anything else (a limit, a 5xx, a timeout, a stream that failed after output) says
// nothing about the release and is not one.

export type CanaryProblem = { model: string; status: number; error: string };
export type CanaryReport = { release: string; problems: CanaryProblem[]; checked: number; costUsd: number };

// What a harness call looks like: Responses, streamed, one small function. An output bound the vendors all accept (OpenAI's floor is 16).
const BODY = {
  input: "Reply with the single word: ok.",
  tools: [{ type: "function", name: "canary", description: "Not needed: answer in text.", parameters: { type: "object", properties: {}, additionalProperties: false } }],
  stream: true,
  max_output_tokens: 256,
};
const ENVELOPE_USD = 0.5;
const PROBE_MS = 60_000;
const MESSAGE_MAX = 300;

type Answer = { status: number; text: string };

/** The problem a probe's answer shows, or undefined when the model took the request or the answer says nothing about it. */
export function problemOf(model: string, provider: BoxProvider, a: Answer, classify: GatewayDeps["classify"]): CanaryProblem | undefined {
  const read = (status: number, text: string) => classify?.(provider, status, text);
  if (a.status >= 200 && a.status < 300) {
    // A failed stream rides a 200: its failure event, when it is the vendor refusing a call it never ran.
    for (const line of a.text.split("\n")) {
      const data = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (!data || !refusedInBand(data)) continue;
      const c = read(a.status, data);
      if (!c || c.kind === "refused") return { model, status: a.status, error: (c?.message ?? data).slice(0, MESSAGE_MAX) };
    }
    return undefined;
  }
  if (!refusalStatus(a.status)) return undefined;
  const c = read(a.status, a.text);
  // A provider that cannot read its refusals: a lost sign-in, no credit and a rate limit are the statuses that are not the model's.
  if (c ? c.kind !== "refused" : [401, 402, 429].includes(a.status)) return undefined;
  return { model, status: a.status, error: (c?.message ?? a.text).slice(0, MESSAGE_MAX) };
}

export type CanaryDeps = {
  store: Store;
  ws: WorkspaceId;
  gateway: GatewayDeps;
  /** The provider agents' boxes call through, or undefined where none does (the Claude plan's agents call Anthropic themselves). */
  provider(): BoxProvider | undefined;
  /** The release this kernel is, in the report. */
  release: string;
  log(msg: string, fields?: Record<string, unknown>): void;
  probeMs?: number;
};

/** Probes every model once, in parallel, and returns what failed. A model the spend limits cannot take a few tokens for is skipped. */
export async function runCanary(d: CanaryDeps, models: string[]): Promise<CanaryReport> {
  const provider = d.provider();
  const distinct = [...new Set(models)];
  if (!provider || !distinct.length) return { release: d.release, problems: [], checked: 0, costUsd: 0 };
  const check = `canary:${d.release}:${crypto.randomUUID()}`;
  const env = await d.store.tx(async (tx) => reserveEnvelope(tx, { ws: d.ws, check }, "canary", ENVELOPE_USD, await d.gateway.limits(tx, d.ws)));
  if ("kind" in env) {
    d.log("model canary: skipped, no room under the spend limits", { why: env.why });
    return { release: d.release, problems: [], checked: 0, costUsd: 0 };
  }
  const ref = { ws: d.ws, id: env.id };
  const probe = async (model: string): Promise<CanaryProblem | undefined | "skipped"> => {
    const req = new Request("http://gateway.invalid/v1/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...BODY, model }) });
    const asked = (async (): Promise<Answer> => {
      const res = await forwardModel({ env: ref, models: null, route: "responses", req, token: "", provider, affinity: `${d.ws}:canary` }, d.gateway);
      // Read to its end: the call settles on its usage.
      return { status: res.status, text: await res.text() };
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = await Promise.race([asked, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), d.probeMs ?? PROBE_MS)))]).catch((e: unknown) => {
      d.log("model canary: the probe failed to run", { model, err: errText(e).slice(0, 200) });
      return undefined;
    });
    clearTimeout(timer);
    // No answer, or one only a limit explains: nothing to say about the model.
    return answer ? problemOf(model, provider, answer, d.gateway.classify) : "skipped";
  };
  const results = await Promise.all(distinct.map(probe));
  const costUsd = await d.store.tx(async (tx) => {
    await closeEnvelope(tx, ref, d.gateway.trueUp ? { trueUp: d.gateway.trueUp } : {});
    const { rows } = await tx.query("select coalesce(sum(coalesce(cost_usd, reserved_usd)), 0)::float8 as usd from core.spend where workspace_id = $1 and parent_id = $2", [d.ws, ref.id]);
    return Number(rows[0]?.usd ?? 0);
  });
  const problems = results.filter((r): r is CanaryProblem => typeof r === "object");
  d.log("model canary", { release: d.release, models: distinct.length, problems: problems.length, costUsd });
  return { release: d.release, problems, checked: results.filter((r) => r !== "skipped").length, costUsd };
}
