// Agents › Costs (#/agents/costs): what the model calls cost, from the kernel's spend ledger. Overview (today, 7 and 30 days against the
// period before, the install's spend limits), spend over time by model, and by agent. The range is `?days=` in the address.
import { useCallback, useEffect, useRef, useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { SignInRequired } from "./kernel";
import { agentsApi, type CostLedger } from "./kernel-agents";
import { Segmented } from "./ui";
import { usdTotal as usd } from "./format";

type Period = CostLedger["overview"]["today"];
const RANGES = [["7", "7 days"], ["14", "14 days"], ["30", "30 days"]] as const;
type Range = (typeof RANGES)[number][0];
const compact = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(Math.round(n)));
const pct = (x: number) => (x > 0 && x < 0.005 ? "<1%" : `${Math.round(x * 100)}%`);
const short = (model: string) => model.replace(/^openrouter\//, "").split("/").pop()!.replace(/^~/, "");

const rangeOf = (): Range => {
  const d = new URLSearchParams(location.hash.split("?")[1] ?? "").get("days");
  return RANGES.find(([k]) => k === d)?.[0] ?? "7";
};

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
  const [range, setRange] = useState<Range>(rangeOf);
  // The ledger with the range it was read for: a range whose read failed or is under way never shows another range's figures.
  const [got, setGot] = useState<{ range: Range; d: CostLedger } | null>(null);
  const d = got?.range === range ? got.d : null;
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const n = ++latest.current;
    setLoading(true);
    try {
      const r = await agentsApi.costs(Number(range));
      if (n === latest.current) (setGot({ range, d: r }), setError(""));
    } catch (e) {
      if (n !== latest.current) return;
      if (e instanceof SignInRequired) onSignIn();
      else setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (n === latest.current) setLoading(false);
    }
  }, [range, onSignIn]);
  useEffect(() => void load(), [load]);
  const pick = (r: Range) => (setRange(r), history.replaceState(null, "", `#/agents/costs?days=${r}`));
  return (
    <main className="page wide costs-page">
      <header className="page-head cost-head-bar">
        <div className="cost-title">
          <h1>Costs</h1>
          <p className="page-sub">What each model call cost, from the ledger of every call your agents made.</p>
        </div>
        <div className="cost-controls">
          <Segmented label="Range" value={range} onChange={pick} options={RANGES} />
          <button className="btn" onClick={() => void load()} disabled={loading}>{loading ? "Refreshing…" : "Refresh"}</button>
        </div>
      </header>
      {error && <div className="offline cost-error">Couldn't load costs: {error}</div>}
      {!d ? (
        !error && <p className="cost-empty" role="status">Loading costs…</p>
      ) : (
        <div className={`cost-body${loading ? " cost-stale" : ""}`} aria-busy={loading}>
          <Overview d={d} />
          <section className="cost-card cost-chart-card" aria-labelledby="cost-time">
            <div className="cost-card-head">
              <h2 id="cost-time">Spend over time, by model</h2>
              <p className="cost-range-total"><strong>{usd(d.totals.usd)}</strong> in this range · {compact(d.totals.calls)} calls</p>
            </div>
            <TimeChart d={d} days={Number(range)} />
          </section>
          <AgentTable d={d} />
          <TaskTable d={d} />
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

/** The days the ledger covers, as YYYY-MM-DD keys (the series cuts days in the owner's timezone). */
const daysOf = (d: CostLedger, days: number) => {
  const seen = [...new Set(d.series.map((s) => s.t))].sort();
  if (!seen.length) return seen;
  // Every calendar day of the range, idle days at zero, so the bars keep their spacing. It ends at the ledger's end (or a later
  // day with spend: the series cuts days in the owner's timezone, which can be ahead of UTC).
  const last = Math.max(Date.parse(`${seen[seen.length - 1]}T00:00:00Z`), Date.parse(`${d.to.slice(0, 10)}T00:00:00Z`) || 0);
  const first = Math.min(Date.parse(`${seen[0]}T00:00:00Z`), last - (days - 1) * 86_400_000);
  return Array.from({ length: Math.round((last - first) / 86_400_000) + 1 }, (_, i) => new Date(first + i * 86_400_000).toISOString().slice(0, 10));
};
const fmtDay = (t: string) => new Date(`${t}T12:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
/** The hover card: the day, its total and each model's share, newest series on top. */
function Tip({ active, label, payload }: { active?: boolean; label?: string; payload?: { dataKey: string; value: number; color: string }[] }) {
  if (!active || !payload?.length) return null;
  const rows = [...payload].filter((p) => p.value > 0).reverse();
  return (
    <div className="cost-tip" role="status">
      <div className="cost-tip-head">{fmtDay(label ?? "")}</div>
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

function TimeChart({ d, days }: { d: CostLedger; days: number }) {
  if (!d.series.length) return <p className="cost-empty">No billed calls in this range.</p>;
  const order = d.models.map((m) => m.model);
  const colour = colourOf(order);
  const fill = (k: string) => (k === "Other" ? "var(--cost-other)" : colour(k));
  const present = new Set(d.series.map((s) => seriesKey(order, s.model)));
  const keys = [...order.slice(0, SLOTS), "Other"].filter((k) => present.has(k));
  // One row per calendar day (idle days at zero, so the bars keep their spacing), one column per model.
  const rows = daysOf(d, days).map((t) => ({ t, ...Object.fromEntries(keys.map((k) => [k, 0])) }) as { t: string } & Record<string, number>);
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
          <BarChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} title="Spend by day and model">
            <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="2 3" />
            <XAxis dataKey="t" tickFormatter={fmtDay} tickLine={false} axisLine={{ stroke: "var(--border-strong)" }} minTickGap={24} tick={{ className: "cost-tick" }} />
            <YAxis tickFormatter={tick} tickLine={false} axisLine={false} width={52} tick={{ className: "cost-tick" }} />
            <Tooltip content={<Tip />} cursor={{ className: "cost-hover-band" }} isAnimationActive={false} />
            {keys.map((k) => <Bar key={k} dataKey={k} stackId="spend" fill={fill(k)} stroke="var(--surface)" maxBarSize={28} isAnimationActive={false} />)}
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

/** An axis label: cents from $1, two significant figures under it, so neighbouring ticks stay distinct at any spend ($0.0165 and $0.022; $0.00015 and $0.0003). */
const tick = (v: number) => (v === 0 ? "$0" : v < 1 ? `$${Number(v.toPrecision(2))}` : usd(v));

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

function AgentTable({ d }: { d: CostLedger }) {
  const rows = [...d.agents].sort((a, b) => b.usd - a.usd);
  return (
    <section className="cost-card" aria-labelledby="cost-agents">
      <div className="cost-card-head">
        <h2 id="cost-agents">By agent</h2>
        <p className="muted">Each agent's spend with its main model.</p>
      </div>
      <div className="ct ct-agents" role="table" aria-label="Spend by agent">
        <div className="ct-row ct-head" role="row">
          <span role="columnheader" className="ct-name">Agent</span>
          <span role="columnheader" className="ct-usd">Spend</span>
          <span role="columnheader">Calls</span>
          <span role="columnheader" className="ct-wide">$ / call</span>
          <span role="columnheader" className="ct-usd">Today</span>
        </div>
        {!rows.length && <p className="cost-empty">No agent calls in this range.</p>}
        {rows.map((r) => (
          <div key={r.agentId} role="row" className="ct-row">
            <span role="cell" className="ct-name"><span className="ct-stack"><span className="ct-strong">{r.name}</span>{r.model && <span className="ct-sub">{short(r.model)}</span>}</span></span>
            <span role="cell" className="ct-usd">{usd(r.usd)}</span>
            <span role="cell">{compact(r.calls)}</span>
            <span role="cell" className="ct-wide">{r.calls ? `$${(r.usd / r.calls).toPrecision(2)}` : "—"}</span>
            <span role="cell" className="ct-usd">{usd(r.today)}</span>
          </div>
        ))}
      </div>
    </section>
  );
}
