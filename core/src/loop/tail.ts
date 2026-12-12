import { z } from "zod";
import { append } from "../events/index.ts";
import { DIRECT_TOOLS, inputSchema, modelToolName, TOOL_RESULT_MAX, type WorkspaceId } from "../kinds/index.ts";
import { grantOnly } from "../sandbox/index.ts";
import type { Tx } from "../store/index.ts";
import { LEGACY_TOOLS } from "../tool-rows/index.ts";
import { cap, fence, head } from "./fence.ts";
import { oneLine, type ToolView } from "./render.ts";

// The hybrid tool offering (legacy Code Mode V1's surface as tools of the run): a run lists its DIRECT_TOOLS most used tools
// and reaches the rest, its tail, by name through three tools of its own. A tail call is the same call as a listed one
// (codex-tools.ts resolves it to the real tool before anything else sees it), so grants, fencing, approvals and the write
// gates hold whichever way it came.

/** The tail tools, on connection `core` (offered only when a run has a tail; never on the core tool registry). */
const TAIL_CALL = "tool_call";
const TAIL_FIND = "tool_find";
const TAIL_SCHEMA = "tool_schema";
const TAIL_NAMES: ReadonlySet<string> = new Set([TAIL_CALL, TAIL_FIND, TAIL_SCHEMA]);
/** How many days of calls rank a run's tools: the ones before the run's own UTC day, so a day's runs share one split. */
export const RANK_DAYS = 30;
const DAY_MS = 86_400_000;
const FIND_MAX = 8;

const TailCall = z.object({ connection: z.string().min(1).max(100), tool: z.string().min(1).max(100), args: z.record(z.string(), z.unknown()).optional() });
const TailFind = z.object({ query: z.string().min(1).max(200) });
const TailSchema = z.object({ connection: z.string().min(1).max(100), tool: z.string().min(1).max(100) });

const view = (tool: string, description: string, schema: z.ZodType): ToolView => ({ name: modelToolName("core", tool), connection: "core", tool, description, parameters: inputSchema(schema), access: "read", fenced: false });
/** The tail tools as a run lists them. */
export const TAIL_TOOLS: readonly ToolView[] = [
  view(TAIL_CALL, "Run one of your tools that is not in this list (\"More tools\" in your instructions names them): its `connection`, its `tool` name and its arguments as `args`. The same grants, review and gates as a listed tool; core__tool_schema gives its arguments.", TailCall),
  view(TAIL_FIND, "Search all your tools by words (`query`): each match's connection, name, access and what it does. Your list and \"More tools\" in your instructions already name every tool you have (unless that list ends \"and N more\"), so a tool named in neither is one you do not have.", TailFind),
  view(TAIL_SCHEMA, "A tool's full description and the input schema of its arguments, by `connection` and `tool`.", TailSchema),
];
/** A legacy tool's successors as a sentence (empty when the name is not a legacy tool). */
export const legacyHint = (tool: string): string => {
  const to = Object.hasOwn(LEGACY_TOOLS, tool.toLowerCase()) ? LEGACY_TOOLS[tool.toLowerCase()] : undefined;
  return to ? ` \`${tool}\` is now ${to.map((t) => `core ${t}`).join(" or ")}.` : "";
};
/** A tool name as sorted word tokens, a connection prefix (`grading__`) dropped: `task_get` and `get_task` read alike. */
const tokensOf = (tool: string) => [...new Set(tool.toLowerCase().replace(/^.*__/, "").split(/[^a-z0-9]+/).filter(Boolean))].sort();

/**
 * Where an unknown tool's name points: the same tool on another connection the run holds; else one it holds no grant for (a grant
 * gap, named so the Steward can act); else its nearest tools by shared name words, at most 3. Empty when nothing is close.
 */
export async function didYouMean(pool: { query: (sql: string, args: unknown[]) => Promise<{ rows: unknown[] }> }, ws: string, agent: string, offered: readonly ToolView[], tool: string, untrusted: boolean): Promise<string> {
  const want = tokensOf(tool);
  if (!want.length) return "";
  const same = (t: { tool: string }) => tokensOf(t.tool).join(" ") === want.join(" ");
  const mine = offered.filter((t) => !isTail(t));
  const held = mine.filter(same);
  const said = tool.slice(0, 80);
  if (held.length) return ` \`${said}\` is on ${held.slice(0, 3).map((t) => `${t.connection} ${t.tool}`).join(" or ")}.`;
  // A grant gap names a connection: an untrusted session sees only the core's tools, never another connection's name (ADR 0022).
  const gap = untrusted ? [] : z.array(z.object({ connection: z.string(), tool: z.string() })).parse((await pool.query("select t.connection, t.tool from core.tools t where t.workspace_id = $1 and not exists (select 1 from core.grants g where g.workspace_id = t.workspace_id and g.agent_id = $2 and g.connection = t.connection and g.tool = t.tool)", [ws, agent])).rows).filter((t) => same(t) && !isTail(t));
  if (gap.length) return ` \`${gap[0]?.tool}\` exists on ${gap.slice(0, 3).map((t) => t.connection).join(" or ")} but your grants do not include it: a grant gap for the Steward, not a tool you can reach.`;
  const near = mine
    .map((t) => { const has = new Set(tokensOf(t.tool)); const n = want.filter((w) => has.has(w)).length; return { t, score: n / (want.length + has.size - n) }; })
    .filter((h) => h.score >= 0.3)
    .sort((a, b) => b.score - a.score || (key(a.t) < key(b.t) ? -1 : 1))
    .slice(0, 3);
  return near.length ? ` Closest of yours: ${near.map((h) => `${h.t.connection} ${h.t.tool}`).join(", ")}.` : "";
}
const isTail = (t: Pick<ToolView, "connection" | "tool">) => t.connection === "core" && TAIL_NAMES.has(t.tool);

/** A day as `YYYY-MM-DD` (UTC). */
export const dayOf = (at: Date) => at.toISOString().slice(0, 10);
const key = (t: Pick<ToolView, "connection" | "tool">) => `${t.connection}.${t.tool}`;

/** Each tool's calls in the RANK_DAYS before `at`'s UTC day, the agent's own and the fleet's, by `<connection>.<tool>`. */
export async function toolUse(tx: Tx, ws: string, agent: string, at: Date): Promise<Map<string, { own: number; fleet: number }>> {
  const today = dayOf(at);
  const { rows } = await tx.query(
    `select connection, tool, coalesce(sum(calls) filter (where agent_id = $2), 0)::int as own, sum(calls)::int as fleet from core.tool_use
     where workspace_id = $1 and day >= $3::date and day < $4::date group by connection, tool`,
    [ws, agent, dayOf(new Date(Date.parse(`${today}T00:00:00Z`) - RANK_DAYS * DAY_MS)), today],
  );
  return new Map(rows.map((r) => { const u = z.object({ connection: z.string(), tool: z.string(), own: z.number(), fleet: z.number() }).parse(r); return [`${u.connection}.${u.tool}`, { own: u.own, fleet: u.fleet }]; }));
}

/**
 * The offered tools a run reaches through its tail (by `<connection>.<tool>`). Every core tool is listed. Connection tools fill
 * what DIRECT_TOOLS leaves (less the tail tools' own slots when some are left over), ranked by the agent's own calls, then the
 * fleet's, then whether its definition names the tool, then by name. A grant-only tool (`code.code_session`) is never listed, so it takes no
 * slot; a connection down now takes none either (its tools are left out of every read while it is, and reachable by name once back).
 */
export async function tailOf(tools: readonly ToolView[], use: () => Promise<ReadonlyMap<string, { own: number; fleet: number }>>, declared: ReadonlySet<string>, offline: ReadonlySet<string>): Promise<Set<string>> {
  const down = tools.filter((t) => offline.has(t.connection)).map(key);
  const live = tools.filter((t) => !grantOnly(t) && !offline.has(t.connection));
  const core = live.filter((t) => t.connection === "core").length;
  const ranked = live.filter((t) => t.connection !== "core");
  // With any tail (a down connection's tools included), the tail tools take their slots.
  const room = Math.max(0, (down.length || core + ranked.length > DIRECT_TOOLS ? DIRECT_TOOLS - TAIL_TOOLS.length : DIRECT_TOOLS) - core);
  if (ranked.length <= room) return new Set(down);
  const counts = await use();
  const u = (t: ToolView) => counts.get(key(t)) ?? { own: 0, fleet: 0 };
  const order = [...ranked].sort((a, b) => u(b).own - u(a).own || u(b).fleet - u(a).fleet || Number(declared.has(key(b))) - Number(declared.has(key(a))) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return new Set([...down, ...order.slice(room).map(key)]);
}

/**
 * The offered tools the agent's own words name (`<connection>.<tool>` keys): its instructions (prompts, handbook, rules) write a tool
 * as `` `tool` ``, `connection__tool` or `connection.tool`. With the tools its manifest grants by name, the ranking's fallback before
 * any calls are counted (a new install, a new agent).
 */
export function namedIn(text: string, tools: readonly ToolView[]): Set<string> {
  return new Set(tools.filter((t) => text.includes(`\`${t.tool}\``) || text.includes(t.name) || text.includes(`${t.connection}.${t.tool}`)).map(key));
}

/** A tail tool's call: `call`, the real tool and its arguments; `answer`, find's or schema's reply; undefined: not a tail tool. */
export function tailCall(offered: readonly ToolView[], listed: ReadonlySet<string>, name: string, args: Record<string, unknown>): { call: { view: ToolView | undefined; connection: string; tool: string; args: Record<string, unknown> } } | { answer: { text: string; isError: boolean }; miss?: string } | undefined {
  const t = TAIL_TOOLS.find((x) => x.name === name);
  // Answered whenever asked (they reach only the run's own tools): a run whose tail went offline still reads back its retries.
  if (!t) return undefined;
  const bad = (e: z.ZodError) => ({ answer: { text: `error: schema: ${z.prettifyError(e).slice(0, 600)}`, isError: true } });
  if (t.tool === TAIL_CALL) {
    const p = TailCall.safeParse(args);
    if (!p.success) return bad(p.error);
    const view = offered.find((x) => x.connection === p.data.connection && x.tool === p.data.tool && !isTail(x));
    return { call: { view, connection: p.data.connection, tool: p.data.tool, args: p.data.args ?? {} } };
  }
  if (t.tool === TAIL_SCHEMA) {
    const p = TailSchema.safeParse(args);
    if (!p.success) return bad(p.error);
    const x = offered.find((o) => o.connection === p.data.connection && o.tool === p.data.tool);
    if (!x) return { answer: { text: `error: unknown_tool: you have no tool ${head(p.data.tool, 80)} on ${head(p.data.connection, 80)}; core__tool_find searches your tools.${legacyHint(p.data.tool)}`, isError: true } };
    return { answer: { text: fence(cap(`${x.connection} ${x.tool} (${x.access})\n${x.description}\narguments: ${JSON.stringify(x.parameters)}`, TOOL_RESULT_MAX), `${x.connection}.${x.tool}`), isError: false } };
  }
  const p = TailFind.safeParse(args);
  if (!p.success) return bad(p.error);
  const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1));
  const q = [...words(p.data.query)];
  // A legacy tool's name in the query (old task text and memory still use them) first gets its successors, when the run has them.
  const named = [...new Set((p.data.query.toLowerCase().match(/[a-z][a-z0-9_]*/g) ?? []).map((w) => w.replace(/^.*__/, "")))].filter((w) => Object.hasOwn(LEGACY_TOOLS, w));
  const successors = named.flatMap((w) => (LEGACY_TOOLS[w] ?? []).map((t) => offered.find((x) => x.connection === "core" && x.tool === t && !isTail(x)))).filter((x): x is ToolView => x !== undefined);
  const hits = offered
    .filter((x) => !isTail(x) && !successors.includes(x))
    .map((x) => {
      const has = words(`${x.connection} ${x.tool.replace(/_/g, " ")} ${x.tool} ${x.description}`);
      return { x, n: q.filter((w) => has.has(w)).length };
    })
    .filter((h) => h.n > 0)
    .sort((a, b) => b.n - a.n || (key(a.x) < key(b.x) ? -1 : 1))
    .map((h) => h.x);
  const found = [...new Set(successors), ...hits].slice(0, FIND_MAX);
  if (!found.length) return { answer: { text: `No tool's name or description has those words.${named.map(legacyHint).join("")} Your list and "More tools" in your instructions name every tool you have: pick from them, or go on without one and say what is missing in your reply.`, isError: false }, miss: p.data.query };
  const lines = found.map((x) => `${x.connection} ${x.tool} (${x.access})${listed.has(x.name) ? ` [in your list as ${x.name}]` : ""}: ${oneLine(x.description)}`);
  const notes = successors.length ? named.map((w) => legacyHint(w).trim()) : [];
  return { answer: { text: fence([...notes, ...lines].join("\n"), "tool find"), isError: false } };
}

/** One call of the run's agent, counted on its day (the ranking reads it from the next day on). */
export async function countUse(tx: Tx, ws: string, agent: string, t: Pick<ToolView, "connection" | "tool">, at: Date): Promise<void> {
  if (isTail(t)) return;
  await tx.query(
    `insert into core.tool_use (workspace_id, agent_id, connection, tool, day, calls) values ($1, $2, $3, $4, $5::date, 1)
     on conflict (workspace_id, agent_id, connection, tool, day) do update set calls = core.tool_use.calls + 1`,
    [ws, agent, t.connection, t.tool, dayOf(at)],
  );
}

/**
 * The signals the tail leaves in the event log, once per call (`step`, the call's own step): each tail call (`found`: the tool
 * asked for is offered) and each find that matched nothing. The agent's review reads them (work's `tailSignals`).
 */
export async function tailSignal(tx: Tx, ws: WorkspaceId, agent: string, step: string, s: { connection: string; tool: string; found: boolean } | { query: string }): Promise<void> {
  const [kind, body] = "query" in s ? ["tool.find_miss", { agent, query: head(s.query, 200) }] : ["tool.tail_call", { agent, connection: head(s.connection, 100), tool: head(s.tool, 100), found: s.found }];
  await append(tx, ws, { source: "core", sourceId: `${kind}:${step}`, kind, actor: { kind: "system" }, body });
}
