// The whole board (web/src/App.tsx) in happy-dom against a stubbed API: Home's tests, Ask Aiden's and the routes'. Every
// request is recorded (path, method, body) so a test can assert what the page sent.
import { act, createElement, StrictMode } from "react";
import { App } from "../src/App";
import type { C, Of } from "../src/kernel";
import { answer, mountNode, settle as wait, stubApi, type Routes } from "./render";

export { answer };
/** The whole App settles in 25 ms steps: its event refreshes are debounced for 250 ms. */
export const settle = (n = 8) => wait(n, 25);
export type { Sent } from "./render";

export const board: Of<typeof C.Board> = {
  buckets: { triage: [], today: [], tomorrow: [], later: [], backlog: [] },
  work: [], done: [], schedules: [], assignees: [], labels: [], projects: [], asOf: "2026-11-26T00:00:00Z", incomplete: false,
  timezone: "UTC", timeFormat: "24h", appHosts: {}, agentsActive: 0, spend: null,
};
export const home: Of<typeof C.Home> = {
  asOf: "2026-11-26T08:00:00.000Z", greeting: { needs: 0 }, needs: { total: 0, rows: [] }, waiting: { total: 0, rows: [] },
  since: { position: "0", from: "0", clamped: false, total: 0, items: [] }, team: [],
};
const roster: Of<typeof C.RosterAgent>[] = [
  { id: "a1", key: "chief-of-staff", name: "Aiden", model: "m", reportsTo: null, internal: false, state: "idle", running: 0, queued: 0, workingSince: null, maxParallel: 1, schedules: [], lastRunAt: null, lastRunStatus: null, hasChat: true, module: null, own: true, title: "", description: "", now: [], lastTask: null, teammate: null, revs: { enabled: 1, max_parallel: 1, models: 1 } },
];

/** Mounts the board at `hash`; `routes` answers first (return undefined to fall through to the defaults). `strict`: under StrictMode, as main.tsx mounts it. */
export async function mountApp(hash: string, routes: Routes = () => undefined, o: { strict?: boolean } = {}) {
  location.hash = hash;
  const sent = stubApi(routes, (path, method, body) => {
    if (path === "/api/session") return answer({ user: "u1", name: "Alex", role: "owner", ready: true, login: "password", build: "", recoveryNeeded: false });
    if (path === "/api/board") return answer(board);
    if (path.startsWith("/api/home/")) return answer({ seen: body && (body as { as_of?: string }).as_of, until: "2026-11-27T08:00:00Z" });
    if (path.startsWith("/api/home")) return answer(home);
    if (path === "/api/get-started") return answer({ getStarted: null });
    if (path === "/api/agents") return answer({ roster, attention: { failed: [], idle: [], behind: [] } });
    if (path === "/api/needs-you") return answer({ approvals: 0, items: [], counts: { needs_you: 0, failed: 0, unexplained_idle: 0 } });
    const chat = /^\/api\/chats\/([^/?]+)/.exec(path)?.[1];
    if (chat) return answer({ id: `id-${chat}`, identifier: chat, title: "A chat", open: true, agent: { key: "chief-of-staff", name: "Aiden" }, state: null, messages: [], working: null, files: [], approvals: [], handedOut: [], parent: null, runs: [], asks: [] });
    if (path.startsWith("/api/chats")) return method === "POST" ? answer({ identifier: "WOR-900" }) : answer({ chats: [], agents: [], more: false });
    if (path === "/api/connections/banner") return answer({ rows: [] });
    if (path === "/api/lane") return answer({ agents: [] });
    if (path === "/api/views") return answer({ views: [] });
    if (path.startsWith("/api/approvals/") && method === "POST") return answer({ ok: true });
    if (path.startsWith("/api/issues/")) return answer({ error: "no such task" }, 404);
    return answer({ error: `no route ${path}` }, 404);
  });
  const el = await mountNode(o.strict ? createElement(StrictMode, null, createElement(App)) : createElement(App));
  await settle();
  return { el, sent };
}

export const key = async (k: string, opts: KeyboardEventInit = {}) => {
  const at = (document.activeElement as HTMLElement | null) ?? document.body;
  await act(async () => void at.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...opts })));
  await settle(3);
};
