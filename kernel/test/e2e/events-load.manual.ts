#!/usr/bin/env node
// The event log's load-and-recovery run (manual, never CI, never on a live host; docs/superpowers/plans/2026-11-30-intake-events.md
// Task 8). Synthetic events only. Three kinds of process, all this file:
//   kernel   the event log (events.ts over events-db.ts) behind a small HTTP server shaped like the backplane's event routes, with a
//            fake Paperclip (runs become rows in a fake_issues table); it reports its event-loop delay and append times.
//   sender   one source (slack, github or mail): each second it stores its share of the profile in a durable file and sends it
//            with the shared sender (kernel/sdk/src/event-send.ts), keeping whatever the kernel didn't answer.
//   readers  5 code services, one `*` service and 3 routines (two live, one scheduled), each with its own cursor, reading over
//            HTTP; a fake agent works each routine task (reads its range, acks each page, closes it).
// The main role runs them: 1,000,000 events (60% Slack, 25% GitHub, 15% mail) at a steady rate with bursts, a kill -9 of the
// kernel mid-burst and a restart, then a retention cycle (the kernel restarted with its clock 3 days on), and prints the numbers.
//   perl -e 'alarm shift; exec @ARGV' 12000 node --disable-warning=ExperimentalWarning kernel/test/e2e/events-load.manual.ts \
//     --events 1000000 --steady 100 --burst 200x60x10 --stress 400x60x1 --retention-cycle [--dir <empty dir>]
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const arg = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i < 0 ? d : args[i + 1]; };
const flag = (k: string) => args.includes(`--${k}`);
const role = arg("role", "main")!, dir = arg("dir") ?? mkdtempSync(join(tmpdir(), "events-load-")), port = Number(arg("port", "39120"));
const URL_ = `http://127.0.0.1:${port}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!; };
const metric = (name: string, o: object) => appendFileSync(join(dir, "metrics.jsonl"), `${JSON.stringify({ t: Date.now(), name, ...o })}\n`);
const body = async (req: IncomingMessage) => { let s = ""; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; };
const SOURCES = { slack: 0.6, github: 0.25, mail: 0.15 } as Record<string, number>;

if (role === "kernel") {
  const { createEvents, EventsError } = await import("../../src/events.ts");
  const { openEventsDb } = await import("../../src/events-db.ts");
  const offset = Number(arg("offset", "0"));
  const now = () => Date.now() + offset;
  const kdb = new DatabaseSync(join(dir, "kernel.db"));
  kdb.exec("CREATE TABLE IF NOT EXISTS fake_issues (id TEXT PRIMARY KEY, routine TEXT, status TEXT, at INTEGER)");
  const store = openEventsDb({ file: join(dir, "events.db"), now });
  const appendMs: number[] = [];
  const append = store.append.bind(store);
  store.append = async (rows) => { const t0 = performance.now(); try { return await append(rows); } finally { appendMs.push(performance.now() - t0); metric("append", { n: rows.length, ms: +(performance.now() - t0).toFixed(2) }); } };
  const routine = (key: string, live: boolean, selector: object) => [key, { key, agent: "ag", live, selector }];
  const grants = {
    events_contract: 2, agents: { ag: { key: "intake", tools: { slack: ["r"], github: ["r"], mail: ["r"] } } },
    routine_events: Object.fromEntries([
      routine("slack-triage", true, { connection: "slack", resource: "*", kind: ["message"], bot: false }),
      routine("mail-triage", true, { connection: "mail", resource: "*", kind: ["message"] }),
      routine("deploy-digest", false, { connection: "slack", resource: "*", contains: ["deploy"] }),
    ]),
  };
  const sub = (connection: string, kind?: string[], resource: string[] | "*" = "*") => ({ [connection]: { connection, resource, ...(kind ? { kind } : {}) } });
  const subs = {
    ship: sub("github", ["push", "check_run.completed"]), "code-review": sub("github", ["pull_request.opened", "pull_request.synchronize"]),
    maintainer: sub("github", ["issues.opened"], ["acme/r1", "acme/r2"]), design: sub("github", ["pull_request.closed"]), sessions: sub("github", ["status"]),
    intake: { "*": { connection: "*", resource: "*", connections: ["slack", "github", "mail"] } },
    // Registered at the start and never read again until the retention cycle: the reader left behind.
    laggard: sub("mail"),
  };
  const events = createEvents({
    store, db: kdb, grants: () => grants as never, subscriptions: () => subs as never, now,
    connections: () => Object.fromEntries(["slack", "github", "mail"].map((c) => [c, { module: c, events: { reads: ["r"] } }])) as never,
    run: async (id, key) => { kdb.prepare("INSERT OR IGNORE INTO fake_issues VALUES (?, ?, 'todo', ?)").run(`t-${key}`, id, Date.now()); return { status: 201, issue: `t-${key}` }; },
    routine: async () => ({ status: "active", assignee: "ag" }),
    issue: async (id) => { const r = kdb.prepare("SELECT status FROM fake_issues WHERE id = ?").get(id) as { status: string } | undefined; return r && { status: r.status }; },
    log: (m, f) => metric("log", { m, ...f }),
  });
  await events.init();
  if (!events.active()) await events.activate(); else await events.sync();
  store.onAppend(() => events.appended());
  setInterval(() => void events.sweep().catch(() => {}), 10_000);
  const h = monitorEventLoopDelay({ resolution: 1 }); h.enable();
  setInterval(() => { metric("loop", { p99: h.percentile(99) / 1e6, max: h.max / 1e6, appends: appendMs.length, append_p99: pct(appendMs, 99), append_max: Math.max(0, ...appendMs), pending: store.pending() }); h.reset(); appendMs.length = 0; }, 10_000);
  setInterval(async () => { const t = await store.call<{ tail: number; pruned: number }>("tail"); metric("tail", t); }, 10_000);
  createServer(async (req, res) => {
    const send = (s: number, j: unknown, h: Record<string, string> = {}) => res.writeHead(s, { "content-type": "application/json", ...h }).end(JSON.stringify(j));
    try {
      const u = new URL(req.url!, URL_), q = u.searchParams;
      if (req.method === "POST" && u.pathname === "/v1/events") return send(200, await events.ingest(String(req.headers["x-module"]), await body(req)));
      if (u.pathname === "/v1/events/log") return send(200, await events.log(q.get("module")!, q.get("connection")!, q.has("after") ? Number(q.get("after")) : undefined));
      const job = { task: q.get("task")!, agent: "ag", routine: q.get("routine") };
      if (u.pathname === "/v1/events/range") return send(200, await events.range(job, q.has("after") ? Number(q.get("after")) : undefined));
      if (u.pathname === "/v1/events/range/ack") return send(200, await events.ack(job, Number(q.get("through"))));
      if (u.pathname === "/v1/events/readers") return send(200, await events.readers());
      if (u.pathname === "/fake/open") return send(200, kdb.prepare("SELECT id, routine FROM fake_issues WHERE status = 'todo'").all());
      if (u.pathname === "/fake/close") { kdb.prepare("UPDATE fake_issues SET status = 'done' WHERE id = ?").run(q.get("task")); return send(200, {}); }
      if (u.pathname === "/fake/runs") return send(200, kdb.prepare("SELECT routine, count(*) AS n, sum(status = 'todo') AS open FROM fake_issues GROUP BY routine").all());
      send(404, {});
    } catch (e) {
      if (e instanceof EventsError) return send(e.status, { error: e.message }, e.retry_after_s !== undefined ? { "retry-after": String(e.retry_after_s) } : {});
      send(500, { error: String((e as Error).message) });
    }
  }).listen(port, "127.0.0.1", () => metric("kernel_up", { offset }));
} else if (role === "sender") {
  const { fileStore, flushEvents } = await import("../../sdk/src/event-send.ts");
  const src = arg("source")!, share = SOURCES[src]!;
  const store = fileStore(join(dir, `outbox-${src}.json`));
  const rateFile = join(dir, "rate");
  let n = Number(existsSync(join(dir, `count-${src}`)) ? readFileSync(join(dir, `count-${src}`), "utf8") : 0);
  const post = async (b: unknown) => {
    const r = await fetch(`${URL_}/v1/events`, { method: "POST", headers: { "content-type": "application/json", "x-module": src }, body: JSON.stringify(b), signal: AbortSignal.timeout(20_000) });
    const wait = r.headers.get("retry-after");
    if (r.status === 429) appendFileSync(join(dir, `429-${src}`), "1\n");
    return { status: r.status, json: await r.json().catch(() => undefined), ...(wait ? { retryAfterS: Number(wait) } : {}) };
  };
  const pad = (k: number) => "lorem ipsum dolor sit amet ".repeat(Math.ceil(k / 27)).slice(0, k);
  const make = () => {
    const i = ++n, r = i % 97;
    if (src === "github") return { connection: "github", resource: `acme/r${i % 5}`, id: `gh-${i}`, kind: ["push", "check_run.completed", "pull_request.opened", "pull_request.synchronize", "issues.opened", "pull_request.closed", "status"][i % 7]!, author: `dev${i % 40}`, url: `https://github.com/acme/r${i % 7}/pull/${i}`, data: { number: i, head: `h${i}` } };
    if (src === "mail") return { connection: "mail", resource: "owner@example.com", id: `m-${i}`, kind: "message", author: `p${i % 300}@example.com`, text: `Subject ${i}: ${pad(400 + (r % 5) * 100)}`, data: { thread: `th${i % 500}`, bulk: r < 40 } };
    return { connection: "slack", resource: `C${i % 50}`, id: `s-${i}`, kind: "message", author: `U${i % 400}`, bot: r < 10, text: `${r === 3 ? "deploy " : ""}${pad(200 + (r % 8) * 40)}`, thread: r < 30 ? `t${i % 900}` : undefined };
  };
  for (;;) {
    const rate = Number(existsSync(rateFile) ? readFileSync(rateFile, "utf8") : 0);
    const k = Math.round(rate * share);
    if (k) { const held = store.load(); for (let j = 0; j < k; j++) held.push(make() as never); store.save(held); writeFileSync(join(dir, `count-${src}`), String(n)); }
    const t0 = Date.now();
    const sentIds: string[] = [];
    const before = new Set(store.load().map((e) => e.id));
    const r = await flushEvents(store, post as never, (x) => appendFileSync(join(dir, `refused-${src}`), `${x.id}\n`));
    if (r.sent) { const left = new Set(store.load().map((e) => e.id)); for (const id of before) if (!left.has(id)) sentIds.push(id); appendFileSync(join(dir, `sent-${src}`), sentIds.join("\n") + "\n"); }
    writeFileSync(join(dir, `held-${src}`), String(r.left));
    await sleep(Math.max(0, 1000 - (Date.now() - t0)));
  }
} else if (role === "readers") {
  const get = async (p: string) => { const r = await fetch(`${URL_}${p}`, { signal: AbortSignal.timeout(20_000) }); if (r.status !== 200) throw new Error(`${p} ${r.status}`); return r.json() as Promise<any>; };
  const seen = new Map<string, Set<string>>(), dups = new Map<string, number>(), lat = new Map<string, number[]>();
  const note = (reader: string, evs: { id: string; seq: number; held?: boolean }[]) => {
    const s = seen.get(reader) ?? new Set(); seen.set(reader, s);
    for (const e of evs) { const k = `${e.id}`; if (s.has(k)) dups.set(reader, (dups.get(reader) ?? 0) + 1); s.add(k); }
  };
  const timed = async (reader: string, p: string) => { const t0 = performance.now(); const j = await get(p); const l = lat.get(reader) ?? []; l.push(performance.now() - t0); lat.set(reader, l); return j; };
  const pausedUntil = { intake: 0 };
  const service = async (module: string, connection: string) => {
    let after: number | undefined;
    for (;;) {
      try {
        if (module === "intake" && Date.now() < pausedUntil.intake) { await sleep(200); continue; }
        if (after === undefined) { after = (await get(`/v1/events/log?module=${module}&connection=${encodeURIComponent(connection)}`)).next; continue; }
        const t0 = performance.now();
        const p = await timed(module, `/v1/events/log?module=${module}&connection=${encodeURIComponent(connection)}&after=${after}`);
        note(module, p.events);
        if (module === "intake") metric("broad", { n: p.events.length, ms: performance.now() - t0, more: p.more });
        after = p.next;
        if (!p.more) { metric("caught_up", { reader: module, next: p.next, tail: p.tail }); await sleep(250); }
      } catch (e) { metric("reader_error", { module, err: String((e as Error).message) }); await sleep(1000); }
    }
  };
  if (flag("laggard")) {
    // Once retention has passed its cursor, its next read reports the gap.
    const lag = await get("/v1/events/log?module=laggard&connection=mail");
    let p: any;
    for (let i = 0; i < 60; i++) { p = await get(`/v1/events/log?module=laggard&connection=mail&after=${lag.next}`); if (p.gap) break; await sleep(10_000); }
    metric("laggard", { after: lag.next, gap: p.gap });
  } else void get("/v1/events/log?module=laggard&connection=mail").catch(() => {});
  for (const [m, c] of [["ship", "github"], ["code-review", "github"], ["maintainer", "github"], ["design", "github"], ["sessions", "github"], ["intake", "*"]]) void service(m!, c!);
  // The broad reader pauses a minute every 20 minutes, then catches up: its events/s while catching up is the broad number.
  setInterval(() => { pausedUntil.intake = Date.now() + 60_000; metric("broad_pause", {}); }, 20 * 60_000);
  // The fake agent: each open routine task is read page by page, each page acknowledged, then closed. The scheduled digest runs every 5 minutes.
  const work = async (task: string, routine: string) => {
    let after: number | undefined;
    for (;;) {
      const p = await timed(`routine:${routine}`, `/v1/events/range?task=${task}&routine=${routine}${after === undefined ? "" : `&after=${after}`}`);
      if (p.none) break;
      note(`routine:${routine}`, p.events);
      after = p.next;
      await get(`/v1/events/range/ack?task=${task}&routine=${routine}&through=${p.next}`);
      if (p.done) break;
    }
    await get(`/fake/close?task=${task}`);
  };
  const keys: Record<string, string> = {};
  const busy = new Set<string>();
  setInterval(async () => {
    try {
      for (const r of await get("/fake/open") as { id: string; routine: string }[]) {
        if (busy.has(r.id)) continue;
        busy.add(r.id);
        void work(r.id, keys[r.routine] ?? r.routine).catch((e) => metric("agent_error", { err: String(e.message) })).finally(() => busy.delete(r.id));
      }
    } catch { /* the kernel is restarting */ }
  }, 2000);
  for (const k of ["slack-triage", "mail-triage", "deploy-digest"]) keys[k] = k;
  let digest = 0;
  setInterval(() => { const task = `digest-${++digest}`; void work(task, "deploy-digest").catch(() => {}); }, 5 * 60_000);
  setInterval(() => {
    const out: Record<string, unknown> = {};
    for (const [r, l] of lat) out[r] = { p99: +pct(l, 99).toFixed(2), n: l.length, dups: dups.get(r) ?? 0, seen: seen.get(r)?.size ?? 0 };
    metric("readers", out); lat.clear();
    writeFileSync(join(dir, "readers-final.json"), JSON.stringify(Object.fromEntries([...seen].map(([r, s]) => [r, { seen: s.size, dups: dups.get(r) ?? 0 }]))));
  }, 10_000);
} else {
  // main: the profile, the kill and restart, the retention cycle, then the numbers.
  mkdirSync(dir, { recursive: true });
  const total = Number(arg("events", "1000000")), steady = Number(arg("steady", "100"));
  const [bRate, bSecs, bCount] = arg("burst", "200x60x10")!.split("x").map(Number) as [number, number, number];
  const [sRate, sSecs, sCount] = arg("stress", "400x60x1")!.split("x").map(Number) as [number, number, number];
  const self = new URL(import.meta.url).pathname;
  const run = (r: string, extra: string[] = []) => spawn(process.execPath, ["--disable-warning=ExperimentalWarning", self, "--role", r, "--dir", dir, "--port", String(port), ...extra], { stdio: ["ignore", "inherit", "inherit"] });
  const setRate = (r: number) => writeFileSync(join(dir, "rate"), String(r));
  const count = () => Object.keys(SOURCES).reduce((s, k) => s + Number(existsSync(join(dir, `count-${k}`)) ? readFileSync(join(dir, `count-${k}`), "utf8") : 0), 0);
  const held = () => Object.keys(SOURCES).reduce((s, k) => s + Number(existsSync(join(dir, `held-${k}`)) ? readFileSync(join(dir, `held-${k}`), "utf8") : 0), 0);
  const phase = (name: string) => { metric("phase", { name }); console.log(`[load] ${new Date().toISOString()} ${name} (generated ${count()})`); };
  setRate(0);
  let kernel: ChildProcess = run("kernel");
  await sleep(3000);
  const kids = [...Object.keys(SOURCES).map((s) => run("sender", ["--source", s])), run("readers")];
  // The schedule: bursts spread through the steady run, the stress burst near the end, the kill in the middle of burst 5.
  const steadyS = Math.max(60, Math.ceil((total - bRate * bSecs * bCount - sRate * sSecs * sCount) / steady));
  const gap = Math.floor(steadyS / (bCount + sCount + 1));
  const bursts: { at: number; rate: number; secs: number; kill?: true; label: string }[] = [];
  for (let i = 0; i < bCount; i++) bursts.push({ at: gap * (i + 1), rate: bRate, secs: bSecs, label: `burst ${i + 1}`, ...(i === Math.floor(bCount / 2) ? { kill: true as const } : {}) });
  for (let i = 0; i < sCount; i++) bursts.push({ at: gap * (bCount + i + 1), rate: sRate, secs: sSecs, label: `stress ${i + 1}` });
  const t0 = Date.now();
  let killAt = 0, restartAt = 0, drainedAfterRestart = 0;
  phase(`steady ${steady}/s for ~${steadyS}s with ${bursts.length} bursts`);
  setRate(steady);
  for (const b of bursts) {
    while (Date.now() - t0 < b.at * 1000 && count() < total) await sleep(1000);
    if (count() >= total) break;
    phase(b.label); metric("burst_start", { label: b.label, rate: b.rate });
    setRate(b.rate);
    if (b.kill) {
      await sleep(b.secs * 500);
      phase("kill -9 the kernel"); kernel.kill("SIGKILL"); killAt = Date.now();
      await sleep(5000);
      kernel = run("kernel"); restartAt = Date.now(); phase("kernel restarted");
      await sleep(b.secs * 500 - 5000);
    } else await sleep(b.secs * 1000);
    setRate(steady); metric("burst_end", { label: b.label });
    if (b.kill) { while (held() > steady * 3 && Date.now() - restartAt < 300_000) await sleep(1000); drainedAfterRestart = (Date.now() - restartAt) / 1000; metric("drained", { s: drainedAfterRestart }); }
  }
  while (count() < total) await sleep(1000);
  setRate(0); phase("generated all; draining");
  while (held() > 0) await sleep(1000);
  await sleep(30_000); // readers catch up
  phase("stopping");
  for (const k of kids) k.kill("SIGTERM");
  kernel.kill("SIGTERM");
  await sleep(2000);
  // Sent vs logged, by id.
  const db = new DatabaseSync(join(dir, "events.db"), { readOnly: true });
  const logged = new Set((db.prepare("SELECT id FROM events WHERE release = ''").all() as { id: string }[]).map((r) => r.id));
  const rows = (db.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n;
  db.close();
  let sent = 0, lost = 0;
  for (const k of Object.keys(SOURCES)) for (const id of (existsSync(join(dir, `sent-${k}`)) ? readFileSync(join(dir, `sent-${k}`), "utf8") : "").split("\n").filter(Boolean)) { sent++; if (!logged.has(id)) lost++; }
  const size = ["events.db", "events.db-wal"].reduce((s, f) => s + (existsSync(join(dir, f)) ? statSync(join(dir, f)).size : 0), 0);
  const m = readFileSync(join(dir, "metrics.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const loops = m.filter((x) => x.name === "loop"), appends = m.filter((x) => x.name === "append");
  const summary: Record<string, unknown> = {
    generated: count(), sent, logged_rows: rows, lost, refused: Object.keys(SOURCES).map((k) => existsSync(join(dir, `refused-${k}`)) ? readFileSync(join(dir, `refused-${k}`), "utf8").split("\n").filter(Boolean).length : 0).reduce((a, b) => a + b, 0),
    append_ms: { p99: pct(appends.map((a) => a.ms), 99), max: Math.max(...appends.map((a) => a.ms)), batch_n_p50: pct(appends.map((a) => a.n), 50), batch_n_max: Math.max(...appends.map((a) => a.n)) },
    append_ms_100plus: { p99: pct(appends.filter((a) => a.n >= 100).map((a) => a.ms), 99), max: Math.max(0, ...appends.filter((a) => a.n >= 100).map((a) => a.ms)), n: appends.filter((a) => a.n >= 100).length },
    loop_ms: { p99_of_windows: pct(loops.map((l) => l.p99), 99), max: Math.max(...loops.map((l) => l.max)) },
    http_429: Object.keys(SOURCES).reduce((s, k) => s + (existsSync(join(dir, `429-${k}`)) ? readFileSync(join(dir, `429-${k}`), "utf8").split("\n").filter(Boolean).length : 0), 0),
    pending_max: Math.max(0, ...loops.map((l) => l.pending?.events ?? 0)),
    storage: { bytes: size, rows, bytes_per_row: Math.round(size / Math.max(1, rows)) },
    restart: { kill_at: killAt, drained_s: drainedAfterRestart },
    readers: existsSync(join(dir, "readers-final.json")) ? JSON.parse(readFileSync(join(dir, "readers-final.json"), "utf8")) : {},
    reader_page_p99_ms: Object.fromEntries(Object.keys(m.filter((x) => x.name === "readers").at(-1) ?? {}).filter((k) => !["t", "name"].includes(k)).map((k) => [k, pct(m.filter((x) => x.name === "readers" && x[k]).map((x) => x[k].p99), 99)])),
    broad_events_per_s: (() => { const b = m.filter((x) => x.name === "broad" && x.more && x.n > 0); const n = b.reduce((s, x) => s + x.n, 0), ms = b.reduce((s, x) => s + x.ms, 0); return Math.round(n / Math.max(0.001, ms / 1000)); })(),
    caught_up_after_bursts_s: m.filter((x) => x.name === "burst_end").map((e) => { const next = m.filter((x) => x.name === "caught_up" && x.t > e.t); const per = ["ship", "code-review", "maintainer", "design", "sessions", "intake"].map((r) => { const c = next.find((x) => x.reader === r); return c ? (c.t - e.t) / 1000 : null; }); return { label: e.label, max_s: Math.max(...per.map((x) => x ?? Infinity)) }; }),
  };
  writeFileSync(join(dir, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  if (flag("retention-cycle")) {
    // The clock moves 3 days on: every row is past retention; pruning runs with readers active.
    phase("retention cycle: kernel restarted 3 days later");
    kernel = run("kernel", ["--offset", String(3 * 24 * 3600_000 + 60_000)]);
    const r2 = run("readers", ["--laggard"]);
    const start = Date.now();
    let left = rows;
    while (left > 0 && Date.now() - start < 1_800_000) {
      await sleep(10_000);
      const d = new DatabaseSync(join(dir, "events.db"), { readOnly: true });
      left = (d.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n;
      d.close();
    }
    const m2 = readFileSync(join(dir, "metrics.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.t >= start);
    const readersNow = await fetch(`${URL_}/v1/events/readers`).then((r) => r.json()).catch(() => []) as { reader: string; gap?: unknown }[];
    const loops2 = m2.filter((x) => x.name === "loop");
    const ret = { pruned_rows: rows - left, seconds: (Date.now() - start) / 1000, rows_per_tick: Math.round((rows - left) / Math.max(1, (Date.now() - start) / 10_000)), loop_max_ms: Math.max(...loops2.map((l) => l.max)), loop_p99_ms: pct(loops2.map((l) => l.p99), 99), readers_with_gap: readersNow.filter((r) => r.gap).map((r) => r.reader), laggard: m2.find((x) => x.name === "laggard") ?? null };
    console.log(JSON.stringify({ retention: ret }, null, 2));
    writeFileSync(join(dir, "retention.json"), JSON.stringify(ret, null, 2));
    r2.kill("SIGTERM"); kernel.kill("SIGTERM");
  }
  process.exit(0);
}
