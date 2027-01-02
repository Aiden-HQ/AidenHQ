import { type ScopeDecl, type SourceDecl } from "@aidenhq/core-sdk";
import type { SourceCoverage } from "../../src/sources/index.ts";
import { world, type World } from "../fixture.ts";
import { fakeVendor, type FakeVendor } from "./fake-source.ts";
import { memVault, objectOf, testDecl } from "./source-world.ts";
import { until } from "../until.ts";
import { boardPart } from "../../src/board/index.ts";
import type { ReviewHook } from "../../src/writes/index.ts";
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

export type Opts = { cursor?: "time" | "token"; historyDays?: number; overlapMs?: number; pageSize?: number; scopes?: ScopeDecl[]; bulk?: boolean; decl?: Partial<SourceDecl>; coverage?: SourceCoverage; origin?: string; ops?: boolean; review?: ReviewHook };
export async function setup(o: Opts = {}) {
  const ref: { w?: World } = {};
  const now = () => new Date(Date.now() + (ref.w?.clock.offsetMs ?? 0));
  const overlapMs = o.overlapMs ?? HOUR;
  const vendor = fakeVendor({ cursor: o.cursor ?? "time", overlapMs, pageSize: o.pageSize ?? 2, now });
  if (o.scopes) vendor.scopes = o.scopes;
  const needs = { bulk: o.bulk ?? false, features: new Set(["intake"]), appSources: [] as string[] };
  const decl = testDecl({ cursor: o.cursor ?? "time", overlapMs, historyDays: o.historyDays ?? 0, ...o.decl });
  const w = await world({
    sources: {
      loaded: [{ module: "test", connection: "test", decl, ...(o.coverage ? { coverage: o.coverage } : {}) }],
      calls: vendor.calls,
      vault: memVault(),
    },
    sourceNeeds: { bulkIngest: async () => needs.bulk, enabled: async () => ({ features: [...needs.features], appSources: needs.appSources }) },
    ...(o.ops ? { review: async () => ({ decision: "approve" as const, reason: "checked" }) } : {}),
    ...(o.origin ? { parts: { board: boardPart }, board: { listen: { port: 0, hostname: "127.0.0.1" }, origin: o.origin } } : {}),
    ...(o.review ? { review: o.review } : {}),
  });
  ref.w = w;
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'test', 'official', 'd', 'loaded')", [w.ws]);
    await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'test', 'test', '{}', 'connected')", [w.ws]);
  });
  const api = w.core.sources;
  if (!api) throw new Error("the sources runner is not wired");
  const scope = async (name = "c1") => (await w.q("select * from core.source_scopes where scope = $1", [name]))[0];
  const events = async () => (await w.q("select source_id from events.log where source = 'test' order by position")).map((r) => objectOf(String(r.source_id)));
  const coreEvents = (kind: string) => w.q("select body from events.log where kind = $1", [kind]);
  // Idle after at least one pass: started, not running, and polled once when live. A pass that is owed starts here, not on the
  // scheduler's next tick.
  const idle = (name = "c1") =>
    until(`scope ${name} is idle`, async () => {
      const s = await scope(name);
      if (!s || s.live_run !== null) return undefined;
      if (s.state !== "starting" && (s.state !== "live" || s.covered_to !== null)) return s;
      await api.due();
      return undefined;
    });
  // Passes until the scope owes nothing: no debt, no recovery walk, no pass running.
  const settled = (name = "c1") =>
    until(`scope ${name} owes nothing`, async () => {
      const sc = await scope(name);
      if (sc && sc.state === "live" && sc.owed_from === null && sc.resync === null && sc.live_run === null) return sc;
      await nextPass(name);
      return undefined;
    });
  // Moves the clock past the scope's next pass and waits for that pass to finish.
  const nextPass = async (name = "c1") => {
    await idle(name);
    const before = Number((await scope(name)).runs);
    w.clock.offsetMs += 2 * MIN;
    await api.due();
    await until(`another pass of ${name}`, async () => {
      const s = await scope(name);
      return Number(s.runs) > before && s.live_run === null;
    });
  };
  return {
    w,
    vendor,
    needs,
    api,
    scope,
    events,
    coreEvents,
    idle,
    nextPass,
    settled,
    now,
    connect: () => api.connect(w.ws, "test", "acct"),
    dispositions: () => w.q("select outcome, why, detail, resolved_at from core.dispositions order by at"),
  };
}
export type S = Awaited<ReturnType<typeof setup>>;
export async function run(o: Opts, fn: (s: S, v: FakeVendor) => Promise<void>) {
  const s = await setup(o);
  try {
    await fn(s, s.vendor);
  } finally {
    await s.w.close();
  }
}

export const account = async (s: S) => (await s.w.q("select paused_until, limits, max_passes from core.source_accounts where source = 'test' and account = 'acct'"))[0];

// A replay's walk has ended. The debt counts too: until a pass claims it, a scope that owes looks like one that is done.
export const replayed = (s: S) =>
  until("the replay walk ends", async () => {
    await s.api.due();
    const sc = await s.scope();
    return sc.state === "live" && sc.live_run === null && sc.owed_from === null && sc.resync === null && sc;
  });

// Moves the clock to the scope's next due pass and waits for it to finish.
export async function duePassOf(s: S) {
  const s0 = await s.scope();
  const due = new Date(s0.next_at).getTime();
  if (due > s.now().getTime()) s.w.clock.offsetMs += due - s.now().getTime() + 1000;
  await s.api.due();
  await until("the due pass runs", async () => {
    const cur = await s.scope();
    return Number(cur.runs) > Number(s0.runs) && cur.live_run === null;
  });
}
