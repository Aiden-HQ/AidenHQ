// A teammate's setup end to end (teammates.ts, get-started.ts): the hiring list, its start (its module's
// trial run once), the trial's findings, and Home's Get started (what is left is derived;
// only the owner's choices are kept).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import type { AccountSession } from "../src/kernel-auth.js";
import type { Issue, Paperclip, Routine } from "../src/paperclip.js";
import { Store } from "../src/store.js";
import { createTeammates, type HireCatalogRow } from "../src/teammates.js";
import { getStartedRoutes } from "../src/get-started.js";
import { fakeStates, row } from "./fake-states.js";

const tm = (job: string) => ({ job, sample: "Ask me", staff: [], controls: [], face: null });
const compiled = {
  agents: {
    "open-loops": { name: "Tess", module: "open-loops", teammate: tm("Follow-up chaser") },
    "inbox-agent": { name: "Intake", module: "intake" },
    notes: { name: "Nora", module: "intake", teammate: tm("Note taker") },
    "chief-of-staff": { name: "Aiden", module: "chief-of-staff", teammate: tm("Chief of staff") },
  },
  routines: {
    "open-loops-sweep": { title: "Open loops sweep", agent: "open-loops", schedules: [{ cron: "0 9 * * *" }], tier: "community", status: "paused" },
    "inbox-scan": { title: "Inbox scan", agent: "inbox-agent", schedules: [{ cron: "*/30 * * * *" }], tier: "official", status: "paused" },
    "inbox-lookback": { title: "Inbox look-back", agent: "inbox-agent", trial: true },
    "notes-scan": { title: "Notes scan", agent: "notes", schedules: [{ cron: "0 * * * *" }] },
    "daily-brief": { title: "Daily brief", agent: "chief-of-staff", schedules: [{ cron: "0 7 * * *" }], after_setup: true },
  },
};
const t = (key: string, name: string, job: string, first: number | null = null) => ({ key, name, job, sample: "s", description: "d", department: "General", face: null, first });
const catalog: HireCatalogRow[] = [
  { name: "kernel", enabled: true, teammates: [] },
  { name: "chief-of-staff", enabled: true, agents: ["chief-of-staff"], routines: ["daily-brief"], teammates: [t("chief-of-staff", "Aiden", "Chief of staff")] },
  { name: "slack", enabled: true, source: true, teammates: [] },
  { name: "intake", enabled: true, source: true, agents: ["inbox-agent", "notes"], routines: ["inbox-scan", "inbox-lookback", "notes-scan"], teammates: [t("notes", "Nora", "Note taker")] },
  { name: "open-loops", enabled: true, requires: ["intake", "slack"], agents: ["open-loops"], routines: ["open-loops-sweep"], teammates: [t("open-loops", "Tess", "Follow-up chaser", 1)] },
  { name: "twin", marketplace: "acme", browse: true, enabled: false, agents: ["scout"], teammates: [t("scout", "Scout", "Weather watcher")] },
];
const ids: Record<string, string> = { "open-loops-sweep": "r1", "inbox-scan": "r2", "inbox-lookback": "r3", "notes-scan": "r4", "daily-brief": "r5" };
const grants = { agents: { "pc-tess": { key: "open-loops" }, "pc-intake": { key: "inbox-agent" }, "pc-arch": { key: "chief-of-staff", roles: [] } }, routine_keys: Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k])) };

const status: Record<string, string> = { r1: "paused", r2: "paused", r3: "active", r4: "paused", r5: "active" };
const calls: string[] = [];
const filed: Issue[] = [];
const pc = {
  routine: async (id: string): Promise<Routine> => ({ id, title: id, status: status[id]!, triggers: [] }),
  request: async (method: string, path: string, body?: { status?: string }) => {
    calls.push(`${method} ${path}`);
    const id = /\/api\/routines\/(r\d)/.exec(path)?.[1];
    if (method === "PATCH" && id && body?.status) status[id] = body.status;
    if (method === "POST" && path.endsWith("/run")) return { status: "issue_created", linkedIssueId: "run-1" };
    return method === "GET" && id ? { status: status[id] } : {};
  },
  tasksSince: async () => filed,
} as unknown as Paperclip;
const states = fakeStates([row("run-1", { kind: "done" })]);
const store = new Store(":memory:");
const who = (id: string, owner = true) => ({ account: { id, email: `${id}@example.com`, name: id === "owner" ? "Sam" : id, role: "admin", owner }, session: { id: "s", expiresAt: "" }, ready: true, token: "t" }) as AccountSession;
const hiring = createTeammates({ pc, store, states, sources: () => ({ compiled: compiled as never, catalog, grants }), flowStates: async () => [{ module: "intake", done: false }, { module: "chief-of-staff", done: true }] });
const call = (method: string, path: string, body?: unknown, as = who("owner")) => {
  const r = hiring.routes.find((x) => x.method === method && x.path.test(path))!;
  return r.handle(path.match(r.path)!, body, as, "localhost") as Promise<any>;
};

describe("teammates", () => {
  it("lists every catalog teammate with its ref, recommends none before a source is connected, and runs only its trial", async () => {
    const list = await call("GET", "/api/teammates");
    expect(list.rows.map((r: { ref: string }) => r.ref)).toEqual(["chief-of-staff:chief-of-staff", "intake:notes", "open-loops:open-loops", "twin@acme:scout"]);
    const tess = list.rows.find((r: { key: string }) => r.key === "open-loops");
    expect([tess.onTeam, tess.connections]).toEqual([true, ["intake"]]);
    expect(list.rows.find((r: { browse: boolean }) => r.browse).onTeam).toBe(false);
    expect(list.first).toBeNull(); // no teammate has its sources connected yet: the owner MCP is told the same as Home
    await expect(call("POST", `/api/teammates/${encodeURIComponent("open-loops:open-loops")}/start`, {}, who("pat", false))).rejects.toThrow(/only the owner/);

    const started = await call("POST", `/api/teammates/${encodeURIComponent("open-loops:open-loops")}/start`, {});
    // Only its third-party routine, which compile creates paused, is resumed; an official one runs as declared (this one the owner paused).
    expect(calls.filter((c) => c.startsWith("PATCH /api/routines/"))).toEqual(["PATCH /api/routines/r1"]);
    expect(started.trials).toEqual(["inbox-lookback"]);
    expect(calls.filter((c) => c.endsWith("/run"))).toEqual(["POST /api/routines/r3/run"]);
    // Again: nothing new runs while the trial stands.
    expect((await call("POST", `/api/teammates/${encodeURIComponent("open-loops:open-loops")}/start`, {})).trials).toEqual([]);
    expect(calls.filter((c) => c.endsWith("/run")).length).toBe(1);

    // What the trial filed: a task Intake created since the trial started.
    filed.push({ id: "i-1", identifier: "WOR-9", title: "Waiting on Sam: the contract", status: "todo", createdByAgentId: "pc-intake", createdAt: new Date(Date.now() + 1000).toISOString(), labels: [{ id: "l", name: "waiting-on", color: "#000" }] } as Issue);
    const trial = await call("GET", `/api/teammates/${encodeURIComponent("open-loops:open-loops")}/trial`);
    expect(trial).toEqual({ state: "done", found: [{ identifier: "WOR-9", title: "Waiting on Sam: the contract", labels: ["waiting-on"] }] });
    await expect(call("GET", "/api/teammates/nobody%3Ax/trial")).rejects.toThrow(/no such teammate/);
  });

  it("derives Get started from the instance's own state, keeps only the owner's choices, and a start is queued until it runs", async () => {
    // A fresh install: its own store, so nothing here was started by the test above.
    const store2 = new Store(":memory:");
    let flows = [{ module: "intake", done: false }, { module: "slack", done: false }];
    const fresh = createTeammates({ pc, store: store2, states, sources: () => ({ compiled: compiled as never, catalog, grants }), flowStates: async () => flows });
    let model = { ready: false, model_state: "ready" };
    const accounts = { modelReady: async () => model } as never;
    let reach: { value: unknown; set: boolean } | undefined = { value: ["slack"], set: false };
    const { routes, dispatch } = getStartedRoutes({ accounts, store: store2, marker: join(mkdtempSync(join(tmpdir(), "gs-")), "welcome-sent"), teammates: fresh, reach: () => reach });
    const get = routes.find((r) => r.method === "GET")!;
    const post = routes.find((r) => r.method === "POST")!;
    const read = async (as = who("owner")) => ((await get.handle([] as never, undefined, as, "")) as { getStarted: any }).getStarted;
    const act = (body: unknown, as = who("owner")) => post.handle([] as never, body, as, "");

    // Nothing a teammate reads is connected: none is offered (the step asks to connect a source), whatever its `first`.
    let gs = await read();
    expect(gs.teammate).toBeNull();
    expect(gs.steps.find((s: { id: string }) => s.id === "teammate").state).toBe("todo");

    // The `first` teammate still needs a source: a hired teammate whose sources are connected is offered instead.
    flows = [{ module: "intake", done: true }, { module: "slack", done: false }];
    expect((await fresh.recommended())?.ref).toBe("intake:notes");

    // Fresh: no model, the key waits, the lowest-`first` teammate whose sources are connected is the one offered, no channel chosen.
    flows = [{ module: "intake", done: true }, { module: "slack", done: true }];
    gs = await read();
    expect(gs.phase).toBe("open");
    expect(gs.steps).toEqual([{ id: "model", state: "todo" }, { id: "teammate", state: "todo" }, { id: "reach", state: "todo" }]);
    expect(gs.teammate.row.ref).toBe("open-loops:open-loops");
    expect(await read(who("pat", false))).toBeNull();

    // Skips are kept, the model can't be skipped, a start is only for the offered teammate and waits for the start to run.
    await expect(act({ action: "skip", step: "model" })).rejects.toThrow(/send/);
    await act({ action: "skip", step: "reach" });
    await expect(act({ action: "start", ref: "twin@acme:scout" })).rejects.toThrow(/isn't the teammate/);
    await act({ action: "start", ref: "open-loops:open-loops" });
    gs = await read();
    expect(gs.steps.find((s: { id: string }) => s.id === "reach").state).toBe("skipped");
    expect([gs.teammate.wanted, gs.teammate.started]).toEqual([true, false]);

    // Once started, a teammate stays the one offered even if the ranking would pick another.
    expect((await fresh.recommended("intake:notes"))?.ref).toBe("intake:notes");

    // The start itself is model-backed: refused until a model is connected, then it runs.
    const gated = createTeammates({ pc, store: store2, states, sources: () => ({ compiled: compiled as never, catalog, grants }), flowStates: async () => flows, modelReady: async () => model.ready });
    const gatedStart = gated.routes.find((r) => r.method === "POST" && r.path.test("/api/teammates/x/start"))!;
    const startPath = `/api/teammates/${encodeURIComponent("open-loops:open-loops")}/start`;
    await expect(gatedStart.handle(startPath.match(gatedStart.path)!, {}, who("owner"), "")).rejects.toThrow(/Connect a model first/);

    await dispatch();
    expect((await read()).teammate.started).toBe(false);

    // Everything is derived from live state: a model connects, the start runs, the channel is set.
    model = { ready: true, model_state: "ready" };
    reach = { value: ["channel-telegram"], set: true };
    // The queued start waits for the model, then runs by itself (no session needed).
    await dispatch();
    expect((await read()).teammate.started).toBe(true);
    gs = await read();
    expect(gs.steps.map((s: { state: string }) => s.state)).toEqual(["done", "done", "done"]);
    expect([gs.phase, gs.teammate.wanted, gs.teammate.started]).toEqual(["done", false, true]);

    // Dismissed, then hidden; tips are the owner's own. Finishing runs Aiden's first brief once (`after_setup`).
    await act({ action: "dismiss" });
    calls.length = 0;
    await dispatch();
    await dispatch();
    expect(calls.filter((c) => c.endsWith("/run"))).toEqual(["POST /api/routines/r5/run"]);
    await act({ action: "tip", id: "cc" });
    gs = await read();
    expect([gs.phase, gs.tips.dismissed]).toEqual(["hidden", ["cc"]]);
    expect((await read(who("pat", false)))).toBeNull();
  });
});
