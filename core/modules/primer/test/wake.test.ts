// A comment on a Primer document an agent published wakes that agent, on the real kernel: the publisher is found from the
// connection's own delivered writes, a closed task gets one "Revisions" task, and the connection's own replies wake nobody.
import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";
import type { TaskId } from "../../../src/kinds/index.ts";

const here = new URL("..", import.meta.url).pathname;
let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-primer-"));
  cpSync(here, join(dir, "primer"), { recursive: true, filter: (p) => !p.includes("/test") });
  mkdirSync(join(dir, "board"));
  writeFileSync(join(dir, "board", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: board\ntitle: board\ndescription: A stand-in for the board module.\n");
  return dir;
}

let n = 0;
async function setup() {
  const x = await hostWorld({ dirs: { official: root() }, livenessMs: 30_000, settings: { get: (_m, key) => (key === "primer_mcp_url" ? "https://primer.example.test/mcp" : undefined) } });
  h = x;
  if (!x.host.registry.modules.has("primer")) throw new Error(`primer did not load: ${JSON.stringify([...x.host.registry.refused])}`);
  await x.db.owner.tx(async (tx) => {
    await tx.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'primer', 'default', '2020-01-01')", [x.ws]);
  });
  const woken: string[] = [];
  const agent = await x.agent("architect");
  x.bodies.set(agent, async (a) => {
    woken.push(JSON.stringify(a.inputs));
    return {};
  });
  const task = await x.task(agent, { title: "Publish the design" });
  await until("the first run", async () => woken.length >= 1);
  // The delivered write that published document d1, and later replies the connection made itself.
  const attempt = String((await x.q("select id from core.attempts where task_id = $1 limit 1", [task]))[0]?.id);
  const write = (tool: string, outcome: string) =>
    x.q("insert into core.writes (workspace_id, attempt_id, task_id, agent_id, connection, tool, args, digest, effect_key, authority, state, outcome) values ($1, $2, $3, $4, 'primer', $5, '{}', 'd', $6, 'owner', 'delivered', $7)", [x.ws, attempt, task, agent, tool, `k${++n}`, JSON.stringify(outcome)]);
  await write("primer_create_document", "Created document d1 at https://primer.example.test/d/d1");
  const push = (frame: Record<string, unknown>) =>
    x.core.sources?.push(x.ws, { source: "primer", account: "default" }, { type: "primer.event", payload: { account: "default", frame, id: String(++n) } }, { via: "replay" });
  const comment = (doc: string, c: string) => push({ type: "primer.comment.created", document_id: doc, comment_id: c, thread_id: `th-${c}`, author_id: "u_someone" });
  const settle = (what: string, check: () => Promise<boolean>) => until(what, async () => (await x.core.pass(), check()), 30_000);
  return { x, agent, task, woken, write, push, comment, settle };
}

// Passes made while a write stays in flight, each after the deferral's retry time (the deferral is what is under test, so real time must pass).
async function held(s: Awaited<ReturnType<typeof setup>>, passes: number): Promise<void> {
  for (let i = 0; i < passes; i++) {
    const at = Date.now() + 1100;
    await until("the retry time", async () => (await s.x.core.pass(), Date.now() >= at));
  }
}

test("a comment on a document an agent published wakes that agent on its task, once per comment, and the connection's own reply wakes nobody", async () => {
  const s = await setup();
  await s.comment("d1", "c1");
  await s.settle("the publisher wakes", async () => s.woken.length === 2);
  expect(s.woken[1]).toContain("New comment on Primer document d1 (thread th-c1, comment c1)");
  // The connection's own reply comes back as a comment: a write of its answered with that id.
  await s.write("primer_reply_to_thread", "Replied: comment c2 in thread th-c1");
  await s.comment("d1", "c2");
  // The reply's own comment can beat the record of the write that made it: the batch waits for that write's receipt, then matches the id it returned.
  await s.write("primer_reply_to_thread", "").then(() => s.x.q("update core.writes set state = 'sending', outcome = null, args = '{\"document_id\":\"d1\"}' where tool = 'primer_reply_to_thread' and outcome = '\"\"'"));
  const late = s.comment("d1", "c5");
  await held(s, 1);
  expect(s.woken).toHaveLength(2);
  await s.x.q("update core.writes set state = 'delivered', outcome = '\"Replied: comment c5\"' where tool = 'primer_reply_to_thread' and state = 'sending'");
  await late;
  // A document nobody here published wakes nobody.
  await s.comment("d9", "c3");
  await s.x.core.pass();
  await new Promise((r) => setTimeout(r, 1500));
  await s.x.core.pass();
  expect(s.woken).toHaveLength(2);
  // People's live edits wake it too; an agent's own versions (not automatic) do not.
  await s.push({ type: "primer.version.published", document_id: "d1", version_id: "v5", automatic: true, author_id: "u_editor" });
  await s.push({ type: "primer.version.published", document_id: "d1", version_id: "v6", automatic: false, author_id: "u_agent" });
  await s.settle("the edit wakes it", async () => s.woken.length === 3);
  expect(s.woken[2]).toContain("edited directly (checkpoint version v5)");
}, 120_000);

test("a document whose task is closed gets one Revisions task for its agent, which the next comment finds", async () => {
  const s = await setup();
  await s.x.q("update core.tasks set status = 'done' where id = $1", [s.task]);
  await s.comment("d1", "c1");
  await s.settle("the Revisions task", async () => (await s.x.q("select 1 from core.tasks where title = 'Revisions: d1'")).length === 1);
  const rev = (await s.x.q("select id, assignee_agent_id from core.tasks where title = 'Revisions: d1'"))[0];
  expect(rev?.assignee_agent_id).toBe(s.agent);
  expect((await s.x.q("select marker from core.task_markers where task_id = $1", [rev?.id as TaskId])).map((r) => r.marker)).toEqual(["primer:doc:d1"]);
  await s.settle("its first run", async () => s.woken.length >= 2);
  await s.comment("d1", "c4");
  await s.settle("the next comment reaches it", async () => s.woken.length >= 3);
  expect(await s.x.q("select 1 from core.tasks where title = 'Revisions: d1'")).toHaveLength(1);
}, 120_000);

test("a person's comment made while the agent's own write is in flight wakes the agent once the write settles; so does the echo of a write that ends unknown", async () => {
  const s = await setup();
  const inFlight = () => s.x.q("insert into core.writes (workspace_id, attempt_id, task_id, agent_id, connection, tool, args, digest, effect_key, authority, state) select $1, attempt_id, task_id, agent_id, 'primer', 'primer_reply_to_thread', '{\"document_id\":\"d1\"}', 'd', $2, 'owner', 'sending' from core.writes where tool = 'primer_create_document'", [s.x.ws, `fl${++n}`]);
  await inFlight();
  await s.comment("d1", "c7");
  // Held across several passes it is deferred, not failed: no try is counted, so the event is never set aside as poison.
  await held(s, 4);
  expect(s.woken).toHaveLength(1);
  expect(await s.x.q("select tries from core.subscriptions where module = 'primer' and handler = 'doc_activity'")).toEqual([{ tries: 0 }]);
  await s.x.q("update core.writes set state = 'delivered', outcome = '\"Replied: comment c6\"' where state = 'sending'");
  await s.settle("the person's comment wakes it", async () => s.woken.length === 2);
  expect(s.woken[1]).toContain("comment c7");
  await inFlight();
  await s.comment("d1", "c8");
  await s.x.q("update core.writes set state = 'unknown' where state = 'sending'");
  await s.settle("an echo with no receipt wakes it", async () => s.woken.length === 3);
}, 120_000);
