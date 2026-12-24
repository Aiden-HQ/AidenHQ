import { expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { type PutRun, type RunView } from "../../launcher/protocol.ts";
import { mintRunnerToken, startRunners } from "../../src/sandbox/index.ts";

type RunnerDeps = Parameters<typeof startRunners>[0];
type Mint = Awaited<ReturnType<RunnerDeps["mint"]>>;
import type { Store } from "../../src/store/index.ts";

// The kernel's runner reconciler against a fake launcher and a fake mint: which runners start, which wait, which go, and
// that a registration token reaches the launcher's start and nothing else.

const ORGS = { fleet: "aidenhq-alpha", trusted: ["Aiden-HQ", "maxsam4"] };
// The advisory lock is always free here: one reconciler.
const store = { pool: { connect: async () => ({ query: async () => ({ rows: [{ ok: true }] }), release: () => undefined }) } } as unknown as Store;

// `now`: the world's clock, so a started runner carries its start time as the launcher reports it.
function fakeLauncher(now: () => number = () => 0) {
  const runs = new Map<string, RunView & { busy?: boolean }>();
  const puts: { id: string; body: PutRun }[] = [];
  const removed: string[] = [];
  const listed = { times: 0 };
  return {
    listed,
    runs,
    puts,
    removed,
    api: {
      runs: async () => (listed.times++, [...runs.values()].map(({ busy: _b, ...v }) => v)),
      put: async (id: string, body: PutRun) => {
        puts.push({ id, body });
        const v: RunView = { id, gen: body.gen, state: "running", exitCode: null, oom: false, hasResult: false, startedAt: new Date(now()).toISOString(), finishedAt: null, config: body.spec.kind === "runner" ? body.spec.config : null };
        runs.set(id, v);
        return v;
      },
      removeIdle: async (id: string) => {
        if (runs.get(id)?.busy) return false;
        runs.delete(id);
        removed.push(id);
        return true;
      },
    },
  };
}

function world(o: { plan?: RunnerDeps["plan"]; mint?: (org: string) => Promise<Mint>; alertFails?: () => boolean; raised?: string[]; outages?: { org: string; since: number }[] } = {}) {
  let clock = 1_000_000;
  const l = fakeLauncher(() => clock);
  const needs: { org: string; need: unknown; since?: number }[] = [];
  const logs: string[] = [];
  const alerts: { id: string; text: string }[] = [];
  const recovered: string[] = [];
  // The open incidents, as the kernel's store holds them: what `alert` files and `recovered` resolves is what the next pass reads.
  const open = new Map((o.outages ?? []).map((x) => [x.org.toLowerCase(), x.since]));
  let tokens = 0;
  const r = startRunners(
    {
      store,
      launcher: l.api,
      plan: o.plan ?? (async () => ({ runners: [{ org: "aidenhq-alpha", slots: 2 }, { org: "Aiden-HQ", slots: 1 }], group: "ex44", repos: ["Aiden-HQ/AidenHQ"] })),
      orgs: async () => ORGS,
      mint: o.mint ?? (async () => ({ token: `TOKEN${++tokens}abcdefgh` })),
      need: async (org, need, since) => void needs.push({ org, need, ...(since === undefined ? {} : { since }) }),
      alert: async (org, since, text) => {
        if (o.alertFails?.()) throw new Error("the incident write failed");
        alerts.push({ id: `ci-runners-${org.toLowerCase()}-${since}`, text });
        open.set(org.toLowerCase(), since);
      },
      recovered: async (org, since) => (recovered.push(`ci-runners-${org.toLowerCase()}-${since}`), open.delete(org.toLowerCase()), true),
      outages: async () => [...open].map(([org, since]) => ({ org, since })),
      raisedOrgs: async () => o.raised ?? [],
      whenOpen: async () => undefined,
      now: () => clock,
    },
    { backstopMs: 3_600_000 },
  );
  return { l, r, needs, alerts, recovered, logs, advance: (ms: number) => (clock += ms) };
}

test("each org's runners start with their own token, group and allow list; the fleet org's join its Default group", async () => {
  const w = world();
  await w.r.pass();
  expect(w.l.puts.map((p) => p.id)).toEqual(["ci-aidenhq-alpha-1", "ci-aidenhq-alpha-2", "ci-aiden-hq-1"]);
  const specs = w.l.puts.map((p) => p.body.spec);
  expect(specs.map((s) => (s.kind === "runner" ? [s.org, s.group ?? null, s.allowed] : null))).toEqual([
    ["aidenhq-alpha", null, ["aidenhq-alpha/*", "Aiden-HQ/AidenHQ"]],
    ["aidenhq-alpha", null, ["aidenhq-alpha/*", "Aiden-HQ/AidenHQ"]],
    ["Aiden-HQ", "ex44", ["aidenhq-alpha/*", "Aiden-HQ/AidenHQ"]],
  ]);
  // One mint per container started (one per job), never one token shared.
  expect(new Set(specs.map((s) => (s.kind === "runner" ? s.token : ""))).size).toBe(3);
  // Running runners are left alone.
  await w.r.pass();
  expect(w.l.puts.length).toBe(3);
  // A runner's job ended (its container is gone): the next one starts.
  w.advance(30_000);
  await w.r.pass();
  w.l.runs.delete("ci-aidenhq-alpha-2");
  await w.r.pass();
  expect(w.l.puts.at(-1)?.id).toBe("ci-aidenhq-alpha-2");
  await w.r.close();
});

test("an org the install doesn't trust, or another org without a group, gets no runner and the owner is told", async () => {
  const plan = { runners: [{ org: "stranger", slots: 2 }, { org: "Aiden-HQ", slots: 1 }, { org: "aidenhq-alpha", slots: 1 }], group: "", repos: [] };
  const w = world({ plan: async () => plan });
  await w.r.pass();
  expect(w.l.puts.map((p) => p.id)).toEqual(["ci-aidenhq-alpha-1"]);
  expect(w.needs.map((n) => n.org)).toEqual(["stranger", "Aiden-HQ"]);
  await w.r.close();
  // Naming another org's Default group is no group of its own.
  const named = world({ plan: async () => ({ ...plan, group: "Default" }) });
  await named.r.pass();
  expect(named.needs.map((n) => n.org)).toEqual(["stranger", "Aiden-HQ"]);
  await named.r.close();
  // No plan (the ci module off): nothing runs.
  const off = world({ plan: async () => undefined as never });
  await off.r.pass();
  expect(off.l.puts).toEqual([]);
  await off.r.close();
});

test("a plan change replaces idle runners and leaves a busy one its job; a removed org's runners go", async () => {
  let runners = [{ org: "aidenhq-alpha", slots: 2 }];
  let repos = ["Aiden-HQ/AidenHQ"];
  const w = world({ plan: async () => ({ runners, group: "ex44", repos }) });
  await w.r.pass();
  const busy = w.l.runs.get("ci-aidenhq-alpha-1");
  if (busy) busy.busy = true;
  repos = [];
  w.advance(10_000);
  await w.r.pass();
  // The idle one was replaced under the new allow list; the busy one keeps its job.
  expect(w.l.removed).toEqual(["ci-aidenhq-alpha-2"]);
  const last = w.l.puts.at(-1)?.body.spec;
  expect(last?.kind === "runner" ? last.allowed : []).toEqual(["aidenhq-alpha/*"]);
  expect(w.l.runs.has("ci-aidenhq-alpha-1")).toBe(true);
  runners = [];
  if (busy) busy.busy = false;
  await w.r.pass();
  expect(w.l.runs.size).toBe(0);
  await w.r.close();
});

test("with no runner asked for, the launcher is read until none is left, then once a minute", async () => {
  let slots = 1;
  const w = world({ plan: async () => ({ runners: [{ org: "aidenhq-alpha", slots }], group: "", repos: [] }) });
  await w.r.pass();
  slots = 0;
  await w.r.pass();
  expect(w.l.runs.size).toBe(0);
  await w.r.pass();
  const settled = w.l.listed.times;
  await w.r.pass();
  w.advance(59_000);
  await w.r.pass();
  expect(w.l.listed.times).toBe(settled);
  // A runner a slow start made late is found by the minute's read.
  w.l.runs.set("ci-aidenhq-alpha-1", { id: "ci-aidenhq-alpha-1", gen: 1, state: "running", exitCode: null, oom: false, hasResult: false, startedAt: null, finishedAt: null, config: "old" });
  w.advance(1_000);
  await w.r.pass();
  expect(w.l.runs.size).toBe(0);
  // Asked for again: read at once.
  slots = 1;
  await w.r.pass();
  expect(w.l.runs.size).toBe(1);
  await w.r.close();
});

test("a plan that can't be read stops nothing", async () => {
  let fail = false;
  const w = world({ plan: async () => (fail ? Promise.reject(new Error("worker down")) : { runners: [{ org: "aidenhq-alpha", slots: 1 }], group: "", repos: [] }) });
  await w.r.pass();
  fail = true;
  await w.r.pass();
  expect(w.l.removed).toEqual([]);
  expect(w.l.runs.size).toBe(1);
  await w.r.close();
});

test("a refused mint backs off 1 s doubling to a minute, tells the owner of a missing permission, and clears when it mints", async () => {
  let refuse: Mint | undefined = { refused: "scope", why: "403: Must have admin rights" };
  let asked = 0;
  const w = world({ plan: async () => ({ runners: [{ org: "aidenhq-alpha", slots: 1 }], group: "", repos: [] }), mint: async () => (asked++, refuse ?? { token: "TOKENabcdefghij" }) });
  await w.r.pass();
  expect(asked).toBe(1);
  expect(w.needs).toEqual([{ org: "aidenhq-alpha", need: { label: "CI runners for aidenhq-alpha", value: expect.stringContaining("admin:org") }, since: 1_000_000 }]);
  // Within the wait: no second mint.
  await w.r.pass();
  expect(asked).toBe(1);
  const waits = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000];
  for (const ms of waits) {
    w.advance(ms - 1);
    await w.r.pass();
    const before = asked;
    w.advance(1);
    await w.r.pass();
    expect(asked).toBe(before + 1);
  }
  // Told once, not on every refusal; the fleet's operator too (a missing permission at once).
  expect(w.needs.length).toBe(1);
  expect(w.alerts).toEqual([{ id: expect.stringContaining("ci-runners-aidenhq-alpha-"), text: expect.stringContaining("cannot manage aidenhq-alpha's runners") }]);
  refuse = undefined;
  w.advance(60_000);
  await w.r.pass();
  expect(w.l.puts.length).toBe(1);
  // Cleared once the runner has stayed up: it registered.
  w.advance(10_000);
  await w.r.pass();
  expect(w.needs.at(-1)).toEqual({ org: "aidenhq-alpha", need: null });
  await w.r.close();
});

test("a refusal that is not a missing permission alerts the operator after ten minutes, once", async () => {
  const w = world({ plan: async () => ({ runners: [{ org: "aidenhq-alpha", slots: 1 }], group: "", repos: [] }), mint: async () => ({ refused: "other", why: "502: bad gateway" }) });
  for (let i = 0; i < 12; i++) {
    await w.r.pass();
    w.advance(61_000);
  }
  expect(w.alerts).toEqual([{ id: expect.any(String), text: expect.stringContaining("502: bad gateway") }]);
  await w.r.close();
});

test("a kernel restarted mid-outage continues the filed incident's episode and files nothing again", async () => {
  const w = world({ plan: async () => ({ runners: [{ org: "aidenhq-alpha", slots: 1 }], group: "", repos: [] }), mint: async () => ({ refused: "other", why: "502: bad gateway" }), outages: [{ org: "aidenhq-alpha", since: 900_000 }] });
  await w.r.pass();
  expect(w.alerts).toEqual([]);
  // An outage the owner cannot act on raises no line of theirs again: it is the fleet's incident alone.
  expect(w.needs).toEqual([]);
  await w.r.close();
});

test("an alert whose incident write failed is written again on the next pass, with its first episode and words, whatever the runners' backoff", async () => {
  let refuse: Mint = { refused: "scope", why: "403: Must have admin rights" };
  let fail = true;
  const w = world({ plan: async () => ({ runners: [{ org: "aidenhq-alpha", slots: 1 }], group: "", repos: [] }), mint: async () => refuse, alertFails: () => fail });
  await w.r.pass();
  expect(w.alerts).toEqual([]);
  // Within the slot's backoff and with a different refusal: the write is still owed, and is made as first raised.
  refuse = { refused: "other", why: "502: bad gateway" };
  fail = false;
  w.advance(100);
  await w.r.pass();
  expect(w.alerts).toEqual([{ id: "ci-runners-aidenhq-alpha-1000000", text: expect.stringContaining("cannot manage aidenhq-alpha's runners") }]);
  await w.r.close();
});

test("an owed alert is dropped once its org is no longer asked for", async () => {
  let asked = true;
  const w = world({ plan: async () => ({ runners: asked ? [{ org: "aidenhq-alpha", slots: 1 }] : [], group: "", repos: [] }), mint: async () => ({ refused: "scope", why: "403: Must have admin rights" }), alertFails: () => asked });
  await w.r.pass();
  asked = false;
  await w.r.pass();
  expect(w.alerts).toEqual([]);
  await w.r.close();
});

test("a later outage on the same day files its own alert", async () => {
  let refuse = true;
  const w = world({ plan: async () => ({ runners: [{ org: "aidenhq-alpha", slots: 1 }], group: "", repos: [] }), mint: async () => (refuse ? { refused: "other", why: "502: bad gateway" } : { token: "TOKENabcdefghij" }) });
  for (let i = 0; i < 12; i++) {
    await w.r.pass();
    w.advance(61_000);
  }
  const first = w.alerts[0]?.id;
  expect(first).toBe(`ci-runners-aidenhq-alpha-${1_000_000}`);
  // Back up past the quick window: the org is healthy and its episode ends.
  refuse = false;
  w.advance(61_000);
  await w.r.pass();
  w.advance(10_000);
  await w.r.pass();
  // Never the owner's card: an outage that is not a missing permission is the fleet's incident alone.
  expect(w.needs).toEqual([]);
  // Its runners staying up is the recovery of exactly that outage.
  expect(w.recovered).toEqual([`ci-runners-aidenhq-alpha-${1_000_000}`]);
  // A second outage that day is a new episode, not the first alert's id.
  refuse = true;
  w.l.runs.clear();
  for (let i = 0; i < 12; i++) {
    await w.r.pass();
    w.advance(61_000);
  }
  expect(w.alerts.length).toBe(2);
  expect(w.alerts[1]?.id).not.toBe(first);
  await w.r.close();
});

test("a runner that ends within seconds of starting (its registration refused) backs off instead of minting in a loop", async () => {
  const w = world({ plan: async () => ({ runners: [{ org: "Aiden-HQ", slots: 1 }], group: "missing-group", repos: ["Aiden-HQ/x"] }) });
  await w.r.pass();
  expect(w.l.puts.length).toBe(1);
  // Gone at once, and woken by its die hint: no new token until the wait is served.
  w.l.runs.clear();
  w.advance(2_000);
  await w.r.pass();
  expect(w.l.puts.length).toBe(1);
  w.advance(1_000);
  await w.r.pass();
  expect(w.l.puts.length).toBe(2);
  w.l.runs.clear();
  w.advance(1_000);
  await w.r.pass();
  expect(w.l.puts.length).toBe(2);
  await w.r.close();
});

test("mintRunnerToken asks GitHub as the owner, and neither credential leaves in an error", async () => {
  const seen: { url: string; auth: string | undefined; method: string }[] = [];
  let answer: [number, unknown] = [201, { token: "AREGTOKEN0123456789", expires_at: "2026-12-07T13:00:00Z" }];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? "", auth: req.headers.authorization, method: req.method ?? "" });
    res.writeHead(answer[0], { "content-type": "application/json" }).end(JSON.stringify(answer[1]));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    expect(await mintRunnerToken({ org: "Aiden-HQ", bearer: async () => "gho_owner", api })).toEqual({ token: "AREGTOKEN0123456789" });
    expect(seen[0]).toEqual({ url: "/orgs/Aiden-HQ/actions/runners/registration-token", auth: "Bearer gho_owner", method: "POST" });
    answer = [403, { message: "Must have admin rights to Repository. gho_owner" }];
    const r = await mintRunnerToken({ org: "Aiden-HQ", bearer: async () => "gho_owner", api });
    expect(r).toEqual({ refused: "scope", why: "403: Must have admin rights to Repository. <redacted>" });
    answer = [500, { message: "boom" }];
    expect(await mintRunnerToken({ org: "Aiden-HQ", bearer: async () => "gho_owner", api })).toEqual({ refused: "other", why: "500: boom" });
    expect(await mintRunnerToken({ org: "Aiden-HQ", bearer: async () => undefined, api })).toEqual({ refused: "scope", why: "GitHub isn't connected" });
    // An org name that isn't one never reaches GitHub.
    await expect(mintRunnerToken({ org: "../repos/x", bearer: async () => "gho_owner", api })).rejects.toThrow();
  } finally {
    server.close();
  }
});

test("an outage an earlier kernel raised (no owner line carries it) closes once every slot stays up after a restart", async () => {
  const w = world({ plan: async () => ({ runners: [{ org: "aidenhq-alpha", slots: 1 }], group: "", repos: [] }), outages: [{ org: "aidenhq-alpha", since: 900_000 }] });
  await w.r.pass();
  expect(w.recovered).toEqual([]);
  // A restarted kernel judges a runner by its own start time: one up for seconds has proven nothing yet.
  w.advance(1_000);
  await w.r.pass();
  expect(w.recovered).toEqual([]);
  w.advance(10_000);
  await w.r.pass();
  expect(w.recovered).toEqual(["ci-runners-aidenhq-alpha-900000"]);
  await w.r.close();
});

test("an org the plan stops asking for has its outage resolved, not dropped with no way to close", async () => {
  const w = world({ plan: async () => ({ runners: [], group: "", repos: [] }), outages: [{ org: "aidenhq-alpha", since: 900_000 }] });
  await w.r.pass();
  expect(w.recovered).toEqual(["ci-runners-aidenhq-alpha-900000"]);
  await w.r.pass();
  expect(w.recovered).toEqual(["ci-runners-aidenhq-alpha-900000"]);
  await w.r.close();
});
