import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fnCall } from "../fake-openrouter.ts";
import { fileVault } from "../file-vault.ts";
import { answer, calls, loopWorld } from "../loop-world.ts";
import { createTask } from "../../src/work/index.ts";

// The kernel asks every module that provides `linked_state` what it knows of the items a task links to and names no vendor: it
// keeps only what the modules say of the links it sent, and names a module that fails or answers out of shape. The Fleet
// Steward's owner-task recheck is the reader, on a world whose modules answer as their workers are written.

const merged = (url: string) => `{ url: ${JSON.stringify(url)}, state: "merged", merged_at: "2026-12-01T09:00:00Z" }`;
const URL_A = "https://github.com/acme/app/pull/12";
const URL_B = "https://github.com/acme/app/pull/13";
// A module's worker: the `linked:state` op, answering with `body` over the links asked (`links`).
// `connections`: it declares two, and the call is its first one's default account: any other binding is a failure of its own.
function writeModule(dir: string, name: string, o: { provides: boolean; body: string; connections?: boolean }) {
  mkdirSync(join(dir, name, "src"), { recursive: true });
  const connections = o.connections ? "connections:\n  first:\n    transport: { kind: worker }\n    tools: { read: [look] }\n  second:\n    transport: { kind: worker }\n    tools: { read: [look] }\n" : "";
  writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A test module.\nworker: { entry: src/main.ts }\n${o.provides ? "provides: [linked_state]\n" : ""}${connections}`);
  const bound = o.connections ? `const b = ctx.call.bound; if (b?.connection !== "first" || b.account !== "default") throw new Error("bound to " + JSON.stringify(b));` : "";
  writeFileSync(join(dir, name, "src", "main.ts"), `export default { ops: { linked: async (_rest, input, ctx) => { ${bound} const links = input.tasks.flatMap((t) => t.links); const task = input.tasks[0].task; return ${o.body}; } } };`);
}

test("only modules that provide linked_state are asked, a link no one was sent is dropped, a module that fails or answers out of shape is named, and the first to state a link wins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-linked-"));
  // Asked first (modules load in name order): states the first link, and one that was never sent.
  writeModule(dir, "a-code", { provides: true, connections: true, body: `{ tasks: [{ task, items: [${merged(URL_A)}, ${merged("https://elsewhere.test/9")}] }] }` });
  // Asked second: says the same link is closed, which loses to the first; and states the second link.
  writeModule(dir, "b-code", { provides: true, body: `{ tasks: [{ task, items: [{ url: ${JSON.stringify(URL_A)}, state: "closed", closed_at: "2026-12-02T09:00:00Z" }, ${merged(URL_B)}] }] }` });
  writeModule(dir, "c-fails", { provides: true, body: `(() => { throw new Error("the host is down"); })()` });
  writeModule(dir, "d-odd", { provides: true, body: `{ tasks: [{ task, items: [{ url: links[0], state: "weird" }] }] }` });
  // No `linked_state`: never asked, so its throw would be named if it were.
  writeModule(dir, "e-chat", { provides: false, body: `(() => { throw new Error("asked"); })()` });
  const vault = fileVault(mkdtempSync(join(tmpdir(), "ahq-linked-vault-")));
  await vault.put("agent_token_key", "k".repeat(48));
  await vault.put("send_auth_key", "send-auth-key-0123456789-0123456789");
  const l = await loopWorld({ modules: { dirs: { official: dir }, runDir: mkdtempSync(join(tmpdir(), "ahq-linked-run-")), vault, livenessMs: 10_000, credentials: { headers: async () => undefined } } });
  try {
    const steward = await l.agent("steward", true);
    const task = await l.tx((x) => createTask(x, { title: "Merge the retry fix", body: `PR: ${URL_A}\nAlso ${URL_B}`, assignee: { user: l.ownerId }, by: l.owner, authority: "owner" }));
    await l.q("update core.tasks set updated_at = now() - interval '3 days', created_by = $2 where id = $1", [task, JSON.stringify({ kind: "agent", agent: steward, attempt: "a1" })]);
    l.replyAs(steward, { events: calls(fnCall("r1", "core__owner_tasks_recheck", "{}")) }, { events: answer("Checked.") });
    await l.settled(await l.task(steward, { title: "Owner tasks: re-triage" }));
    const text = l.calls(steward).find((c) => c.name === "core__owner_tasks_recheck")?.text ?? "";
    const out = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { tasks: { links: { url: string; state: string }[] }[]; linked_unavailable: string };
    expect(out.tasks[0]?.links.map((f) => [f.url, f.state])).toEqual([[URL_A, "merged"], [URL_B, "merged"]]);
    expect(out.linked_unavailable).toMatch(/^c-fails: .*; d-odd: an answer out of shape$/);
  } finally {
    await l.close();
  }
}, 120_000);
