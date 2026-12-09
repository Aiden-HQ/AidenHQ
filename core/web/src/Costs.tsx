// Agents › Costs (#/agents/costs): what the model calls cost, from the kernel's spend ledger. Overview (today, 7 and 30 days against the
// period before, the install's spend limits), spend over time by model (by the hour or the day), by model and by agent; picking a model
// or an agent shows where its money went (its costliest tasks and runs). The range (24 hours to a custom From and To), the grouping and
// the pick are in the address: `?range=7d&bucket=hour&agent=<id>`.
import { useCallback, useEffect, useRef, useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { SignInRequired } from "./kernel";
import { agentsApi, type CostLedger, type CostsQuery, type CostTop } from "./kernel-agents";
import { Segmented } from "./ui";
import { cap, usdTotal as usd } from "./format";

type Period = CostLedger["overview"]["today"];
const RANGES = [["24h", "24 hours"], ["7d", "7 days"], ["14d", "14 days"], ["30d", "30 days"], ["custom", "Custom"]] as const;
type Range = (typeof RANGES)[number][0];
const DAYS: Record<Exclude<Range, "custom">, number> = { "24h": 1, "7d": 7, "14d": 14, "30d": 30 };
const DAY = 86_400_000;
const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** What the address holds: the range, a custom range's UTC days (both inclusive), the series' grouping and the one agent or model picked. */
interface View { range: Range; from: string; to: string; bucket: "hour" | "day" | null; agent: string | null; model: string | null }
const compact = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(Math.round(n)));
const pct = (x: number) => (x > 0 && x < 0.005 ? "<1%" : `${Math.round(x * 100)}%`);
const short = (model: string) => model.replace(/^openrouter\//, "").split("/").pop()!.replace(/^~/, "");

function readHash(): View {
  const q = new URLSearchParams(location.hash.split("?")[1] ?? "");
  // `days=7` is how an older link names a range.
  const range = RANGES.find(([k]) => k === q.get("range"))?.[0] ?? RANGES.find(([k]) => k !== "custom" && DAYS[k] === Number(q.get("days")))?.[0] ?? "7d";
  const b = q.get("bucket");
  return { range, from: q.get("from") ?? ymd(Date.now() - 6 * DAY), to: q.get("to") ?? ymd(Date.now()), bucket: b === "hour" || b === "day" ? b : null, agent: q.get("agent"), model: q.get("model") };
}
function writeHash(v: View) {
  const q = new URLSearchParams({ range: v.range });
  if (v.range === "custom") (q.set("from", v.from), q.set("to", v.to));
  if (v.bucket) q.set("bucket", v.bucket);
  if (v.agent) q.set("agent", v.agent);
  else if (v.model) q.set("model", v.model);
  history.replaceState(null, "", `#/agents/costs?${q}`);
}
/** The window the kernel is asked for; a custom range is whole UTC days, its end cut to now by the kernel. */
const queryOf = (v: View): CostsQuery | null => {
  const bucket = v.bucket ? { bucket: v.bucket } : {};
  if (v.range !== "custom") return { days: DAYS[v.range], ...bucket };
  const from = Date.parse(`${v.from}T00:00:00Z`);
  const to = Date.parse(`${v.to}T00:00:00Z`) + DAY;
  return Number.isFinite(from) && Number.isFinite(to) && to > from ? { from: new Date(from).toISOString(), to: new Date(to).toISOString(), ...bucket } : null;
};
/** The span an hourly series can cover, and the longest a range reaches back (the days spend is kept). */
const HOURLY_MAX = 7 * DAY;
const KEPT_DAYS = 62;

/** Up or down against the period before, as words: costs going up are worth a look, not an alarm. */
function Delta({ cur, prev, vs }: { cur: number; prev: number | null; vs: string }) {
  if (prev == null) return <span className="cost-delta">Nothing earlier to compare</span>;
  if (prev === 0) return <span className="cost-delta">{cur > 0 ? `Nothing ${vs}` : `Same as ${vs}`}</span>;
  const d = (cur - prev) / prev;
  if (Math.abs(d) < 0.005) return <span className="cost-delta">Same as {vs}</span>;
  return (
    <span className={`cost-delta ${d > 0 ? "up" : "down"}`} title={`${usd(prev)} ${vs}`}>
      <span aria-hidden>{d > 0 ? "▲" : "▼"}</span> {pct(Math.abs(d))} {d > 0 ? "more" : "less"} than {vs}
    </span>
  );
}

// Categorical slots in fixed order: a model's slot is its rank by spend in the range. Past six, models fold into Other.
const SLOTS = 6;
const colourOf = (order: string[]) => (model: string) => (order.indexOf(model) >= 0 && order.indexOf(model) < SLOTS ? `var(--cost-s${order.indexOf(model) + 1})` : "var(--cost-other)");
const seriesKey = (order: string[], model: string) => (order.indexOf(model) >= 0 && order.indexOf(model) < SLOTS ? model : "Other");

export function CostsView({ onSignIn }: { onSignIn: () => void }) {
  const [view, setView] = useState<View>(readHash);
  const set = (patch: Partial<View>) => setView((v) => { const next = { ...v, ...patch }; writeHash(next); return next; });
  // Back from a run page (or a pasted link) lands here with the state in the address.
  useEffect(() => {
    const on = () => location.hash.startsWith("#/agents/costs") && setView(readHash());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  // A custom range that isn't one (a date that isn't a day, From after To) asks nothing and says so.
  const query = queryOf(view);
  const key = JSON.stringify(query);
  // The ledger with the window it was read for: a window whose read failed or is under way never shows another's figures.
  const [got, setGot] = useState<{ key: string; d: CostLedger } | null>(null);
  const d = got?.key === key ? got.d : null;
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const q = JSON.parse(key) as CostsQuery | null;
    const n = ++latest.current;
    if (!q) return void (setLoading(false), setError(""));
    setLoading(true);
    try {
      const r = await agentsApi.costs(q);
      if (n === latest.current) (setGot({ key, d: r }), setError(""));
    } catch (e) {
      if (n !== latest.current) return;
      if (e instanceof SignInRequired) onSignIn();
      else setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (n === latest.current) setLoading(false);
    }
  }, [key, onSignIn]);
  useEffect(() => void load(), [load]);
  const span = d ? Date.parse(d.to) - Date.parse(d.from) : 0;
  const drill = useRef<HTMLElement>(null);
  const focus = view.agent ? { agent: view.agent } : view.model ? { model: view.model } : null;
  const open = (patch: { agent?: string; model?: string }) => {
    set({ agent: patch.agent ?? null, model: patch.model ?? null });
    requestAnimationFrame(() => drill.current?.scrollIntoView?.({ behavior: matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" }));
  };
  const subtitle = (view.range === "custom" ? "UTC days, both inclusive. " : "") + "What each model call cost, from the ledger of every call your agents made.";
  return (
    <main className="page wide costs-page">
      <header className="page-head cost-head-bar">
        <div className="cost-title">
          <h1>Costs</h1>
          <p className="page-sub">{subtitle}</p>
        </div>
        <div className="cost-controls">
          <Segmented label="Range" value={view.range} onChange={(range) => set({ range, bucket: null })} options={RANGES} />
          {view.range === "custom" && (
            <div className="cost-dates">
              <input aria-label="From (UTC)" type="date" value={view.from} max={view.to} min={ymd(Date.now() - (KEPT_DAYS - 1) * DAY)} onChange={(e) => e.target.value && set({ from: e.target.value })} />
              <span aria-hidden>to</span>
              <input aria-label="To (UTC, inclusive)" type="date" value={view.to} min={view.from} max={ymd(Date.now())} onChange={(e) => e.target.value && set({ to: e.target.value })} />
            </div>
          )}
          <Segmented label="Group by" value={d?.bucket ?? "day"} onChange={(bucket) => set({ bucket })} options={[["hour", "By hour"], ["day", "By day"]]} disabled={span > HOURLY_MAX} />
          <button className="btn" onClick={() => void load()} disabled={loading}>{loading ? "Refreshing…" : "Refresh"}</button>
        </div>
      </header>
      {!query && <div className="offline cost-error" role="alert">Pick a From day that is not after the To day.</div>}
      {error && <div className="offline cost-error">Couldn't load costs: {error}</div>}
      {!d ? (
        query && !error && <p className="cost-empty" role="status">Loading costs…</p>
      ) : (
        <div className={`cost-body${loading ? " cost-stale" : ""}`} aria-busy={loading}>
          <Overview d={d} />
          <section className="cost-card cost-chart-card" aria-labelledby="cost-time">
            <div className="cost-card-head">
              <h2 id="cost-time">Spend over time, by model</h2>
              <p className="cost-range-total"><strong>{usd(d.totals.usd)}</strong> in this range · {compact(d.totals.calls)} calls</p>
            </div>
            <TimeChart d={d} />
            <ModelTable d={d} focus={view.model} onOpen={(model) => open({ model })} />
          </section>
          <AgentTable d={d} focus={view.agent} onOpen={(agent) => open({ agent })} />
          <TaskTable d={d} />
          <FeatureTable d={d} />
          <section ref={drill} className="cost-drill-anchor">
            {focus && <Drill key={JSON.stringify([focus, d.from, d.to])} query={{ from: d.from, to: d.to }} focus={focus} label={view.agent ? (d.agents.find((a) => a.agentId === view.agent)?.name ?? "This agent") : short(view.model!)} onClose={() => set({ agent: null, model: null })} onSignIn={onSignIn} />}
          </section>
        </div>
      )}
    </main>
  );
}

function Overview({ d }: { d: CostLedger }) {
  const o = d.overview;
  const tiles: [string, Period, string][] = [
    ["Today so far", o.today, "yesterday"],
    ["Last 7 days", o.week, "the 7 before"],
    ["Last 30 days", o.month, "the 30 before"],
  ];
  return (
    <section className="cost-overview" aria-label="Overview">
      {tiles.map(([label, p, vs]) => (
        <div key={label} className="cost-tile">
          <span className="cost-tile-label">{label}</span>
          <span className="cost-tile-value">{usd(p.usd)}</span>
          <Delta cur={p.usd} prev={p.prev} vs={vs} />
        </div>
      ))}
      <div className="cost-tile cost-limits">
        <span className="cost-tile-label">Spend limits</span>
        {o.limits ? (
          <>
            <Meter label="Today" used={o.limits.day.spent} cap={o.limits.day.cap} />
            <Meter label="This month" used={o.limits.month.spent} cap={o.limits.month.cap} />
            <span className="cost-tile-note">Model calls stop at a limit. You change the limits in Settings, under Agents, Spend.</span>
          </>
        ) : (
          <span className="cost-tile-note">No spend limits are set.</span>
        )}
      </div>
    </section>
  );
}

/** Spend against a limit: the fill turns amber past 70% and red past 90%. */
function Meter({ label, used, cap }: { label: string; used: number; cap: number }) {
  const share = cap > 0 ? Math.min(1, used / cap) : 0;
  const level = share >= 0.9 ? "bad" : share >= 0.7 ? "warn" : "ok";
  return (
    <div className="cost-meter">
      <div className="cost-meter-text">
        <span className="cost-meter-label">{label}</span>
        <span className="cost-meter-value">{usd(used)} <span className="muted">of {usd(cap)}</span></span>
      </div>
      <div className={`cost-meter-track ${level}`} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={cap} aria-valuenow={Math.round(used * 100) / 100} aria-valuetext={`${usd(used)} of ${usd(cap)}`}>
        <div style={{ width: `${Math.max(share > 0 ? 2 : 0, share * 100)}%` }} />
      </div>
    </div>
  );
}

/** Every slot of the window as the series keys it (a day, `YYYY-MM-DD`; an hour, the UTC instant it starts), idle ones too, so the bars keep their spacing. */
const slotsOf = (d: CostLedger): string[] => {
  const hour = d.bucket === "hour";
  const at = (k: string) => Date.parse(hour ? k : `${k}T00:00:00Z`);
  const step = hour ? 3_600_000 : DAY;
  const last = Math.max(at(d.span.to), ...d.series.map((s) => at(s.t)));
  return Array.from({ length: Math.max(1, Math.round((last - at(d.span.from)) / step) + 1) }, (_, i) => new Date(at(d.span.from) + i * step).toISOString().slice(0, hour ? 19 : 10) + (hour ? "Z" : ""));
};
/** A slot's label: an hour on the owner's clock, a day as its date. */
const fmtDay = (t: string, zone = "UTC") => (t.length > 10 ? new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: zone }) : new Date(`${t}T12:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" }));
/** The hover card: the day, its total and each model's share, newest series on top. */
function Tip({ active, label, payload, zone }: { active?: boolean; label?: string; payload?: { dataKey: string; value: number; color: string }[]; zone: string }) {
  if (!active || !payload?.length) return null;
  const rows = [...payload].filter((p) => p.value > 0).reverse();
  return (
    <div className="cost-tip" role="status">
      <div className="cost-tip-head">{fmtDay(label ?? "", zone)}</div>
      <div className="cost-tip-total"><strong>{usd(rows.reduce((n, p) => n + p.value, 0))}</strong> total</div>
      {rows.map((p) => (
        <div key={p.dataKey} className="cost-tip-row">
          <span className="cost-tip-key" style={{ background: p.color }} />
          <strong>{usd(p.value)}</strong>
          <span className="muted">{p.dataKey === "Other" ? "Other models" : short(p.dataKey)}</span>
        </div>
      ))}
    </div>
  );
}

function TimeChart({ d }: { d: CostLedger }) {
  if (!d.series.length) return <p className="cost-empty">No billed calls in this range.</p>;
  const order = d.models.map((m) => m.model);
  const colour = colourOf(order);
  const fill = (k: string) => (k === "Other" ? "var(--cost-other)" : colour(k));
  const present = new Set(d.series.map((s) => seriesKey(order, s.model)));
  const keys = [...order.slice(0, SLOTS), "Other"].filter((k) => present.has(k));
  // One row per slot (idle ones at zero, so the bars keep their spacing), one column per model.
  const rows = slotsOf(d).map((t) => ({ t, ...Object.fromEntries(keys.map((k) => [k, 0])) }) as { t: string } & Record<string, number>);
  const at = new Map(rows.map((r) => [r.t, r]));
  for (const s of d.series) {
    const r = at.get(s.t);
    if (r) r[seriesKey(order, s.model)]! += s.usd;
  }
  return (
    <div className="cost-chart">
      <ul className="cost-legend" aria-label="Models">
        {keys.map((k) => (
          <li key={k}><span className="cost-swatch" style={{ background: fill(k) }} />{k === "Other" ? "Other models" : short(k)}</li>
        ))}
      </ul>
      <div>
        <ResponsiveContainer width="100%" height={220} minWidth={280}>
          <BarChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} title={`Spend by ${d.bucket} and model`}>
            <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="2 3" />
            <XAxis dataKey="t" tickFormatter={(t: string) => fmtDay(t, d.zone)} tickLine={false} axisLine={{ stroke: "var(--border-strong)" }} minTickGap={24} tick={{ className: "cost-tick" }} />
            <YAxis tickFormatter={tick} tickLine={false} axisLine={false} width={52} tick={{ className: "cost-tick" }} />
            <Tooltip content={<Tip zone={d.zone} />} cursor={{ className: "cost-hover-band" }} isAnimationActive={false} />
            {keys.map((k) => <Bar key={k} dataKey={k} stackId="spend" fill={fill(k)} stroke="var(--surface)" maxBarSize={28} isAnimationActive={false} />)}
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

/** An axis label: cents from $1, two significant figures under it, so neighbouring ticks stay distinct at any spend ($0.0165 and $0.022; $0.00015 and $0.0003). */
const tick = (v: number) => (v === 0 ? "$0" : v < 1 ? `$${Number(v.toPrecision(2))}` : usd(v));

/** Which part of AidenHQ spent the money: the agents themselves, the reviewers, search and the rest (the spend row's component). */
function FeatureTable({ d }: { d: CostLedger }) {
  const total = d.totals.usd;
  return (
    <section className="cost-card" aria-labelledby="cost-features">
      <div className="cost-card-head">
        <h2 id="cost-features">Features</h2>
        <p className="muted">Which part of AidenHQ made the calls: your agents, the reviewers and the rest.</p>
      </div>
      <div className="ct ct-features" role="table" aria-label="Spend by feature">
        <div className="ct-row ct-head" role="row">
          <span role="columnheader" className="ct-name">Feature</span>
          <span role="columnheader" className="ct-usd">Spend</span>
          <span role="columnheader">Share</span>
          <span role="columnheader">Calls</span>
        </div>
        {!d.features.length && <p className="cost-empty">No spend in this range.</p>}
        {d.features.map((r) => (
          <div key={r.feature} role="row" className="ct-row">
            <span role="cell" className="ct-name"><span className="ct-strong">{cap(r.feature.replace(/[-_]/g, " "))}</span></span>
            <span role="cell" className="ct-usd">{usd(r.usd)}</span>
            <span role="cell">{total ? pct(r.usd / total) : "—"}</span>
            <span role="cell">{compact(r.calls)}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function TaskTable({ d }: { d: CostLedger }) {
  return (
    <section className="cost-card" aria-labelledby="cost-tasks">
      <div className="cost-card-head">
        <h2 id="cost-tasks">Costliest tasks</h2>
        <p className="muted">The tasks that spent the most in this range.</p>
      </div>
      <div className="ct ct-tasks" role="table" aria-label="Costliest tasks">
        <div className="ct-row ct-head" role="row">
          <span role="columnheader" className="ct-name">Task</span>
          <span role="columnheader" className="ct-usd">Spend</span>
          <span role="columnheader">Calls</span>
          <span role="columnheader" className="ct-wide">$ / call</span>
        </div>
        {!d.tasks.length && <p className="cost-empty">No task spend in this range.</p>}
        {d.tasks.map((r) => (
          <div key={r.task.id} role="row" className="ct-row">
            <span role="cell" className="ct-name"><span className="ct-stack"><a className="ct-strong" href={`#/t/${r.task.id}`}>{r.task.title}</a><span className="ct-sub">{r.task.identifier}</span></span></span>
            <span role="cell" className="ct-usd">{usd(r.usd)}</span>
            <span role="cell">{compact(r.calls)}</span>
            <span role="cell" className="ct-wide">{r.calls ? `$${(r.usd / r.calls).toPrecision(2)}` : "—"}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

type Sort<K extends string> = { key: K; desc: boolean };
/** A table's sort: the first press on a column sorts it high to low (a name low to high), a second reverses it. */
function useSort<K extends string>(init: K, text: readonly K[] = []): [Sort<K>, (k: K) => void] {
  const [sort, set] = useState<Sort<K>>({ key: init, desc: true });
  return [sort, (k) => set((s) => (s.key === k ? { key: k, desc: !s.desc } : { key: k, desc: !text.includes(k) }))];
}
const sorted = <T, K extends string>(rows: T[], sort: Sort<K>, by: Record<K, (r: T) => number | string>) =>
  [...rows].sort((a, b) => {
    const x = by[sort.key](a);
    const y = by[sort.key](b);
    const c = typeof x === "string" || typeof y === "string" ? String(x).localeCompare(String(y)) : x - y;
    return sort.desc ? -c : c;
  });
function Head<K extends string>({ k, sort, onSort, className, title, children }: { k: K; sort: Sort<K>; onSort: (k: K) => void; className?: string; title?: string; children: React.ReactNode }) {
  return (
    <span role="columnheader" className={className} title={title} aria-sort={sort.key === k ? (sort.desc ? "descending" : "ascending") : "none"}>
      <button type="button" className="ct-sort" onClick={() => onSort(k)}>{children}{sort.key === k && <span aria-hidden> {sort.desc ? "▾" : "▴"}</span>}</button>
    </span>
  );
}

const cacheHit = (m: { input: number; cached: number }) => (m.input + m.cached ? m.cached / (m.input + m.cached) : null);

/** Each model's spend in the window, in the colour the chart gives it; picking one shows where its money went. */
type ModelSort = "model" | "usd" | "calls" | "input" | "cached" | "output" | "hit";
type AgentSort = "agent" | "usd" | "calls" | "per" | "today";

function ModelTable({ d, focus, onOpen }: { d: CostLedger; focus: string | null; onOpen: (model: string) => void }) {
  // The colours follow spend, whatever the table's order.
  const order = d.models.map((m) => m.model);
  const colour = colourOf(order);
  const total = d.totals.usd;
  const [sort, onSort] = useSort<ModelSort>("usd", ["model"]);
  const rows = sorted(d.models, sort, { model: (r) => short(r.model), usd: (r) => r.usd, calls: (r) => r.calls, input: (r) => r.input, cached: (r) => r.cached, output: (r) => r.output, hit: (r) => cacheHit(r) ?? -1 });
  return (
    <div className="ct ct-models" role="table" aria-label="Spend by model">
      <div className="ct-row ct-head" role="row">
        <Head k="model" sort={sort} onSort={onSort} className="ct-name">Model</Head>
        <Head k="usd" sort={sort} onSort={onSort} className="ct-usd">Spend</Head>
        <span role="columnheader">Share</span>
        <Head k="calls" sort={sort} onSort={onSort}>Calls</Head>
        <Head k="input" sort={sort} onSort={onSort} className="ct-wide" title="Uncached input tokens">Input</Head>
        <Head k="cached" sort={sort} onSort={onSort} className="ct-wide" title="Input tokens read from the cache">Cached</Head>
        <Head k="output" sort={sort} onSort={onSort} className="ct-wide" title="Output tokens, reasoning included">Output</Head>
        <Head k="hit" sort={sort} onSort={onSort} title="Cached input over all input">Cache hit</Head>
      </div>
      {rows.map((r) => {
        const hit = cacheHit(r);
        return (
          <button key={r.model} type="button" role="row" className={`ct-row ct-click${focus === r.model ? " on" : ""}`} onClick={() => onOpen(r.model)} aria-label={`${short(r.model)}: ${usd(r.usd)}; show where it went`}>
            <span role="cell" className="ct-name"><span className="cost-swatch" style={{ background: colour(r.model) }} /><span className="ct-strong" title={r.model}>{short(r.model)}</span></span>
            <span role="cell" className="ct-usd">{usd(r.usd)}</span>
            <span role="cell">{total ? pct(r.usd / total) : "—"}</span>
            <span role="cell">{compact(r.calls)}</span>
            <span role="cell" className="ct-wide">{compact(r.input)}</span>
            <span role="cell" className="ct-wide">{compact(r.cached)}</span>
            <span role="cell" className="ct-wide">{compact(r.output)}</span>
            <span role="cell">{hit == null ? "—" : pct(hit)}</span>
          </button>
        );
      })}
    </div>
  );
}

function AgentTable({ d, focus, onOpen }: { d: CostLedger; focus: string | null; onOpen: (agent: string) => void }) {
  const [sort, onSort] = useSort<AgentSort>("usd", ["agent"]);
  const rows = sorted(d.agents, sort, { agent: (r) => r.name, usd: (r) => r.usd, calls: (r) => r.calls, per: (r) => (r.calls ? r.usd / r.calls : 0), today: (r) => r.today });
  return (
    <section className="cost-card" aria-labelledby="cost-agents">
      <div className="cost-card-head">
        <h2 id="cost-agents">By agent</h2>
        <p className="muted">Each agent's spend with its main model. Pick one for its top runs and tasks.</p>
      </div>
      <div className="ct ct-agents" role="table" aria-label="Spend by agent">
        <div className="ct-row ct-head" role="row">
          <Head k="agent" sort={sort} onSort={onSort} className="ct-name">Agent</Head>
          <Head k="usd" sort={sort} onSort={onSort} className="ct-usd">Spend</Head>
          <Head k="calls" sort={sort} onSort={onSort}>Calls</Head>
          <Head k="per" sort={sort} onSort={onSort} className="ct-wide">$ / call</Head>
          <Head k="today" sort={sort} onSort={onSort} className="ct-usd">Today</Head>
        </div>
        {!rows.length && <p className="cost-empty">No agent calls in this range.</p>}
        {rows.map((r) => (
          <button key={r.agentId} type="button" role="row" className={`ct-row ct-click${focus === r.agentId ? " on" : ""}`} onClick={() => onOpen(r.agentId)} aria-label={`${r.name}: ${usd(r.usd)}; show its top runs and tasks`}>
            <span role="cell" className="ct-name"><span className="ct-stack"><span className="ct-strong">{r.name}</span>{r.model && <span className="ct-sub">{short(r.model)}</span>}</span></span>
            <span role="cell" className="ct-usd">{usd(r.usd)}</span>
            <span role="cell">{compact(r.calls)}</span>
            <span role="cell" className="ct-wide">{r.calls ? `$${(r.usd / r.calls).toPrecision(2)}` : "—"}</span>
            <span role="cell" className="ct-usd">{usd(r.today)}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** Where one agent's or one model's money went in the window: split by model or agent, its costliest tasks and runs. */
function Drill({ query, focus, label, onClose, onSignIn }: { query: CostsQuery; focus: { agent: string } | { model: string }; label: string; onClose: () => void; onSignIn: () => void }) {
  const [top, setTop] = useState<CostTop | null>(null);
  const [error, setError] = useState("");
  const key = JSON.stringify([query, focus]);
  useEffect(() => {
    let live = true;
    setError("");
    agentsApi.costsTop(query, focus).then(
      (r) => live && setTop(r),
      (e: unknown) => live && (e instanceof SignInRequired ? onSignIn() : setError(e instanceof Error ? e.message : String(e))),
    );
    return () => void (live = false);
  }, [key]);
  const byModel = "model" in focus;
  const tokens = top ? top.total.input + top.total.cached + top.total.output : 0;
  const hit = top ? cacheHit(top.total) : null;
  return (
    <div className="cost-card cost-drill">
      <div className="cost-card-head">
        <h2>{label}: where the money went</h2>
        {top && <p className="muted">{usd(top.total.usd)} over {compact(top.total.calls)} calls · {compact(tokens)} tokens{hit != null && ` · ${pct(hit)} cache hit`}</p>}
        <button type="button" className="btn cost-close" onClick={onClose}>Close</button>
      </div>
      {error && <p className="ct-bad">Couldn't load: {error}</p>}
      {!top ? (
        !error && <p className="cost-empty" role="status">Loading…</p>
      ) : (
        <div className="cost-drill-grid">
          <div>
            <h3>{byModel ? "By agent" : "By model"}</h3>
            <ul className="cost-kinds">
              {top.split.map((s) => (
                <li key={s.key}>
                  <div className="cost-kind-text">
                    <span className="ct-strong">{byModel ? s.name : short(s.name)}</span>
                    <span><strong>{usd(s.usd)}</strong> <span className="muted">· {compact(s.calls)} calls</span></span>
                  </div>
                  <div className="cost-kind-bar" aria-hidden><span style={{ width: `${top.total.usd ? (s.usd / top.total.usd) * 100 : 0}%` }} /></div>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h3>Top tasks</h3>
            <ol className="cost-top">
              {top.tasks.map((t) => (
                <li key={t.task.id}>
                  <a href={`#/t/${encodeURIComponent(t.task.identifier)}`} className="cost-top-name"><span className="cost-top-id">{t.task.identifier}</span>{t.task.title}</a>
                  <span className="cost-top-meta"><strong>{usd(t.usd)}</strong> · {compact(t.calls)} calls{byModel && t.agent ? ` · ${t.agent}` : ""}</span>
                </li>
              ))}
              {!top.tasks.length && <li className="muted">No calls tied to a task.</li>}
            </ol>
            {top.noTask >= 0.01 && <p className="cost-foot">{usd(top.noTask)} of it came from calls that name no task.</p>}
          </div>
          <div>
            <h3>Top runs</h3>
            <ol className="cost-top">
              {top.runs.map((r) => (
                <li key={r.run}>
                  <a href={`#/r/${r.run}`} className="cost-top-name">Run on {when(r.first)}{byModel && r.agent ? ` · ${r.agent}` : ""}</a>
                  <span className="cost-top-meta"><strong>{usd(r.usd)}</strong> · {compact(r.calls)} calls</span>
                </li>
              ))}
              {!top.runs.length && <li className="muted">No calls tied to a run.</li>}
            </ol>
          </div>
        </div>
      )}
    </div>
  );
}
