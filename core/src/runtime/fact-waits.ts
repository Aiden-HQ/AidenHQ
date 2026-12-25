import { randomUUID } from "node:crypto";
import { z } from "zod";
import { HostFns } from "@aidenhq/core-sdk";
import { Authority, TaskId, type AttemptRef, type WorkspaceId } from "../kinds/index.ts";
import { holds, lowest } from "../policy/index.ts";
import { declaresOwnerGranted, HostRefused, type LiveCall, type ModuleHost } from "../modhost/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { armFactWait, askAndWait, askOpen, endFactWaits, moduleAskKey, settleAsk, type WorkDeps } from "../work/index.ts";

const Attempt = z.object({ work_item: z.string().nullable(), authority: Authority, bound: z.boolean() });

// `waits.arm` / `waits.end`: a module's typed wait. A tool's run arms a wait for its own task under a key of the module's choosing;
// the module ends it, with a one-line outcome, when the fact it owns happens. The source is always the calling module, so a module
// only ever ends its own waits. The end wakes the waiting task's agent once, in the same transaction that ends the wait.
// `owner.ask` / `owner.settle`: the same for a question to the owner, answered in words or by the module's own page. What a module
// whose tools need the owner's own work (`tools.owner_granted`) waits for lets that work go on, so the wake keeps the run's authority.
export function bindFactWaits(host: ModuleHost, d: { store: Store; ws: WorkspaceId; work: WorkDeps; board?: string }): void {
  const Arm = HostFns["waits.arm"].args;
  const End = HostFns["waits.end"].args;
  const Ask = HostFns["owner.ask"].args;
  const Settle = HostFns["owner.settle"].args;
  const Open = HostFns["owner.waiting"].args;
  const boot = randomUUID();
  const ownerGranted = (m: LiveCall["module"]) => declaresOwnerGranted(m.manifest);
  // The call's own attempt, its task locked: the call may have outlived it, and only the attempt that still holds the task waits it.
  const held = async (tx: Tx, ref: AttemptRef) => {
    const task = TaskId.parse(ref.task);
    await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [d.ws, task]);
    if (!(await holds(tx, ref))) throw new HostRefused("this attempt no longer holds its task");
    const row = Attempt.parse((await tx.query("select work_item, authority, policy_id is not null or ask_id is not null as bound from core.attempts where workspace_id = $1 and id = $2", [d.ws, ref.attempt])).rows[0]);
    // Work someone else's request is behind never carries on as the owner's.
    return { task, item: row.work_item, authority: row.bound ? ("external" as const) : lowest([ref.authority, row.authority]) };
  };
  host.registerHostFn(
    "waits.arm",
    Arm,
    async (call, args) => {
      const a = Arm.parse(args);
      const ref = call.ref;
      if (!ref) throw new HostRefused("only an agent's own call arms a wait: it waits that call's task");
      if (a.resume && !ownerGranted(call.module)) throw new HostRefused("resume is for a module whose tools the owner grants (tools.owner_granted)");
      return d.store.tx(async (tx) => {
        const at = await held(tx, ref);
        return { armed: await armFactWait({ ...d.work, tx, ws: d.ws }, at.task, { source: call.module.name, key: a.key, label: a.label, ...(at.item ? { item: at.item } : {}), ...(a.resume ? { authority: at.authority } : {}) }) };
      });
    },
    () => true,
  );
  host.registerHostFn(
    "waits.end",
    End,
    async (call, args) => {
      const a = End.parse(args);
      return d.store.tx(async (tx) => ({ ended: await endFactWaits({ ...d.work, tx, ws: d.ws }, { source: call.module.name, key: a.key, outcome: a.outcome }) }));
    },
    () => true,
  );
  host.registerHostFn(
    "owner.ask",
    Ask,
    async (call, args) => {
      const a = Ask.parse(args);
      const ref = call.ref;
      if (!ref) throw new HostRefused("only an agent's own call asks the owner: the answer wakes that call's task");
      if (!call.module.manifest.pages || !Object.hasOwn(call.module.manifest.pages, a.page.id)) throw new HostRefused(`${a.page.id} is not a page of ${call.module.name}`);
      return d.store.tx(async (tx) => {
        const at = await held(tx, ref);
        if (at.authority !== "owner" || !at.item) throw new HostRefused("only the owner's own work asks them this way");
        const w = { ...d.work, tx, ws: d.ws };
        const number = z.coerce.number().parse((await tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [d.ws, at.task])).rows[0]?.number);
        const link = `[${a.page.label}](${d.board ?? ""}${d.board ? "/" : ""}#/agents/m/${a.page.id})`;
        const by = { actor: { kind: "agent" as const, agent: ref.agent, attempt: ref.attempt }, authority: at.authority, effect: { key: moduleAskKey(call.module.name, a.key), item: at.item } };
        const no = await askAndWait(w, by, { id: at.task, number }, { question: `${a.question}\n\n${link}`, route: { ownerCall: true }, asker: call.module.name });
        return no ? { asked: false, why: no.why } : { asked: true };
      });
    },
    ownerGranted,
  );
  host.registerHostFn(
    "owner.settle",
    Settle,
    async (call, args) => {
      const a = Settle.parse(args);
      return d.store.tx(async (tx) => ({ settled: await settleAsk({ ...d.work, tx, ws: d.ws }, call.module.name, TaskId.parse(a.task), a) }));
    },
    ownerGranted,
  );
  host.registerHostFn(
    "owner.waiting",
    Open,
    async (call, args) => {
      const a = Open.parse(args);
      return d.store.tx(async (tx) => ({ waiting: await askOpen({ ...d.work, tx, ws: d.ws }, call.module.name, TaskId.parse(a.task), a.key) }));
    },
    ownerGranted,
  );
  host.registerHostFn("kernel.boot", HostFns["kernel.boot"].args, async () => ({ id: boot }), () => true, true);
}
