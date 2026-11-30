#!/usr/bin/env node
// V3 (manual, outside `bun run test`): the event log's live routines (kernel/src/events.ts) against the pinned Paperclip image. Run
// once by hand before a PR that changes event delivery, never on a live host:
//   node kernel/test/e2e/events-paperclip.manual.ts
// It starts a throwaway Paperclip container (the image pinned in compose.yaml, its own temp volume, local_trusted on loopback),
// runs itself again inside a node:24 container that shares the Paperclip container's network, and removes both and the volume
// at the end. Needs Docker and the two pinned images (pulled if missing).
// It proves: a burst becomes one run (a skip_if_active routine, no variables); the same dispatch key is the same run and issue; the
// run reads its range page by page and acknowledges it; done without an ack brings the range back; a paused routine never runs;
// and, under a steady profile (V3_PROFILE_S seconds, default 180, at V3_RATE events/s, default 100) with a fake agent closing each
// task a few seconds after it opens, at most one run is ever in flight and every issue is one range attempt.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The runner image, pinned (node 24, by digest).
const NODE = "node:24@sha256:9d266751ca3d7fdbe651c878ffd5ad0a42fed49a18c283509267c97f025b7496";
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

if (!process.env.V3_INSIDE) {
  const image = /image: (ghcr\.io\/paperclipai\/paperclip:\S+)/.exec(readFileSync(join(repo, "compose.yaml"), "utf8"))?.[1];
  if (!image) throw new Error("no Paperclip image in compose.yaml");
  const tag = `v3-${process.pid}`;
  const docker = (...a: string[]) => execFileSync("docker", a, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
  console.log(`V3: Paperclip ${image}`);
  try {
    docker("volume", "create", tag);
    docker("run", "-d", "--name", tag, "-v", `${tag}:/paperclip`, "-e", "HOST=127.0.0.1", "-e", "PORT=3100", "-e", "PAPERCLIP_HOME=/paperclip",
      "-e", "PAPERCLIP_DEPLOYMENT_MODE=local_trusted", "-e", "PAPERCLIP_DEPLOYMENT_EXPOSURE=private", "-e", "PAPERCLIP_PUBLIC_URL=http://127.0.0.1:3100",
      "-e", `BETTER_AUTH_SECRET=${tag}-secret-${Date.now()}`, "-e", `PAPERCLIP_AGENT_JWT_SECRET=${tag}-jwt-${Date.now()}`, image, "node", "server/dist-runtime/index.mjs");
    execFileSync("docker", ["run", "--rm", "--network", `container:${tag}`, "-v", `${repo}:/repo:ro`, "-w", "/repo", "-e", "V3_INSIDE=1", "-e", `V3_PROFILE_S=${process.env.V3_PROFILE_S ?? 180}`, "-e", `V3_RATE=${process.env.V3_RATE ?? 100}`, NODE,
      "node", "--disable-warning=ExperimentalWarning", "kernel/test/e2e/events-paperclip.manual.ts"], { stdio: "inherit" });
    console.log("V3: PASS");
  } catch (e) {
    try { console.log(docker("logs", "--tail", "40", tag)); } catch { /* gone */ }
    console.error(`V3: FAIL: ${(e as Error).message.split("\n")[0]}`);
    process.exitCode = 1;
  } finally {
    try { docker("rm", "-f", tag); } catch { /* not started */ }
    try { docker("volume", "rm", tag); } catch { /* not created */ }
  }
} else {
  const { createEvents, routineRun } = await import("../../src/events.ts");
  const { openEventsDb } = await import("../../src/events-db.ts");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const B = "http://127.0.0.1:3100";
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${B}${path}`, { method, headers: { "content-type": "application/json", origin: B }, signal: AbortSignal.timeout(30_000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, json };
  };
  const ok = async (method: string, path: string, body?: unknown) => {
    const r = await call(method, path, body);
    if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
    return r.json;
  };
  const step = (s: string) => console.log(`  ok  ${s}`);

  for (const until = Date.now() + 120_000; ;) {
    const up = await fetch(`${B}/api/health`, { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok, () => false);
    if (up) break;
    if (Date.now() > until) throw new Error("Paperclip didn't start in 2 minutes");
    await new Promise((r) => setTimeout(r, 1000));
  }
  const company = await ok("POST", "/api/companies", { name: "Acme Events" });
  const agent = await ok("POST", `/api/companies/${company.id}/agents`, { name: "Intake", role: "general", adapterType: "process", adapterConfig: { command: "true" }, runtimeConfig: { heartbeat: { enabled: false } } });
  // As compile makes a reader routine: skip_if_active, told to read with routine_events, no variables.
  const routine = (title: string) => ok("POST", `/api/companies/${company.id}/routines`, {
    title, description: "New events for this routine: read them with routine_events, ack each page you finish, then follow the routine above.", assigneeAgentId: agent.id, concurrencyPolicy: "skip_if_active",
  });
  const triage = await routine("TEST Slack triage"), paused = await routine("TEST Slack watch (paused)");
  await ok("PATCH", `/api/routines/${paused.id}`, { status: "paused" });
  step("Paperclip up; company, agent and two live reader routines made (one paused)");

  const grants = {
    events_contract: 2,
    agents: { [agent.id]: { key: "inbox-agent", tools: { slack: ["slack_read_channel"] } } } as Record<string, any>,
    routine_events: {
      [triage.id]: { key: "slack-triage", agent: agent.id, live: true, selector: { connection: "slack", resource: "*", kind: ["message"], bot: false } },
      [paused.id]: { key: "slack-watch", agent: agent.id, live: true, selector: { connection: "slack", resource: ["C0ACME"], kind: ["message"] } },
    } as Record<string, any>,
  };
  const store = openEventsDb({ file: join(mkdtempSync(join(tmpdir(), "v3-")), "events.db") });
  const issue = async (id: string) => { const r = await call("GET", `/api/issues/${id}`); if (r.status === 404) return undefined; if (r.status >= 300) throw new Error(`issue ${r.status}`); return { status: String(r.json.status) }; };
  const events = createEvents({
    store, db: new DatabaseSync(":memory:"), grants: () => grants, issue,
    connections: () => ({ slack: { module: "slack", events: { reads: ["slack_read_channel"] } } as any }),
    run: routineRun((path, body) => call("POST", path, body)),
    routine: async (id) => { const r = await call("GET", `/api/routines/${id}`); if (r.status === 404) return undefined; if (r.status >= 300) throw new Error(`routine ${r.status}`); return { status: r.json.status, assignee: r.json.assigneeAgentId }; },
    log: (m, f) => { if (!/run not taken/.test(m)) console.log(`      log: ${m} ${JSON.stringify(f ?? {})}`); },
  });
  await events.activate();
  let n = 0;
  const msg = (o: Record<string, unknown> = {}) => ({ connection: "slack", resource: "C0ACME", id: `C0ACME:${++n}`, kind: "message", author: "U0ACME1", text: `ping ${n}`, ...o });
  const post = (k: number, o: Record<string, unknown> = {}) => events.ingest("slack", { events: Array.from({ length: k }, () => msg(o)) });
  const runsOf = async (id: string) => (await ok("GET", `/api/routines/${id}/runs`)) as { id: string; status: string; linkedIssueId?: string; idempotencyKey?: string }[];

  await post(300); await post(5, { bot: true });
  await events.wake();
  let runs = await runsOf(triage.id);
  assert.equal(runs.filter((r) => r.linkedIssueId).length, 1, "one run for the burst");
  const first = runs.find((r) => r.linkedIssueId)!;
  const task = first.linkedIssueId!;
  const iss = await ok("GET", `/api/issues/${task}`);
  assert.equal(iss.originKind, "routine_execution");
  step(`burst of 300 -> one run ${first.id}, issue ${iss.identifier}, key ${first.idempotencyKey}`);
  assert.equal((await runsOf(paused.id)).length, 0, "the paused routine never runs");
  step("paused routine: no run (its range waits)");

  // While its issue is open: more events start no run, and Paperclip's answer to a new key on a skip_if_active routine is recorded.
  await post(50);
  await events.wake();
  assert.equal((await runsOf(triage.id)).filter((r) => r.linkedIssueId).length, 1, "one run in flight");
  const probe = await call("POST", `/api/routines/${triage.id}/run`, { idempotencyKey: "v3-probe" });
  console.log(`      probe: a new key while a run is open -> ${probe.status} ${JSON.stringify(probe.json).slice(0, 200)}`);
  const again = await routineRun((path, body) => call("POST", path, body))(triage.id, String(first.idempotencyKey));
  assert.equal(again.issue, task, "the same key is the same run and issue");
  step("arrivals meanwhile start no run; the same dispatch key -> the same issue");

  const job = { task, agent: agent.id, routine: "slack-triage" };
  let read = 0, after: number | undefined;
  for (;;) { const p = await events.range(job, after) as any; read += p.events.length; after = p.next; await events.ack(job, p.next); if (p.done) break; }
  assert.equal(read, 300, "the run reads its fixed range: the burst, never the bot posts or later arrivals");
  await ok("PATCH", `/api/issues/${task}`, { status: "done" });
  await events.sweep();
  runs = await runsOf(triage.id);
  const second = runs.filter((r) => r.linkedIssueId && r.linkedIssueId !== task);
  assert.equal(second.length, 1, "the arrivals meanwhile are the next run");
  step("run read 300 in pages and acked; closed -> the 50 that arrived meanwhile are the next run");
  // Done without an ack: the same range comes back as another attempt.
  await ok("PATCH", `/api/issues/${second[0]!.linkedIssueId}`, { status: "done" });
  await events.sweep();
  const third = (await runsOf(triage.id)).filter((r) => r.linkedIssueId && ![task, second[0]!.linkedIssueId].includes(r.linkedIssueId));
  assert.equal(third.length, 1, "done without an ack -> one more attempt");
  await ok("PATCH", `/api/issues/${third[0]!.linkedIssueId}`, { status: "done" });
  await events.sweep();
  step("done without an ack -> the range is offered again (a try counted)");

  // The profile: steady ingest; wake on each append deadline and a sweep each 5 s; a fake agent reads, acks and closes each task.
  const seconds = Number(process.env.V3_PROFILE_S ?? 180), rate = Number(process.env.V3_RATE ?? 100);
  // Issues closed before the profile don't count; the one the last sweep opened (the range offered again) is the profile's first.
  const before = new Set<string>();
  for (const r of await runsOf(triage.id)) if (r.linkedIssueId && ["done", "cancelled"].includes((await issue(r.linkedIssueId))!.status)) before.add(r.linkedIssueId);
  let maxOpen = 0, attempts = 0;
  const handled = new Set<string>();
  const end = Date.now() + seconds * 1000;
  let lastSweep = 0;
  while (Date.now() < end) {
    await post(rate);
    await events.wake();
    if (Date.now() - lastSweep > 5000) { await events.sweep(); lastSweep = Date.now(); }
    const live = (await runsOf(triage.id)).filter((r) => r.linkedIssueId && !before.has(r.linkedIssueId));
    attempts = live.length;
    let open = 0;
    for (const r of live) {
      const st = (await issue(r.linkedIssueId!))!.status;
      if (!["done", "cancelled"].includes(st)) open++;
      if (handled.has(r.linkedIssueId!)) continue;
      handled.add(r.linkedIssueId!);
      const j = { task: r.linkedIssueId!, agent: agent.id, routine: "slack-triage" };
      let a: number | undefined;
      for (;;) { const p = await events.range(j, a) as any; if ("none" in p) break; a = p.next; await events.ack(j, p.next); if (p.done) break; }
      await ok("PATCH", `/api/issues/${r.linkedIssueId}`, { status: "done" });
    }
    maxOpen = Math.max(maxOpen, open);
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.log(`      runs: ${JSON.stringify((await runsOf(triage.id)).slice(0, 8).map((r) => [r.status, r.linkedIssueId?.slice(0, 8), r.idempotencyKey?.slice(-12)]))}`);
  const keys = (await runsOf(triage.id)).filter((r) => r.linkedIssueId && !before.has(r.linkedIssueId)).map((r) => r.idempotencyKey);
  assert.ok(maxOpen <= 1, `at most one run in flight (saw ${maxOpen})`);
  assert.equal(new Set(keys).size, keys.length, "every issue is its own range attempt");
  console.log(`  PAPERCLIP ROW: ${seconds}s at ${rate}/s (${seconds * rate} events): ${attempts} runs, max ${maxOpen} in flight, ${keys.length} issues for ${new Set(keys).size} range attempts`);
  events.close();
  await store.close();
}
