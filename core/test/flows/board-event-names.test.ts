import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { boardEventOf } from "../../src/board/index.ts";

// Every kind of event the core writes either wakes the board read that shows it, or is listed here as one no read shows. A new kind
// fails this test until it is placed, so a read cannot go stale for want of a name (Home's owner notices, the Updates row's alerts).

const NAMED: Record<string, string[]> = {
  "board.today": ["home"],
  "connection.account": ["connections", "home"],
  "connection.hosts": ["tasks"],
  "connection.status": ["connections", "home"],
  "decision.made": ["approvals", "home"],
  "deploy.settled": ["updates"],
  "module.changed": ["fleet"],
  "module.live": ["fleet"],
  "notice.owner": ["home"],
  "settings.applied": ["settings"],
  "settings.changed": ["settings"],
  "source.replayed": ["connections"],
  "task.blocker": ["tasks", "home"],
  "task.project": ["tasks", "home"],
  "upgrade.problem": ["updates"],
};
// No board read lists these: the kernel's own bookkeeping, a sandbox's life, the code host's progress (shown by the task's own stream),
// and the audit log's rows, which the page reads from the event log on load rather than from a live board stream.
const NONE = new Set([
  "account.authenticator_reset", "account.invited", "account.mcp_client_revoked", "account.member_added", "account.password_changed", "account.password_link", "account.recovery_code", "account.session_revoked",
  "app.access", "app.role", "check.started", "child.blocked", "child.done", "child.failed", "child.needs", "child.unarmed", "code.pushed",
  "connection.connect_started", "connection.disconnected", "connection.removed", "delivery.resolved", "host.reboot", "import.interrupted", "import.resume",
  "import.review", "import.wake", "ops.audit", "sandbox.collected", "sandbox.requested", "sandbox.stop_requested", "subscription.missed", "tool.args_lost", "tool.over_limit", "wait.ended",
]);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith(".ts") ? [p] : [];
  });
}

test("every dotted event kind the core writes is named for a board read, or listed as one no read shows", () => {
  const found = new Set<string>();
  for (const f of sources(new URL("../../src", import.meta.url).pathname)) for (const m of readFileSync(f, "utf8").matchAll(/kind: "([a-z_]+\.[a-z_.]+)"/g)) found.add(m[1] ?? "");
  const unplaced = [...found].filter((k) => !(k in NAMED) && !NONE.has(k) && boardEventOf(k).length === 0);
  expect(unplaced).toEqual([]);
  for (const [kind, names] of Object.entries(NAMED)) expect([kind, [...boardEventOf(kind)].sort().map(String)]).toEqual([kind, [...names].sort()]);
  for (const kind of NONE) expect([kind, boardEventOf(kind).map(String)]).toEqual([kind, []]);
  // The notice digest is an event kind the board writes through its own door, never in a `kind:` literal.
  expect(boardEventOf("notice.owner").map(String)).toEqual(["home"]);
});
