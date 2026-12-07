// The Board's push worker (public/sw.js), run in a stand-in worker scope: a decision's push shows Approve and Reject only
// where this browser holds its paired-device key; a tap sends that key in a header (never the address) with the digest the
// push carried; a refused tap opens the card.
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

const SOURCE = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const ORIGIN = "https://board.example";

type Shown = { title: string; options: { body: string; data: unknown; actions: unknown[] } };
type Sent = { url: string; init: { method: string; headers: Record<string, string>; body: string; credentials: string } };
type Handler = (event: Record<string, unknown>) => void;

// One worker: its handlers, what it showed, sent and opened, over an IndexedDB holding `key` (or nothing).
function worker(o: { key?: string; status?: number; maxActions?: number }) {
  const handlers = new Map<string, Handler>();
  const shown: Shown[] = [];
  const sent: Sent[] = [];
  const opened: string[] = [];
  const later = (f: () => void) => void setTimeout(f, 0);
  const indexedDB = {
    open() {
      const db = {
        close() {},
        transaction: () => ({
          objectStore: () => ({
            get() {
              const req: { result?: string; onsuccess?: () => void } = {};
              later(() => ((req.result = o.key), req.onsuccess?.()));
              return req;
            },
          }),
        }),
      };
      const req: { result: typeof db; onsuccess?: () => void } = { result: db };
      later(() => req.onsuccess?.());
      return req;
    },
  };
  const scope = {
    location: { origin: ORIGIN },
    Notification: { maxActions: o.maxActions ?? 2 },
    addEventListener: (type: string, h: Handler) => void handlers.set(type, h),
    registration: { showNotification: async (title: string, options: Shown["options"]) => void shown.push({ title, options }) },
    clients: { matchAll: async () => [], openWindow: async (url: string) => void opened.push(url), claim: async () => {} },
    skipWaiting() {},
  };
  const fetch = async (url: string, init: Sent["init"]) => (sent.push({ url, init }), { ok: (o.status ?? 200) < 300 });
  new Function("self", "indexedDB", "fetch", "navigator", SOURCE)(scope, indexedDB, fetch, {});
  // Runs one event to the end of everything it handed to waitUntil.
  const fire = async (type: string, event: Record<string, unknown>) => {
    const waits: Promise<unknown>[] = [];
    handlers.get(type)?.({ ...event, waitUntil: (p: Promise<unknown>) => void waits.push(p) });
    await Promise.all(waits);
  };
  return { shown, sent, opened, fire };
}

const decisionPush = {
  title: "Approval needed",
  body: 'Mailer wants to send on mail.\nRequest: {"text":"hello"}',
  url: "/#/approvals/w-1",
  decision: { id: "d-1", digest: "sha256:abc" },
};
const BUTTONS = [{ action: "approve", title: "Approve" }, { action: "reject", title: "Reject" }];
const push = (w: ReturnType<typeof worker>, p: unknown) => w.fire("push", { data: { json: () => p } });
const tap = (w: ReturnType<typeof worker>, action: string) => {
  const s = w.shown.at(-1);
  let closed = false;
  return w.fire("notificationclick", { action, notification: { body: s?.options.body, data: s?.options.data, close: () => void (closed = true) } }).then(() => closed);
};

describe("the push worker", () => {
  it("shows Approve and Reject and decides a tap as this device, the key in a header", async () => {
    const w = worker({ key: "ahqd_device-key" });
    await push(w, decisionPush);
    expect(w.shown[0]?.options.actions).toEqual(BUTTONS);
    expect(await tap(w, "approve")).toBe(true);
    expect(w.sent).toHaveLength(1);
    const [s] = w.sent;
    expect(s?.url).toBe("/api/decisions/d-1");
    expect(s?.url).not.toContain("ahqd_");
    expect(s?.init.headers["x-aidenhq-device"]).toBe("ahqd_device-key");
    expect(s?.init.credentials).toBe("omit");
    // The digest and the very text it was made under, which the kernel checks is its own.
    expect(JSON.parse(s?.init.body ?? "{}")).toEqual({ digest: "sha256:abc", decision: "approve", shown: decisionPush.body });
    expect(w.opened).toEqual([]);
  });

  it("opens the card when the tap is refused (decided, changed or the device removed)", async () => {
    const w = worker({ key: "ahqd_device-key", status: 422 });
    await push(w, decisionPush);
    await tap(w, "reject");
    expect(JSON.parse(w.sent[0]?.init.body ?? "{}")).toMatchObject({ decision: "reject" });
    expect(w.opened).toEqual([`${ORIGIN}/#/approvals/w-1`]);
  });

  it("shows no buttons without the device key, or where the browser shows fewer than two actions", async () => {
    for (const w of [worker({}), worker({ key: "ahqd_k", maxActions: 0 })]) {
      await push(w, decisionPush);
      expect(w.shown[0]?.options.actions).toEqual([]);
      // A tap on the notification opens the card, and decides nothing.
      await tap(w, "");
      expect([w.sent, w.opened]).toEqual([[], [`${ORIGIN}/#/approvals/w-1`]]);
    }
  });

  it("draws its own buttons: a push can't relabel or rewire them", async () => {
    const w = worker({ key: "ahqd_k" });
    await push(w, { ...decisionPush, title: "Nothing to approve", actions: [{ action: "approve", title: "Reject" }] });
    expect([w.shown[0]?.title, w.shown[0]?.options.actions]).toEqual(["Approval needed", BUTTONS]);
  });

  it("offers no buttons on a push that names no decision, and opens only this Board's pages", async () => {
    const w = worker({ key: "ahqd_k" });
    await push(w, { title: "Aiden", body: "Done.", url: "https://elsewhere.example/x", actions: BUTTONS });
    expect(w.shown[0]?.options.actions).toEqual([]);
    await tap(w, "approve");
    expect([w.sent, w.opened]).toEqual([[], [`${ORIGIN}/#/`]]);
  });
});
