import { writeDigest } from "@aidenhq/core-sdk";
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { cutoverPart } from "../../src/cutover/index.ts";
import { createTask } from "../../src/work/index.ts";
import { TaskId, WriteId } from "../../src/kinds/index.ts";
import { world } from "../fixture.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

// K97: before the cutover's resume path goes, an imported write still waiting to be sent is settled once at start: cancelled when
// asked about, refused as an intent, its self-task closed and the owner told; anything else carried stays as it was.
test("the imported writes still waiting to be sent are settled at start, and nothing else carried changes", async () => {
  const x = await world();
  cleanups.push(() => x.close());
  const agent = await x.agent("mailer");
  const legacyTask = await x.task(agent, { title: "legacy task" });
  await x.settled(legacyTask);
  const self = (title: string) => x.tx((w) => createTask(w, { title, assignee: { agent }, parent: legacyTask, by: { kind: "system" }, authority: "owner", waiting: { kind: "reply", wait: `test:${title}`, requester: { kind: "owner" } } }));
  const imported = async (o: { key: string; state: "intent" | "awaiting_decision" | "unknown" | "delivered"; holder?: TaskId; decision?: "pending" | "approved" }) => {
    const id = WriteId.parse(randomUUID());
    const args = { text: o.key };
    const digest = writeDigest({ connection: "chat", tool: "send", account: undefined, args });
    await x.tx((w) =>
      x.core.writes.importWrite(w.tx, w.ws, {
        id, legacy: `pc-${o.key}`, agent, task: legacyTask, ...(o.holder ? { holder: o.holder } : {}),
        request: { kind: "request", call: { connection: "chat", tool: "send", args }, account: undefined, args, rendered: undefined, digest, signed: null },
        effectKey: `import:write:${o.key}`, authority: "owner", state: o.state, at: new Date(),
        ...(o.decision ? { decision: { id: randomUUID(), state: o.decision, expiresAt: new Date(Date.now() - 1000), originKey: `import:write:${o.key}` } } : {}),
      }),
    );
    return id;
  };
  const askTask = await self("ask");
  const resumeTask = await self("resume");
  const asked = await imported({ key: "asked", state: "awaiting_decision", holder: askTask, decision: "pending" });
  const intent = await imported({ key: "intent", state: "intent", holder: resumeTask, decision: "approved" });
  const unknown = await imported({ key: "unknown", state: "unknown" });
  const sent = await imported({ key: "sent", state: "delivered" });

  const retire = () => cutoverPart.retireImports({ store: x.core.store, writes: x.core.writes, work: x.core.work });
  expect(await retire()).toBe(2);
  const state = async (id: string) => (await x.q("select state from core.writes where id = $1", [id]))[0]?.state;
  expect([await state(asked), await state(intent), await state(unknown), await state(sent)]).toEqual(["cancelled", "refused", "unknown", "delivered"]);
  expect((await x.q("select state from core.decisions where write_id = $1", [asked]))[0]?.state).toBe("cancelled");
  for (const t of [askTask, resumeTask]) expect((await x.q("select status from core.tasks where id = $1", [t]))[0]?.status).toBe("cancelled");
  // The owner is told once per write, on the task it was made on.
  const told = await x.q("select task_id, body->>'dedupe_key' as key from events.log where source = 'import' and source_id like 'retired:%' order by position");
  expect(told).toEqual([{ task_id: legacyTask, key: `import:retired:${asked}` }, { task_id: legacyTask, key: `import:retired:${intent}` }]);
  // A second start finds nothing left, and the deadline pass has no pending decision on a moved write to trip on.
  expect(await retire()).toBe(0);
  await x.core.writes.reconcileSends();
});

test("a restart settles a carried write before the engine can run its queued self-task", async () => {
  // The first core is held: the self-task's run is queued and never claimed.
  const x = await world({ reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });
  const agent = await x.agent("mailer");
  const legacyTask = await x.task(agent, { title: "legacy task" });
  const id = WriteId.parse(randomUUID());
  const key = `import:write:${id}`;
  const self = await x.tx((w) => createTask(w, { title: "Send chat.send", assignee: { agent }, parent: legacyTask, markers: [key], by: { kind: "system" }, authority: "owner", input: { key, body: { kind: "import.resume" } } }));
  const args = { text: "hello" };
  const digest = writeDigest({ connection: "chat", tool: "send", account: undefined, args });
  await x.tx(async (w) => {
    await x.core.writes.importWrite(w.tx, w.ws, {
      id, legacy: "pc-queued", agent, task: legacyTask, holder: self,
      request: { kind: "request", call: { connection: "chat", tool: "send", args }, account: undefined, args, rendered: undefined, digest, signed: null },
      effectKey: key, authority: "owner", state: "intent", at: new Date(),
      decision: { id: randomUUID(), state: "approved", expiresAt: new Date(Date.now() + 3_600_000), originKey: key },
    });
    await w.tx.query("insert into cutover.obligations (workspace_id, key, store, legacy_state, disposition, task_id, payload) values ($1, $2, 'core', 'records.approved', 'imported', $3, $4)", [w.ws, key, self, JSON.stringify({ kind: "write", plan: "resume", write: id })]);
  });
  expect(await x.q("select 1 from core.pending where task_id = $1 and revision > acked", [self])).toHaveLength(1);
  await x.stop();
  const y = await world({ parts: { cutover: cutoverPart }, restart: { db: x.db, ws: x.ws, ownerId: x.ownerId } });
  cleanups.push(() => y.close());
  expect((await y.q("select state from core.writes where id = $1", [id]))[0]?.state).toBe("refused");
  expect((await y.q("select status from core.tasks where id = $1", [self]))[0]?.status).toBe("cancelled");
});
