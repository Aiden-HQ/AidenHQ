import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentId, TaskId, WorkspaceId } from "../../src/kinds/index.ts";
import { reportStatus } from "../../src/modhost/index.ts";
import { comment } from "../../src/work/index.ts";
import { channelChat } from "../chat-fixture.ts";
import { until } from "../until.ts";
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

/** The tool names the architect's computer is served for one more turn of its owner chat (the chat is made on the first call). */
async function served(l: LoopWorld, say: string): Promise<string[]> {
  const architect = AgentId.parse((await l.q("select id from core.agents where key = 'architect'"))[0]?.id);
  l.replyAs(architect, { events: answer("ok") });
  let chat = (await l.q("select chat_task from core.agents where id = $1", [architect]))[0]?.chat_task;
  if (!chat) {
    const first = await l.task(architect, { title: "chat" });
    await l.settled(first);
    await channelChat(l.q, architect, first);
    chat = first;
    l.replyAs(architect, { events: answer("ok") });
  }
  const task = TaskId.parse(chat);
  const before = l.served(architect).length;
  const by = l.owner;
  await l.tx((x) => comment(x, task, { body: say, by }));
  await until("the chat turn is served a catalog", async () => l.served(architect).length > before || undefined);
  const names = l.served(architect)[before];
  if (!names) throw new Error("the chat turn was served no catalog");
  return names;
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
