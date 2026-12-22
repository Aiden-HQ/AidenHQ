import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { append } from "../../src/events/index.ts";
import { closeBoards, setup } from "../board-world.ts";
import { until } from "../until.ts";

afterEach(closeBoards);

// Every kind of event the core writes either wakes the board read that shows it, or is listed here as one no read shows. A new kind
// fails this test until it is placed, so a read cannot go stale for want of a name (Home's owner notices, the Updates row's alerts).
// Read off the Board's own live stream: each kind is logged, and the names the open stream sends for it are what the page wakes on.

const NAMED: Record<string, string[]> = {
  "board.today": ["home"],
  "connection.account": ["connections", "home"],
  "connection.hosts": ["tasks"],
  "connection.signin_failed": ["connections", "home"],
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
  "account.authenticator_reset", "account.invited", "account.mcp_client_revoked", "account.member_added", "account.name_replaced", "account.password_changed", "account.password_link", "account.recovery_code", "account.session_revoked",
  "app.access", "app.role", "board.health", "check.started", "child.blocked", "child.done", "child.failed", "child.needs", "child.unarmed", "code.pushed",
  "connection.connect_started", "connection.disconnected", "connection.removed", "delivery.resolved", "host.reboot", "import.interrupted", "import.resume",
  "import.review", "import.wake", "ops.audit", "sandbox.collected", "sandbox.requested", "sandbox.stop_requested", "subscription.missed", "tool.args_lost", "tool.over_limit", "unarmed.digest", "wait.ended",
]);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    // Product telemetry's contract, its examples and its producers (telemetry.ts, telemetry-*.ts) name the contract's event kinds, which never go to the event log.
    return statSync(p).isDirectory() ? sources(p) : p.endsWith(".ts") && !/\/telemetry(-[a-z]+)?\.ts$/.test(p) ? [p] : [];
  });
}

test("every dotted event kind the core writes is named for a board read, or listed as one no read shows", async () => {
  const found = new Set<string>();
  for (const f of sources(new URL("../../src", import.meta.url).pathname)) for (const m of readFileSync(f, "utf8").matchAll(/kind: "([a-z_]+\.[a-z_.]+)"/g)) found.add(m[1] ?? "");
  // The notice digest is an event kind the board writes through its own door, never in a `kind:` literal.
  const kinds = [...new Set([...found, ...Object.keys(NAMED), ...NONE])].filter((k) => k !== "notice.owner").sort();
  const b = await setup();
  const cookie = await b.signIn();
  const ac = new AbortController();
  const res = await fetch(`${b.base}/api/events`, { headers: { cookie }, signal: ac.signal });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  void (async () => {
    for (;;) {
      const r = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (r.done) return;
      text += dec.decode(r.value);
    }
  })();
  await until("the stream joined", async () => (/^id: \d+$/m.test(text) ? true : undefined));
  // Every kind in its own position, then a closing one: a position's last frame carries its id, and a position no read shows sends none.
  const at = new Map<string, string>();
  for (const [i, kind] of kinds.entries()) {
    const r = await b.w.core.store.tx((tx) => append(tx, b.w.ws, { source: "test", sourceId: `k${i}`, kind, actor: { kind: "system" }, body: null }));
    if (!("position" in r)) throw new Error(`${kind} was a duplicate`);
    at.set(String(r.position), kind);
  }
  const last = await b.w.core.store.tx((tx) => append(tx, b.w.ws, { source: "test", sourceId: "end", kind: "setup.end", actor: { kind: "system" }, body: null }));
  if (!("position" in last)) throw new Error("duplicate");
  await until("the closing event", async () => (text.includes(`id: ${last.position}\n`) ? true : undefined));
  ac.abort();
  const names = new Map<string, string[]>(kinds.map((k) => [k, []]));
  let pending: string[] = [];
  for (const frame of text.split("\n\n")) {
    const id = /^id: (\d+)$/m.exec(frame)?.[1];
    const event = /^event: (\S+)$/m.exec(frame)?.[1];
    if (event && event !== "ping") pending.push(event);
    if (id !== undefined) {
      const kind = at.get(id);
      if (kind) names.set(kind, [...pending].sort());
      pending = [];
    }
  }
  const unplaced = kinds.filter((k) => !(k in NAMED) && !NONE.has(k) && names.get(k)?.length === 0);
  expect(unplaced).toEqual([]);
  for (const [kind, want] of Object.entries(NAMED)) if (kind !== "notice.owner") expect([kind, names.get(kind)]).toEqual([kind, [...want].sort()]);
  for (const kind of NONE) expect([kind, names.get(kind)]).toEqual([kind, []]);
});
