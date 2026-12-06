// The Costs and Flow pages' fixtures for the mock API (mock-api.ts calls insightRoute). Neutral sample data; `empty` answers what a fresh install does.
const now = Date.now();
const ago = (min: number) => new Date(now - min * 60_000).toISOString();
const DAY = 86_400_000;

const metrics = (usd: number, calls: number) => ({ usd, calls, input: calls * 4200, cached: calls * 2900, output: calls * 380, errors: calls > 40 ? 2 : 0, interrupted: 0, ms: 2400 });
const MODELS = [["deepseek-flash", 5.2, 640], ["gpt-luna", 2.9, 190], ["gpt-sol", 1.4, 38]] as const;
const AGENTS = [["a1", "Aiden", "deepseek-flash", 2.1, 0.4, 260], ["a3", "Engineer", "deepseek-flash", 4.4, 1.1, 410], ["a7", "Nora", "gpt-luna", 1.0, 0.2, 198]] as const;

const ledger = (url: URL, empty: boolean) => {
  const from = url.searchParams.get("from") ?? new Date(now - 7 * DAY).toISOString();
  const to = url.searchParams.get("to") ?? new Date(now).toISOString();
  const bucket = url.searchParams.get("bucket") === "hour" ? "hour" : "day";
  const none = metrics(0, 0);
  // The chart looks series up by the viewer's wall-clock bucket keys (YYYY-MM-DD, or YYYY-MM-DDTHH), the range shifted by the offset.
  const offset = Number(url.searchParams.get("offset")) || 0;
  const step = bucket === "hour" ? 3_600_000 : DAY;
  const stamps: string[] = [];
  for (let t = Math.floor((Date.parse(from) + offset * 60_000) / step) * step; t < Date.parse(to) + offset * 60_000; t += step) stamps.push(new Date(t).toISOString().slice(0, bucket === "hour" ? 13 : 10));
  const shown = stamps.slice(-48);
  const days = Math.max(1, shown.length);
  const series = empty ? [] : shown.flatMap((t, i) => MODELS.map(([model, usd, calls]) => ({ t, model, usd: +(usd / days * (0.6 + ((i * 7 + calls) % 10) / 12)).toFixed(3), calls: Math.round(calls / days) })));
  const total = empty ? 0 : MODELS.reduce((a, m) => a + m[1], 0);
  return {
    from, to, bucket, offset, earliest: empty ? null : ago(60 * 24 * 40),
    overview: {
      today: { usd: empty ? 0 : 1.4, calls: empty ? 0 : 96, prev: empty ? null : 1.1 }, week: { usd: empty ? 0 : 7.9, calls: empty ? 0 : 702, prev: empty ? null : 8.6 }, month: { usd: empty ? 0 : total, calls: empty ? 0 : 868, prev: null },
      billing: "metered" as const, limits: empty ? null : { day: { spent: 1.4, cap: 1000 }, month: { spent: total, cap: 5000 } },
      todayByAgent: empty ? [] : AGENTS.map(([agentId, name, , , today]) => ({ agentId, name, usd: today })),
    },
    totals: { ...(empty ? none : metrics(total, 868)), prevUsd: empty ? null : 8.1 },
    modelOrder: empty ? [] : MODELS.map((m) => m[0]),
    models: empty ? [] : MODELS.map(([model, usd, calls]) => ({ model, ...metrics(usd, calls) })),
    lanes: empty ? [] : [{ lane: "agent", ...metrics(7.4, 760) }, { lane: "check", ...metrics(2.1, 108) }],
    agents: empty ? [] : AGENTS.map(([agentId, name, model, usd, today, calls]) => ({ agentId, name, model, today, ...metrics(usd, calls) })),
    series,
    insights: {
      forecast: { projected: empty ? null : 12.4, perDay: empty ? null : 0.85, daysLeft: 19, monthToDate: total, partialMonth: false },
      cache: { hit: empty ? null : 0.69, cached: empty ? 0 : 2_500_000, input: empty ? 0 : 3_600_000, savedUsd: empty ? null : 4.3 },
      departments: empty ? [] : [{ id: "ops", name: "Chief of staff", agents: 2, ...metrics(3.1, 458) }, { id: "eng", name: "Engineering", agents: 1, ...metrics(4.4, 410) }],
      tasks: {
        count: empty ? 0 : 41, usd: empty ? 0 : 6.1, perTask: empty ? null : 0.15, sampled: empty ? 0 : 3, done: { count: empty ? 0 : 29, perTask: empty ? null : 0.12, median: empty ? null : 0.08 },
        top: empty ? [] : [{ issueId: "id-7790", identifier: "WOR-7790", title: "Fix the flaky checkout test on CI", status: "in_progress", agent: "Engineer", usd: 1.2, calls: 64 }],
      },
      wasted: {
        failed: { usd: empty ? 0 : 0.3, calls: empty ? 0 : 6, list: empty ? [] : [{ agent: "Engineer", status: "failed", calls: 6, usd: 0.3 }] },
        cancelled: { usd: 0, count: 0, list: [] },
        looping: { threshold: 40, usd: 0, count: 0, list: [] },
      },
    },
  };
};

const top = (url: URL, empty: boolean) => {
  const agentId = url.searchParams.get("agent") ?? undefined, model = url.searchParams.get("model") ?? undefined;
  return {
    filter: { ...(agentId ? { agentId } : {}), ...(model ? { model } : {}) }, total: empty ? metrics(0, 0) : metrics(3.2, 210),
    split: empty ? [] : [{ name: "deepseek-flash", ...metrics(2.4, 180) }, { name: "gpt-luna", ...metrics(0.8, 30) }],
    runs: empty ? [] : [{ runId: "j-e101000000000001", agent: "Engineer", first: ago(300), last: ago(280), ...metrics(0.9, 52) }],
    tasks: empty ? [] : [{ issueId: "id-7790", identifier: "WOR-7790", title: "Fix the flaky checkout test on CI", agent: "Engineer", ...metrics(1.2, 64) }],
    noTask: empty ? 0 : 0.4, noRun: 0,
  };
};

const PHASES = [{ name: "build", label: "Build" }, { name: "review", label: "Review" }, { name: "merge", label: "Merge" }];
const JOURNEY = { name: "delivery", label: "Delivery", phases: PHASES };
const ITEMS = () => [
  { subject: "acme/payments#412", title: "Retry failed charges", task: "id-7790", identifier: "WOR-7790", url: "https://example.com/acme/payments/pull/412", repo: "acme/payments", number: 412, author: "Engineer", author_kind: "agent" as const, links: [], state: "merged" as const, start: ago(3000), end: ago(2400), total_s: 36_000,
    blocks: [{ phase: "build", start: ago(3000), end: ago(2800), rounds: 1, idle_s: 300, idle: { owner: 300 } }, { phase: "review", start: ago(2800), end: ago(2500), rounds: 2, idle_s: 900, idle: { checks: 900 } }, { phase: "merge", start: ago(2500), end: ago(2400), rounds: 1, idle_s: 0, idle: {} }] },
  { subject: "acme/web#88", title: "Tidy the header", task: null, identifier: null, url: "https://example.com/acme/web/pull/88", repo: "acme/web", number: 88, author: "Alex", author_kind: "owner" as const, links: [], state: "open" as const, start: ago(900), end: null, total_s: 54_000,
    blocks: [{ phase: "build", start: ago(900), end: ago(600), rounds: 1, idle_s: 0, idle: {} }, { phase: "review", start: ago(600), end: ago(0), rounds: 1, idle_s: 1200, idle: { owner: 1200 } }] },
];
const week = (value: number) => [0, 1, 2, 3].map((i) => ({ week: new Date(now - (3 - i) * 7 * DAY).toISOString().slice(0, 10), value: value + i }));
const metric = (value: number) => ({ value, previous: value + 1, weekly: week(value) });
const insights = () => ({
  phases: PHASES.map((ph, i) => ({ ...ph, n: 20 - i * 4, p50: 3600 * (i + 1), p85: 7200 * (i + 1), p95: 10_800 * (i + 1), idle_s: 1800, rounds_mean: 1.4, weekly: [0, 1, 2, 3].map((k) => ({ week: week(0)[k]!.week, p50: 3000 * (i + 1), n: 5 })) })),
  scatter: ITEMS().map((x) => ({ subject: x.subject, url: x.url, task: x.task, identifier: x.identifier, title: x.title, end: x.end ?? ago(0), total_s: x.total_s, author_kind: x.author_kind })),
  rounds: { build: { 1: 14, 2: 4 }, review: { 1: 9, 2: 7, 3: 2 }, merge: { 1: 16 } },
  rejections: [{ reason: "tests missing", n: 3 }], first_pass: week(0).map((w) => ({ week: w.week, rate: 0.7, n: 6 })),
  aging: [{ subject: "acme/web#88", url: ITEMS()[1]!.url, task: null, identifier: null, author_kind: "owner", title: "Tidy the header", phase: "review", age_s: 36_000, idle_reason: "owner" }],
  cfd: [0, 1, 2, 3, 4].map((d) => ({ day: new Date(now - (4 - d) * DAY).toISOString().slice(0, 10), counts: { build: 3, review: 2 + d, merge: 1 } })),
  funnel: [{ step: "started", label: "Started", n: 24 }, { step: "review", label: "Reviewed", n: 20 }, { step: "delivered", label: "Delivered", n: 17 }],
  cost: { per_delivered: week(0).map((w) => ({ week: w.week, usd: 0.4 })), by_agent: [{ key: "Engineer", usd: 4.4, delivered: 12 }], by_model: [{ key: "deepseek-flash", usd: 4.4, delivered: 12 }], undelivered_usd: 0.6, delivered_usd: 5.1 },
  dora5: { deploys_per_day: metric(1.2), lead_time_s: metric(40_000), change_fail_rate: metric(0.08), recovery_s: metric(3000), rework_rate: metric(0.12) },
  throughput: [0, 1, 2, 3, 4].map((d) => ({ day: new Date(now - (4 - d) * DAY).toISOString().slice(0, 10), delivered: 2 + d, started: 3 })),
  bottlenecks: [{ phase: "review", kind: "idle" as const, text: "Items wait about 20 minutes for the owner in Review." }],
});

export function insightRoute(method: string, url: URL, empty: boolean): [number, unknown] | null {
  const p = url.pathname;
  if (method !== "GET") return null;
  if (p === "/api/costs/ledger") return [200, ledger(url, empty)];
  if (p === "/api/costs/top") return [200, top(url, empty)];
  if (p === "/api/accounts/mcp-clients") return [200, { grants: [] }];
  if (p === "/api/flow/journeys") return [200, { journeys: empty ? [] : [JOURNEY] }];
  if (p === "/api/flow") {
    if (empty) return [200, { summary: null, idle: { items: [], truncated: false } }];
    return [200, {
      summary: {
        stages: PHASES.map((ph, i) => ({ ...ph, n: 20 - i * 4, work_p50: 600 * (i + 1), work_p75: 900 * (i + 1), wait_p50: 300, wait_p75: 600, waits: { owner: 900, checks: 300 } })),
        dora: { deploys_per_day: 1.2, lead_p50: 40_000, failure_rate: 0.08, restore_p50: 3000 }, churn: { rewritten_30d: 0.14, hot_lines: 120 }, fleet: { first_pass_review: 0.7, cost_per_outcome: 0.4 },
        journey: JOURNEY.name, insights: insights(),
      },
      idle: { items: [{ task: "id-7801", identifier: "WOR-7801", since: ago(300), reason: "owner", holder: null }], truncated: false },
    }];
  }
  if (p === "/api/flow/journey") return [200, empty || url.searchParams.get("name") !== JOURNEY.name ? null : { ...JOURNEY, journey: JOURNEY.name, items: ITEMS(), truncated: false }];
  if (p === "/api/flow/item") {
    const id = url.searchParams.get("id") ?? "";
    return [200, { task: id, root: id, facts: [{ type: "task.created", subject: id, at: ago(3000), actor: "Engineer" }], stages: PHASES.map((ph, i) => ({ ...ph, start: ago(3000 - i * 200), end: ago(2800 - i * 200), actor: "Engineer", task: id })), idle: [] }];
  }
  return null;
}
