// From a scan to a fix task that closes itself: findings judged through the module's own tools, and their tasks filed by the
// kernel's real consumer.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { append } from "../../../src/events/index.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { saveSetting } from "../../../test/module-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { until } from "../../../test/until.ts";
import { record } from "../src/record.ts";
import { parseResult } from "../src/result.ts";
import { placeOf } from "../src/settle.ts";
import { securityWorld } from "./world.ts";

type Row = Record<string, unknown>;
let h: HostWorld;
const sql = async (x: HostWorld, text: string, params: unknown[] = []): Promise<Row[]> => (await x.db.owner.pool.query(text, params)).rows;
/** The Maintainer's entry for fleet/closed: whether it takes security fix pull requests. */
const securityPrs = (x: HostWorld, on: unknown) => saveSetting(x, "maintainer_repos", { repos: [{ repo: "Fleet/Closed", security_prs: on }] });
const fresh = sharedWorld(() => securityWorld(), async (x) => {
  await saveSetting(x, "github_fleet_org", "fleet");
  await securityPrs(x, false);
  // A round recorded just now, which read each app's repository, keeps a tick from starting another.
  await sql(x, "insert into mod_security.rounds (started_at, recorded_at) values (now(), now())");
  await sql(x, "insert into mod_security.scans (round, target, repo, sha, status) select max(id), 'app:notes', 'fleet/notes', 'a', 'done' from mod_security.rounds union all select max(id), 'app:closed', 'fleet/closed', 'a', 'done' from mod_security.rounds");
});

const finding = (target: string, vuln: string, over: Row = {}) => ({ target, package: "openssl", version: "3.0.1", vuln_id: vuln, finding_id: `${target}|${vuln}`, target_kind: "app", severity: "high", fixed_version: "3.0.2", fix_state: "fixed", ...over });
/** One scan pass, in one transaction as a round records it: each target's whole list. A target left out has left the scan. */
async function scan(targets: Record<string, Row[]>, zerowire: Row[] = []): Promise<void> {
  const c = await h.db.owner.pool.connect();
  try {
    await c.query("set search_path to mod_security");
    await c.query("begin");
    await record((sql, params = []) => c.query(sql, params).then((r) => ({ rows: r.rows, rowCount: r.rowCount ?? 0 })), parseResult({ finishedAt: new Date().toISOString(), imagesComplete: true, targets: Object.entries(targets).map(([target, findings]) => ({ target, findings })), zerowire }), new Date());
    await c.query("commit");
  } finally {
    c.release();
  }
}
async function tool(name: string, args: Row = {}): Promise<Row> {
  const r = await h.host.workers.invoke("security", `tool:security.${name}`, args, 20_000, { bound: { connection: "security", account: "default" } });
  if (!("ok" in r)) throw new Error(r.why);
  return r.value as Row;
}
const next = (after?: unknown) => tool("finding_next", after === undefined ? {} : { after });
const judge = (g: Row, over: Row = {}) => tool("finding_verdict", { evidence_version: g.evidence_version, verdict: "confirmed", reason: "it terminates TLS", change: "bump openssl to 3.0.2", ...over });
const targetsOf = (g: Row) => (g.targets as Row[]).map((t) => t.target);
// The kernel delivers all there is, and what those deliveries log in turn.
const deliver = () => until("security's events are delivered", async () => {
  await h.core.pass();
  return (await sql(h, "select 1 from core.subscriptions where workspace_id = $1 and module = 'security' and position < (select max(position) from events.log where workspace_id = $1)", [h.ws])).length === 0 || undefined;
}, 20_000);
const tick = async () => {
  await h.core.store.tx((tx) => append(tx, h.ws, { source: "security", sourceId: `tick:${randomUUID()}`, kind: "security.tick", actor: { kind: "system" }, body: {} }));
  await deliver();
};
const tasks = () => sql(h, 
  `select t.title, t.body, t.status, t.priority, a.key as agent, t.assignee_user_id is not null as owner, (select count(*)::int from core.comments c where c.task_id = t.id) as comments, t.id
     from core.tasks t left join core.agents a on a.id = t.assignee_agent_id where 'security' = any(t.labels) order by t.number`);
/** What migration 0019 owes, over a store that has fixes. */
const upgradePlaces = async () => {
  const migration = readFileSync(new URL("../migrations/0019_fix_place.sql", import.meta.url), "utf8");
  await sql(h, `set search_path to mod_security; ${migration.slice(migration.indexOf("insert into follow_ups"))}; reset search_path`);
};
const owed = async () => (await sql(h, "select count(*)::int as n from mod_security.follow_ups"))[0]?.n;

test("the queue gives one vulnerability across its targets, exploited first; a verdict binds to the evidence read, and new exploitation brings a judged one back", async () => {
  h = await fresh();
  const all = (over: Row = {}) => ({
    "app:notes": [finding("app:notes", "CVE-1"), finding("app:notes", "CVE-2", { severity: "critical", ...over }), finding("app:notes", "CVE-3", { severity: "medium", kev: true, kev_added: "2026-12-01" }), finding("app:notes", "CVE-4", { severity: "medium" })],
    "app:closed": [finding("app:closed", "CVE-1")],
  });
  await scan(all());
  const kev = await next();
  expect(kev).toMatchObject({ waiting: 3, vuln_id: "CVE-3", exploited: true, kev: true });
  // Passed over, a group stays in the queue for the next run.
  const critical = await next(kev.evidence_version);
  expect(critical).toMatchObject({ waiting: 2, vuln_id: "CVE-2" });
  const shared = await next(critical.evidence_version);
  expect(targetsOf(shared)).toEqual(["app:closed", "app:notes"]);
  expect(await next(shared.evidence_version)).toEqual({ waiting: 0 });
  expect(await next()).toMatchObject({ vuln_id: "CVE-3" });

  // One target judged alone leaves the other waiting, and that version is spent.
  expect(await judge(shared, { verdict: "not-affected", change: undefined, targets: ["app:closed"] })).toMatchObject({ targets: ["app:closed"], waiting: 3 });
  await expect(judge(shared)).rejects.toThrow("nothing was recorded");
  const rest = await next(critical.evidence_version);
  expect(targetsOf(rest)).toEqual(["app:notes"]);
  expect(rest.judged).toMatchObject([{ target: "app:closed", verdict: "not-affected" }]);
  await expect(judge(rest, { change: undefined })).rejects.toThrow("the change that fixes it");
  await judge(rest);

  // A scan changed the evidence, or a briefing came, between the read and the verdict.
  await scan(all({ fixed_version: "3.0.3" }));
  await expect(judge(critical)).rejects.toThrow("the evidence changed");
  const read = await next(kev.evidence_version);
  await scan(all({ fixed_version: "3.0.3" }), [{ guid: "zw-2", title: "CVE-2 exploited", cves: ["CVE-2"], exploitation: "Exploited in the wild." }]);
  await expect(judge(read)).rejects.toThrow("the evidence changed");
  for (let g = await next(); g.waiting; g = await next()) await judge(g);

  // A judged finding comes back for a briefing its verdict did not see, which alone marks nothing exploited, and once CISA lists it or its EPSS is high.
  await scan(all({ fixed_version: "3.0.3" }), [{ guid: "zw-1", title: "CVE-1", cves: ["CVE-1"], exploitation: "No exploitation was seen." }]);
  expect(await next()).toMatchObject({ waiting: 1, vuln_id: "CVE-1", exploited: false, briefings: [{ exploitation: "No exploitation was seen." }] });
  for (let g = await next(); g.waiting; g = await next()) await judge(g);
  const later = all({ fixed_version: "3.0.3", kev: true, kev_added: "2026-12-20" });
  later["app:notes"][3] = finding("app:notes", "CVE-4", { severity: "medium", epss: 0.4 });
  await scan(later);
  const back = await next();
  expect(back).toMatchObject({ waiting: 2, vuln_id: "CVE-2" });
  expect(await next(back.evidence_version)).toMatchObject({ vuln_id: "CVE-4", epss: 0.4 });
});

test("a target's confirmed findings are one fix task: never a second after a lost step, open while any is unproven, closed by the scan that clears the last", async () => {
  h = await fresh();
  const [one, two] = [finding("app:notes", "CVE-1"), finding("app:notes", "CVE-2")];
  await scan({ "app:notes": [one, two] });
  await judge(await next());
  // The queue isn't empty, so nothing is filed yet; the tick files what a run cut short left.
  await deliver();
  expect(await tasks()).toEqual([]);
  await tick();
  expect(await tasks()).toMatchObject([{ title: "Security fix: app:notes", agent: "security-watch", status: "open", body: expect.stringContaining("fleet/notes") }]);
  await judge(await next());
  await deliver();
  const [task, ...others] = await tasks();
  expect(others).toEqual([]);
  expect(task).toMatchObject({ comments: 1 });
  expect(task?.body).toContain("CVE-1");
  expect(task?.body).toContain("CVE-2");
  expect(await h.host.workers.invoke("security", "hook:waits", { task: task?.id }, 20_000, {})).toEqual({ ok: true, value: { armed: true } });

  // The debt is forgotten only once the task shows it, so a pass that ran again files nothing, even with the task closed since.
  const debt = (await sql(h, "select target, whose, rev::text as rev, news from mod_security.follow_ups"))[0];
  await tick();
  expect(await owed()).toBe(0);
  await sql(h, "insert into mod_security.follow_ups (target, whose, rev, news) values ($1, $2, $3, $4)", [debt?.target, debt?.whose, debt?.rev, debt?.news]);
  await sql(h, "update core.tasks set status = 'done' where id = $1", [task?.id]);
  await tick();
  expect(await tasks()).toHaveLength(1);
  expect(await owed()).toBe(0);
  await sql(h, "update core.tasks set status = 'open' where id = $1", [task?.id]);

  // One resolved: the task stays, for the other.
  await scan({ "app:notes": [two] });
  await tick();
  const [left] = await tasks();
  expect(left).toMatchObject({ status: "open", comments: 1 });
  expect(left?.body).not.toContain("CVE-1");
  // The app left the scan: no proof of a fix, so the task stays and its holder hears why.
  await scan({ "app:other": [] });
  await tick();
  expect(await tasks()).toMatchObject([{ status: "open", comments: 2, body: expect.stringContaining("its target left the scan") }]);
  // Scanned again without it: that is proof.
  await scan({ "app:notes": [] });
  await tick();
  expect(await tasks()).toMatchObject([{ status: "done" }]);
});

test("where security fixes may not be pull requests, and where the call is the owner's, the finding goes to the owner's board alone", async () => {
  h = await fresh();
  await scan({ "app:closed": [finding("app:closed", "CVE-1"), finding("app:closed", "CVE-2")] });
  // While the repository's setting can't be read, nothing is filed anywhere.
  await securityPrs(h, "unreadable");
  await judge(await next());
  await judge(await next(), { whose: "owner", change: "accept the risk, or drop the TLS port" });
  await deliver();
  expect(await tasks()).toMatchObject([{ title: "Security decision: app:closed", owner: true, agent: null, body: expect.stringContaining("drop the TLS port") }]);
  await securityPrs(h, false);
  await tick();
  expect(await tasks()).toMatchObject([{ title: "Security decision: app:closed" }, { title: "Private security fix: app:closed", owner: true, agent: null, body: expect.stringContaining("fleet/closed takes no security fix pull requests") }]);
  const notices = await sql(h, "select body->>'kind' as kind, body->>'text' as text from events.log where workspace_id = $1 and kind = 'notice.owner' and body->>'text' like '%app:closed%' order by position", [h.ws]);
  expect(notices.map((n) => n.kind)).toEqual(["decision", "info"]);

  // The owner turns them on, then off again: the fix moves with the setting, and each move to the owner is said.
  const fixes = async () => (await tasks()).filter((t) => t.title !== "Security decision: app:closed").map((t) => [t.title, t.owner, t.status]);
  await securityPrs(h, true);
  await tick();
  expect(await fixes()).toEqual([["Private security fix: app:closed", true, "cancelled"], ["Security fix: app:closed", false, "open"]]);
  await securityPrs(h, false);
  await tick();
  await tick();
  expect(await fixes()).toEqual([["Private security fix: app:closed", true, "cancelled"], ["Security fix: app:closed", false, "cancelled"], ["Private security fix: app:closed", true, "open"]]);
  expect(await sql(h, "select 1 from events.log where workspace_id = $1 and kind = 'notice.owner' and body->>'text' like 'Private security fix: app:closed%'", [h.ws])).toHaveLength(2);
  expect(await owed()).toBe(0);

  // An app that left the scan long ago has no repository on record any more: its private fix stays private.
  await sql(h, "delete from mod_security.scans where target = 'app:closed'");
  await tick();
  expect((await fixes()).at(-1)).toEqual(["Private security fix: app:closed", true, "open"]);
  expect(await fixes()).toHaveLength(3);
});

test("an image keeps one fix task and its verdicts across digests, until one scans clean", async () => {
  h = await fresh();
  const image = (n: number, ...vulns: string[]) => ({ [`image:web@sha256:${n}`]: vulns.map((v) => finding(`image:web@sha256:${n}`, v)) });
  const state = async () => (await tasks()).map((t) => [t.title, t.status]);
  await scan(image(1, "CVE-1", "CVE-2"));
  for (let g = await next(); g.waiting; g = await next()) await judge(g);
  await tick();
  expect(await state()).toEqual([["Security fix: image:web", "open"]]);
  await scan(image(2, "CVE-2"));
  await tick();
  // The same task goes on for the next digest, and what was judged is not judged again.
  expect(await state()).toEqual([["Security fix: image:web", "open"]]);
  expect(String((await tasks())[0]?.body)).not.toContain("CVE-1");
  expect(await next()).toEqual({ waiting: 0 });
  await scan(image(3));
  await tick();
  expect(await state()).toEqual([["Security fix: image:web", "done"]]);
});

test("a replacement image keeps a finding out of its fix task only while its not-affected verdict holds", async () => {
  h = await fresh();
  const [old, now] = ["image:web@sha256:1", "image:web@sha256:2"];
  const vulns = ["CVE-1", "CVE-2"];
  await scan({ [old]: vulns.map((v) => finding(old, v)), [now]: vulns.map((v) => finding(now, v)) });
  for (let g = await next(); g.waiting; g = await next()) await judge(g);
  await sql(h, "update mod_security.findings set fix = null, fix_change = null, verdict = 'not-affected', verdict_at = now() - case vuln_id when 'CVE-1' then interval '31 days' else interval '1 day' end where target = $1", [now]);
  await scan({ [now]: vulns.map((v) => finding(now, v)) });
  expect((await sql(h, "select vuln_id, fix from mod_security.findings where target = $1 order by vuln_id", [now])).map((r) => [r.vuln_id, r.fix])).toEqual([["CVE-1", "fleet"], ["CVE-2", null]]);
});

test("a verdict follows its image only while the finding is as it was judged, and keeps its date", async () => {
  h = await fresh();
  const image = (n: number, over: Row = {}) => ({ [`image:web:v${n}@sha256:${n}`]: [finding(`image:web:v${n}@sha256:${n}`, "CVE-1"), finding(`image:web:v${n}@sha256:${n}`, "CVE-2", over)] });
  await scan(image(1));
  for (let g = await next(); g.waiting; g = await next()) await judge(g, { verdict: "not-affected", change: undefined });
  await sql(h, "update mod_security.findings set verdict_at = now() - interval '29 days'");
  await scan(image(2, { fixed_version: "3.0.9" }));
  expect(await next()).toMatchObject({ waiting: 1, vuln_id: "CVE-2" });
  expect(await sql(h, "select verdict_at < now() - interval '28 days' as old from mod_security.findings where present and verdict is not null")).toEqual([{ old: true }]);
  // A briefing the verdict did not see brings it back on the next digest too.
  await scan(image(2, { fixed_version: "3.0.9" }), [{ guid: "zw-9", title: "CVE-1", cves: ["CVE-1"], exploitation: "Exploited." }]);
  await scan(image(3, { fixed_version: "3.0.9" }));
  expect(await next()).toMatchObject({ waiting: 2 });
  // So does one that became likely to be exploited in the scan that brought the digest.
  for (let g = await next(); g.waiting; g = await next()) await judge(g, { verdict: "not-affected", change: undefined });
  await scan(image(4, { fixed_version: "3.0.9", epss: 0.4 }));
  expect(await next()).toMatchObject({ waiting: 1, vuln_id: "CVE-2", exploited: true });
  // Or one whose package is somewhere new.
  await scan(image(5, { fixed_version: "3.0.9", epss: 0.4 }));
  for (let g = await next(); g.waiting; g = await next()) await judge(g, { verdict: "not-affected", change: undefined });
  await scan(image(6, { fixed_version: "3.0.9", epss: 0.4, locations: ["/app/server"] }));
  expect(await next()).toMatchObject({ waiting: 1, vuln_id: "CVE-2" });
});

test("two digests judged apart keep the fix when one image replaces both", async () => {
  h = await fresh();
  const t = (n: number) => `image:web@sha256:${n}`;
  await scan({ [t(1)]: [finding(t(1), "CVE-1")], [t(2)]: [finding(t(2), "CVE-1")] });
  await judge(await next(), { verdict: "not-affected", change: undefined, targets: [t(1)] });
  await judge(await next());
  await scan({ [t(3)]: [finding(t(3), "CVE-1")] });
  expect(await sql(h, "select verdict, fix from mod_security.findings where target = $1", [t(3)])).toEqual([{ verdict: "confirmed", fix: "fleet" }]);
});

test("a high finding waits for a judgment only once a release fixes it; a critical one always does", async () => {
  h = await fresh();
  const list = (fix: string | null) => ({ host: [finding("host", "CVE-1", { fixed_version: fix, fix_state: fix ? "fixed" : "not-fixed" }), finding("host", "CVE-2", { severity: "critical", fixed_version: null, fix_state: "not-fixed" })] });
  await scan(list(null));
  expect(await next()).toMatchObject({ waiting: 1, vuln_id: "CVE-2" });
  await scan(list("3.0.2"));
  expect(await next()).toMatchObject({ waiting: 2 });
});

test("an upgrade moves the fix tasks of an image's digests to its one task", async () => {
  h = await fresh();
  const targets = ["image:ghcr.io/aiden-hq/aidenhq:v1@sha256:1", "image:host:5000/web@sha256:2", "image:sha256:abc", "image:db:17", "image:plain@sha256:3", "host", "app:notes"];
  await scan(Object.fromEntries(targets.map((t) => [t, [finding(t, "CVE-1")]])));
  expect((await sql(h, "select target, place from mod_security.findings order by target")).map((r) => [r.target, r.place])).toEqual([...targets].sort().map((t) => [t, placeOf(t)]));
  await judge(await next());
  const [first] = targets;
  await sql(h, "delete from mod_security.follow_ups");
  const agent = (await sql(h, "select id from core.agents where key = 'security-watch'"))[0]?.id;
  const id = (await sql(h, `insert into core.tasks (workspace_id, number, title, status, created_by, created_authority, assignee_agent_id, filed_by) values ($1, 9001, 'old', 'open', '{"kind":"system"}', 'owner', $2, 'security') returning id`, [h.ws, agent]))[0]?.id;
  await sql(h, "insert into core.task_markers (workspace_id, task_id, marker, filer, role) values ($1, $2, $3, 'security', 'owner')", [h.ws, id, `security:fix:fleet:${first}`]);
  await upgradePlaces();
  // The old task stays while its replacement can't be filed.
  await saveSetting(h, "github_product_repo", "fleet/product");
  await securityPrs(h, "unreadable");
  await tick();
  expect(await sql(h, "select status from core.tasks where number = 9001")).toEqual([{ status: "open" }]);
  await securityPrs(h, false);
  await tick();
  await tick();
  expect(await sql(h, "select status from core.tasks where number = 9001")).toEqual([{ status: "cancelled" }]);
  expect((await tasks()).map((t) => [t.title, t.status]).sort()).toEqual(targets.map((t) => [`Security fix: ${placeOf(t)}`, "open"]).sort());
  expect(await owed()).toBe(0);
});

test("a scan that leaves something to judge wakes the triage run at once, not at a slot", async () => {
  h = await fresh();
  await h.core.store.tx((tx) => append(tx, h.ws, { source: "security", sourceId: "scan:round:1", kind: "security.scan_done", actor: { kind: "connector", connection: "security", externalId: "", attestedOwner: false }, body: { resource: "scan", written: 1 } }));
  const run = await until("the triage run is owed", async () => {
    await h.core.pass();
    return (await sql(h, "select t.title, w.due_at <= now() as due from core.pending w join core.tasks t on t.id = w.task_id join core.agents a on a.id = t.assignee_agent_id where a.key = 'security-watch'"))[0];
  });
  expect(run).toEqual({ title: "Security scan triage", due: true });
});

test("an upgrade gives each target with confirmed findings its fix task, then closes the old tasks once, leaving the owner's alone", async () => {
  h = await fresh();
  const many = Array.from({ length: 120 }, (_, i) => finding("app:notes", `CVE-${i}`, { package: `lib${i % 3}` }));
  await scan({ "app:notes": many, "image:web@sha256:1": [finding("image:web@sha256:1", "CVE-1")], "app:mine": [finding("app:mine", "CVE-1")], "app:new": [finding("app:new", "CVE-1")] });
  await sql(h, "update mod_security.findings set verdict = 'confirmed', verdict_reason = repeat('reachable ', 200), verdict_by = 'security-watch', verdict_at = now() where target <> 'app:new'");
  const agent = (await sql(h, "select id from core.agents where key = 'security-watch'"))[0]?.id;
  const owner = (await sql(h, "select id from core.users where role = 'owner'"))[0]?.id;
  const old = async (number: number, marker: string, o: { owner?: boolean; module?: boolean } = {}) => {
    const id = (await sql(h, `insert into core.tasks (workspace_id, number, title, status, created_by, created_authority, assignee_agent_id, assignee_user_id, filed_by)
      values ($1, $2, $3, 'open', '{"kind":"system"}', 'owner', $4, $5, $6) returning id`, [h.ws, number, marker, o.owner ? null : agent, o.owner ? owner : null, o.module ? "security" : null]))[0]?.id;
    await sql(h, "insert into core.task_markers (workspace_id, task_id, marker) values ($1, $2, $3)", [h.ws, id, marker]);
    if (o.module) await sql(h, "insert into core.task_markers (workspace_id, task_id, marker, filer, role) values ($1, $2, 'finding-group:abc', 'security', 'owner')", [h.ws, id]);
  };
  await old(9001, "finding:app:notes|CVE-1", { module: true });
  await old(9002, "source:security:target:app:notes");
  await old(9003, "security:parked:image:web/sha256:1");
  await old(9004, "source:security:private:app:mine", { owner: true });
  await old(9005, "security:weekly:2026-W52", { owner: true });
  // The migrations' own statements, over a store that has verdicts.
  const migration = readFileSync(new URL("../migrations/0018_fixes.sql", import.meta.url), "utf8");
  await sql(h, `set search_path to mod_security; ${migration.slice(migration.indexOf("update findings set fix = 'fleet'")).replace(/^create table switchover.*$/m, "")}; reset search_path`);
  await upgradePlaces();
  const notices = async () => (await sql(h, "select count(*)::int as n from events.log where workspace_id = $1 and kind = 'notice.owner'", [h.ws]))[0]?.n;
  const before = await notices();
  for (let i = 0; i < 4; i++) await tick();

  const filed = await tasks();
  expect(filed.map((t) => [t.title, t.agent, t.status]).sort()).toEqual([
    ["Close the old security fix tasks", "security-watch", "open"],
    ["Security fix: app:notes", "security-watch", "open"],
    ["Security fix: image:web", "security-watch", "open"],
  ]);
  const body = String(filed.find((t) => t.title === "Security fix: app:notes")?.body);
  expect(body.match(/^\*\*Update lib\d to 3\.0\.2\*\*$/gm)).toHaveLength(3);
  expect(body).toContain("- and 35 more");
  expect(body.length).toBeLessThan(8_000);
  const cleanup = String(filed.find((t) => t.title === "Close the old security fix tasks")?.body);
  expect(cleanup.match(/T-\d+/g)?.sort()).toEqual(["T-9002", "T-9003"]);
  expect(await sql(h, "select number::int as number, status from core.tasks where number > 9000 and number < 9006 order by number")).toEqual([
    { number: 9001, status: "cancelled" }, { number: 9002, status: "open" }, { number: 9003, status: "open" }, { number: 9004, status: "open" }, { number: 9005, status: "open" },
  ]);
  expect(await notices()).toBe(before);
  expect(await sql(h, "select 1 from mod_security.switchover")).toEqual([]);
  expect(await owed()).toBe(0);
});
