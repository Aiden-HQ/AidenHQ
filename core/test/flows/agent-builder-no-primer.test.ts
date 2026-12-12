import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentId, WorkspaceId } from "../../src/kinds/index.ts";
import { reportStatus } from "../../src/modhost/index.ts";
import { fileVault } from "../file-vault.ts";
import { loopWorld, answer, type LoopWorld } from "../loop-world.ts";
import { officialOnly } from "../official-load.ts";

// Agent Architect does not need Primer: it loads without the module, and a Primer that is installed offers its review only
// while it is connected. The architect's real tool catalog (what its computer is served) is the evidence that chat review is
// the path that is reachable.

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

async function boot(modules: string[], without: string[] = []): Promise<LoopWorld> {
  const root = officialOnly(modules);
  for (const n of without) rmSync(join(root, n), { recursive: true, force: true });
  const vault = fileVault(mkdtempSync(join(tmpdir(), "ahq-architect-vault-")));
  await vault.put("agent_token_key", "k".repeat(48));
  await vault.put("send_auth_key", "send-auth-key-0123456789-0123456789");
  return loopWorld({ modules: { dirs: { official: root }, runDir: mkdtempSync(join(tmpdir(), "ahq-architect-run-")), vault, livenessMs: 30_000, credentials: { headers: async () => undefined } } });
}

/** The tool names the architect's computer is served for one more run. */
async function served(l: LoopWorld, title: string): Promise<string[]> {
  const architect = AgentId.parse((await l.q("select id from core.agents where key = 'architect'"))[0]?.id);
  l.replyAs(architect, { events: answer("ok") });
  const before = l.served(architect).length;
  const task = await l.task(architect, { title });
  await l.settled(task);
  return l.served(architect)[before] ?? [];
}

test("Agent Architect loads and reviews in chat with Primer absent", async () => {
  w = await boot(["agent-builder", "chief-of-staff", "engineering", "tasks"], ["primer"]);
  expect((await w.q("select state, why from core.modules where name = 'agent-builder'"))[0]).toMatchObject({ state: "loaded", why: null });
  const skills = (await w.q("select skills from core.agents where key = 'architect'"))[0]?.skills as string[];
  expect(skills).toContain("agent-builder.agent-build-flow");
  expect(skills).not.toContain("primer.primer-docs");
  const tools = await served(w, "design an agent");
  expect(tools).toContain("core__fleet_catalog");
  expect(tools.filter((t) => t.startsWith("primer__"))).toEqual([]);
}, 180_000);

test("Primer offers its review to Agent Architect only while it is connected", async () => {
  w = await boot(["agent-builder", "chief-of-staff", "engineering", "tasks", "primer", "board"]);
  const l = w;
  expect((await l.q("select skills from core.agents where key = 'architect'"))[0]?.skills).toContain("primer.primer-docs");
  const status = (await l.q("select status from core.connections where name = 'primer'"))[0]?.status;
  expect(status).toBe("needs_connect");
  expect((await served(l, "design one")).filter((t) => t.startsWith("primer__"))).toEqual([]);
  await l.core.store.tx((tx) => reportStatus(tx, WorkspaceId.parse(l.ws), "primer", { status: "connected" }));
  expect(await served(l, "design another")).toContain("primer__primer_create_document");
}, 180_000);
