// What the platform may see of an instance, and nothing else (hosted: spec §3, "without message content"): allowlisted `ops`
// events on stdout and a Prometheus scrape (no auth: the chart admits only the platform's scraper). An event is a type from OPS_FIELDS with only the keys that type lists;
// a value must be a number, a boolean or a short token (letters, digits and . : @ / _ -), so free text (a task title, an error
// message, a prompt) cannot pass, and a field that fails is dropped rather than cleaned. Ids and counts, never words.
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Fact } from "./facts.ts";

export const OPS_FIELDS = {
  "job.started": ["agent", "task", "job"],
  "job.ended": ["agent", "task", "job", "state", "exit", "seconds", "cost_usd", "first_output_ms"],
  "apply.generation": ["n", "health"],
  "connection.state": ["connection", "state"],
  "ops.audit": ["route", "agent", "result"],
  error: ["component", "code"],
} as const;
export type OpsType = keyof typeof OPS_FIELDS;
type Value = string | number | boolean;

const TOKEN = /^[\w.:@/-]*$/;
const MAX = 64;
const ok = (v: unknown): v is Value => (typeof v === "string" ? v.length <= MAX && TOKEN.test(v) : typeof v === "number" ? Number.isFinite(v) : typeof v === "boolean");

/** The event as it is written: the type's own keys with passing values, in order. Anything else is gone. */
export function opsLine(type: OpsType, fields: Record<string, unknown>): Record<string, Value | string> | undefined {
  const keys = OPS_FIELDS[type] as readonly string[] | undefined;
  if (!keys) return undefined;
  const out: Record<string, Value | string> = { stream: "ops", event: type };
  for (const k of keys) if (Object.hasOwn(fields, k) && ok(fields[k])) out[k] = fields[k] as Value;
  return out;
}

let sink: (line: string) => void = (l) => void process.stdout.write(`${l}\n`);
/** Tests redirect the one stdout line. */
export const opsSink = (w: (line: string) => void) => { sink = w; };
export function opsEvent(type: OpsType, fields: Record<string, unknown> = {}): void {
  const line = opsLine(type, fields);
  if (line) sink(JSON.stringify(line));
}

// A job's first output, as the job's end reports it (when the runtime measures it): a histogram of seconds.
const BUCKETS = [0.5, 1, 2, 5, 10, 30, 60, 120];
const first = { counts: BUCKETS.map(() => 0), n: 0, sum: 0 };
export function observeFirstOutput(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  const s = ms / 1000;
  BUCKETS.forEach((b, i) => { if (s <= b) first.counts[i]!++; });
  first.n++;
  first.sum += s;
}

/** The job facts of jobs.ts, as ops events: what ran, for whom, how it ended and what it cost. */
const started = new Map<string, number>();
export function opsFromFact(f: Pick<Fact, "type" | "subject" | "at" | "actor" | "task" | "data">): void {
  if (f.type !== "job.started" && f.type !== "job.ended") return;
  const job = f.subject.replace(/^job:/, ""), agent = String(f.actor ?? "").replace(/^agent:/, ""), at = Date.parse(f.at);
  if (f.type === "job.started") {
    started.set(job, at);
    if (started.size > 500) started.delete(started.keys().next().value!);
    return opsEvent("job.started", { agent, task: f.task, job });
  }
  const d = (f.data ?? {}) as Record<string, unknown>, t0 = started.get(job);
  started.delete(job);
  const firstMs = typeof d.first_output_ms === "number" ? d.first_output_ms : undefined;
  if (firstMs !== undefined) observeFirstOutput(firstMs);
  opsEvent("job.ended", { agent, task: f.task, job, state: d.state, exit: d.exit ?? undefined, seconds: t0 !== undefined && Number.isFinite(at) ? Math.round((at - t0) / 100) / 10 : undefined, cost_usd: typeof d.cost_usd === "number" ? Math.round(d.cost_usd * 1e4) / 1e4 : undefined, first_output_ms: firstMs });
}

/** What the scrape reads; each is a query over the kernel's own tables (main.ts). */
export interface MetricsSource {
  running(): { agent: string; n: number }[];
  jobs(): { agent: string; state: string; n: number }[];
  spend(): { agent: string; period: "day" | "month"; usd: number }[];
  paused(): boolean;
  /** The model provider's pause: its key out of credit (`quota`) or its sign-in lost (`auth`), else `ready`. */
  modelState(): "ready" | "quota" | "auth";
  /** 1 good, 0 anything else; undefined before any apply. */
  applyHealth(): number | undefined;
}

/** A label value is a short token like an ops-event field, else its row is dropped: a series carries no free text. */
const clean = <T extends object>(rows: T[], ...keys: (keyof T)[]) => rows.filter((r) => keys.every((k) => { const v = r[k]; return typeof v === "string" && v.length > 0 && v.length <= MAX && TOKEN.test(v); }));
const series = (name: string, help: string, type: "gauge" | "counter", rows: string[]) => [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...rows];

export function renderMetrics(src: MetricsSource): string {
  const L: string[] = [];
  L.push(...series("aidenhq_jobs_running", "Agent jobs running now.", "gauge", clean(src.running(), "agent").map((r) => `aidenhq_jobs_running{agent="${r.agent}"} ${r.n}`)));
  L.push(...series("aidenhq_jobs_total", "Agent jobs by state.", "counter", clean(src.jobs(), "agent", "state").map((r) => `aidenhq_jobs_total{agent="${r.agent}",state="${r.state}"} ${r.n}`)));
  L.push(...series("aidenhq_spend_usd", "Model spend in USD, by agent and period.", "gauge", clean(src.spend(), "agent").map((r) => `aidenhq_spend_usd{agent="${r.agent}",period="${r.period}"} ${r.usd}`)));
  L.push("# HELP aidenhq_first_output_seconds Seconds from admission to a job's first output.", "# TYPE aidenhq_first_output_seconds histogram");
  BUCKETS.forEach((b, i) => L.push(`aidenhq_first_output_seconds_bucket{le="${b}"} ${first.counts[i]}`));
  L.push(`aidenhq_first_output_seconds_bucket{le="+Inf"} ${first.n}`, `aidenhq_first_output_seconds_sum ${first.sum}`, `aidenhq_first_output_seconds_count ${first.n}`);
  L.push(...series("aidenhq_paused", "1 while the instance is paused.", "gauge", [`aidenhq_paused ${src.paused() ? 1 : 0}`]));
  const m = src.modelState();
  L.push(...series("aidenhq_model_paused", "1 while model calls are paused: the key's credit or spend limit is reached (quota) or its sign-in is lost (auth).", "gauge", (["quota", "auth"] as const).map((k) => `aidenhq_model_paused{kind="${k}"} ${m === k ? 1 : 0}`)));
  const h = src.applyHealth();
  L.push(...series("aidenhq_apply_health", "1 when the last apply generation is good.", "gauge", h === undefined ? [] : [`aidenhq_apply_health ${h}`]));
  return `${L.join("\n")}\n`;
}

/** GET /metrics, unauthenticated: its own port, which the chart's NetworkPolicy opens to the platform's scraper alone. */
export function metricsHandler(src: MetricsSource, token?: () => string) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    if (req.method !== "GET" || req.url?.split("?")[0] !== "/metrics") return void res.writeHead(404).end();
    // A handler with a token is the default scrape (a listener an operator set up): bearer only, and an empty token refuses everything.
    if (token) {
      const want = Buffer.from(token()), got = Buffer.from(String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim());
      if (want.length === 0 || got.length !== want.length || !timingSafeEqual(got, want)) return void res.writeHead(401, { "www-authenticate": "Bearer" }).end();
    }
    res.writeHead(200, { "content-type": "text/plain; version=0.0.4" }).end(renderMetrics(src));
  };
}
