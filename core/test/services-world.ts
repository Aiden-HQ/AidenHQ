// The agent services' shared world: a module that offers a service through a worker capability and an HTTP capability, on a
// running host, with helpers that record principals, policies, asks and releases and file a task bound to a policy. Every
// lane that builds on the request policy starts from it.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentId, Capability, Principal, RequestPolicy, TaskId } from "../src/kinds/index.ts";
import { recordAsk, recordPolicy, type NewPolicy } from "../src/policy/index.ts";
import { createTask } from "../src/work/index.ts";
import { hostWorld } from "./modhost-world.ts";

const OBJECT = "{ type: object }";
const MANIFEST = `protocol: 2
version: 1.0.0
core: ^3.6.0
name: svc
title: Services
description: A module whose agent offers a service to people other than the owner.
worker: { entry: src/main.ts }
agents:
  helper:
    name: Helper
    description: Answers other people through its offer.
    connections:
      svc: [slots, book, peek]
      svchttp: [lookup]
      core: write
    offers:
      scheduling:
        version: 1
        to: anyone
        brief: offers/scheduling.md
        uses: { svc.slots: anyone, svc.book: team, svchttp.lookup: team }
connections:
  svc:
    transport: { kind: worker }
    tools: { read: [slots, peek], write: [book] }
    sends: { book: { none: "books a meeting with the owner", visibility: external } }
    outside:
      slots: { version: 1, max: anyone, credential: owner, release: conversation, args: ${OBJECT}, releases: "Open slots.", result: ${OBJECT} }
      book: { version: 2, max: team, credential: owner, release: conversation, consequential: true, transitions: [book], args: ${OBJECT}, releases: "A booking confirmation.", result: ${OBJECT} }
  svchttp:
    transport: { kind: http, base: "https://svc.invalid", auth: { kind: none } }
    tools: { read: [lookup] }
    outside:
      lookup: { version: 1, max: team, credential: service, release: requester_only, args: ${OBJECT}, releases: "One record.", result: ${OBJECT} }
`;
// Every tool answers with what the host passed it, so a test reads the call's \`outside\` back from the result.
const MAIN = `import { defineModule } from "@aidenhq/core-sdk";
const echo = async (input, ctx) => ({ input, outside: ctx.call.outside ?? null, effectKey: ctx.call.effectKey ?? null });
export default defineModule({ tools: { svc: { slots: echo, book: echo, peek: echo }, svchttp: { lookup: echo } } });
`;

/** The offer's capabilities as a policy holds them. */
export const USES: Capability[] = [
  { name: "svc.slots", version: 1, tier: "anyone", release: "conversation", consequential: false, transitions: [] },
  { name: "svc.book", version: 2, tier: "team", release: "conversation", consequential: true, transitions: ["book"] },
];

export async function servicesWorld(o: Parameters<typeof hostWorld>[0] = {}) {
  const root = mkdtempSync(join(tmpdir(), "ahq-svc-"));
  mkdirSync(join(root, "svc", "src"), { recursive: true });
  mkdirSync(join(root, "svc", "offers"), { recursive: true });
  writeFileSync(join(root, "svc", "manifest.yaml"), MANIFEST);
  writeFileSync(join(root, "svc", "src", "main.ts"), MAIN);
  writeFileSync(join(root, "svc", "offers", "scheduling.md"), "Find a time with the owner.\n");
  mkdirSync(join(root, "svc", "agents", "helper"), { recursive: true });
  writeFileSync(join(root, "svc", "agents", "helper", "AGENTS.md"), "# Helper\n\nYou find times with the owner for the people who ask.\n");
  const h = await hostWorld({ ...o, dirs: { official: root, ...o.dirs } });
  await h.q("update core.connections set status = 'connected' where workspace_id = $1 and name in ('svc', 'svchttp')", [h.ws]);
  await h.host.refresh();
  const ws = h.ws;
  const principal = (id: string, team = false): Principal => ({ subject: { issuer: "slack:T1", id }, represents: null, org: team ? "T1" : null, email: null, team, verifiedAt: team ? new Date().toISOString() : null, delegation: null });
  /** A policy for `agent` (a `service` root by default, under the module's offer), or with `parent` its derived child. */
  const policy = (agent: AgentId, p: Partial<NewPolicy> = {}, parent?: RequestPolicy) =>
    h.tx((w) =>
      recordPolicy(
        w.tx,
        w.ws,
        {
          kind: "service",
          provenance: parent ? "derived" : "claim",
          principal: principal("U-asker"),
          agent,
          offer: p.kind === "background" ? null : { name: "scheduling", version: 1 },
          uses: p.kind === "background" ? [] : USES,
          gate: "none",
          context: "conversation",
          conversation: "slack|T1|C1|1.0",
          budget: { sender: "slack:T1:U-asker", conversation: "slack|T1|C1|1.0" },
          ...p,
        },
        parent,
      ),
    );
  const ask = (key: string, o2: { policy?: string; who?: Principal; position?: bigint } = {}) =>
    h.tx((w) => recordAsk(w.tx, w.ws, { key, position: o2.position ?? 1n, principal: o2.who ?? principal("U-asker"), conversation: "slack|T1|C1|1.0", message: key, at: new Date(), ...(o2.policy ? { policy: o2.policy } : {}) }));
  const release = (p: RequestPolicy, id: string, o2: { recipients?: string[]; attempt?: string } = {}) =>
    h.q("insert into core.request_releases (workspace_id, id, policy_id, attempt_id, capability, version, resource, tier, recipients) values ($1, $2, $3, $4, 'svc.slots', 1, 'calendar:owner', 'anyone', $5)", [ws, id, p.id, o2.attempt ?? null, o2.recipients ?? null]);
  /** A task for `agent` whose first input (and so its work item and attempt) carries `policy` and `ask`. */
  const boundTask = (agent: AgentId, p: RequestPolicy, askId: string | null = null): Promise<TaskId> =>
    h.tx((w) => createTask(w, { title: "A request", body: "Answer it.", assignee: { agent }, by: { kind: "system" }, authority: "external", provenance: { policy: p.id, ask: askId } }));
  const helper = async (): Promise<AgentId> => (await h.q("select id from core.agents where workspace_id = $1 and key = 'helper'", [ws]))[0]?.id;
  return { ...h, root, principal, policy, ask, release, boundTask, helper };
}
export type ServicesWorld = Awaited<ReturnType<typeof servicesWorld>>;
