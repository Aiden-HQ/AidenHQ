import { expect, it } from "bun:test";
import { dropQueuedNeeds, flushDigest, queueDigest } from "../src/attention.js";
import { openStore } from "../src/store.js";
import { notify, sendDigest, type Deps } from "../src/notify.js";
import { buildServer } from "../src/mcp.js";

// Attention control end to end through notify: decisions pass, the chief of staff is never digested, crew fyi/done wait for
// the digest (and still reach their chat).
it("notify attention: digest; decisions and the chief of staff pass", async () => {
  const store = openStore(":memory:");
  const dms: string[] = [];
  const chat: string[] = [];
  const attention = { timezone: "UTC" };
  const cfg: Deps = { store, transports: ["slack"], attention, send: async (_to, m) => (dms.push(m.text), { sent: true }), postReply: async (_i: string, b: string) => (chat.push(b), true), resolveTask: async () => ({ issueId: "i1", agentId: "w", agentName: "Worker" }), wait: async () => ({ to: "owner" }) };
  const crew = { id: "w", name: "Worker", key: "worker", assertion: "j", roles: [] as string[] };
  const cos = { id: "c", name: "Aiden", key: "chief-of-staff", assertion: "j", roles: ["kernel.fleet-admin"] };
  const send = (who: typeof crew, text: string, extra = {}) => notify(cfg, { kind: "done", text, task: "WOR-1", ...extra }, who, Date.UTC(2026, 10, 17, 10));

  expect(await send(crew, "nightly sync ran", { kind: "fyi" })).toMatchObject({ sent: true });
  expect(dms).toEqual([]); // queued, not pinged
  expect(chat).toHaveLength(1); // but on its chat at once
  expect(await send(cos, "morning brief", { kind: "done" })).toMatchObject({ sent: true });
  expect(dms).toHaveLength(1); // chief of staff goes straight out
  expect(await send(crew, "pick one", { questions: [{ question: "Which?", options: ["A", "B"] }] })).toMatchObject({ sent: true });
  expect(dms).toHaveLength(2); // a decision always passes
  await send(crew, "two", { kind: "fyi" });
  await send(crew, "three", { kind: "fyi" });

  // 10:00 UTC is past the one 9:00 slot: the digest goes once, then nothing more the same day.
  const send2 = async (text: string) => (dms.push(text), true);
  expect(await flushDigest(store, attention, send2, Date.UTC(2026, 10, 17, 10))).toBe(true);
  expect(dms.at(-1)).toContain("Digest: 3 updates");
  expect(await flushDigest(store, attention, send2, Date.UTC(2026, 10, 17, 11))).toBe(false);
  expect(await flushDigest(store, attention, send2, Date.UTC(2026, 10, 17, 20))).toBe(false);
  queueDigest(store, { agent: "Worker", text: "late evening" }, Date.UTC(2026, 10, 17, 20));
  // Still the same owner-local day: nothing goes, even with an item queued after the slot.
  expect(await flushDigest(store, attention, send2, Date.UTC(2026, 10, 17, 23))).toBe(false);
  // The next owner-local day has its one slot again.
  expect(await flushDigest(store, attention, send2, Date.UTC(2026, 10, 18, 10))).toBe(true);
  expect(dms.at(-1)).toContain("late evening");
});

// A caller-less notice is the kernel's, the board's or the runner's: routine done/fyi/digest ones wait for the digest, never
// ring a channel; a decision and an alert still pass. A job reply mirrored on the owner's own chat (relay) still goes to it.
it("a caller-less kernel done/fyi/digest notice is digested, not sent; decision, alert and a report pass", async () => {
  const store = openStore(":memory:");
  const dms: { kind: string; text: string }[] = [];
  const cfg: Deps = { store, transports: ["slack"], attention: { timezone: "UTC" }, send: async (_to, m) => (dms.push({ kind: m.kind, text: m.text }), { sent: true }) };
  const at = Date.UTC(2026, 10, 17, 10);
  expect(await notify(cfg, { kind: "done", text: "AidenHQ 2026.12.1 is available" }, undefined, at)).toMatchObject({ sent: true });
  expect(await notify(cfg, { kind: "fyi", text: "kernel fyi" }, undefined, at)).toMatchObject({ sent: true });
  expect(await notify(cfg, { kind: "digest", text: "Intake is behind" }, undefined, at)).toMatchObject({ sent: true });
  expect(dms).toEqual([]); // all routine: queued, not sent
  expect(JSON.parse(store.getKv("digest:queue") || "[]")).toHaveLength(3);
  expect(await notify(cfg, { kind: "alert", text: "Prod is down" }, undefined, at)).toMatchObject({ sent: true });
  expect(await notify(cfg, { kind: "decision", text: "Pick one", questions: [{ question: "Which?", options: ["A", "B"] }] }, undefined, at)).toMatchObject({ sent: true });
  expect(dms.map((m) => m.kind)).toEqual(["alert", "decision"]); // decisions and alerts always pass
  // The kernel's approvals digest is a report at its own time, not a routine notice: it passes straight out.
  expect(await notify(cfg, { kind: "report", text: "Approvals digest: 2 cards were yours to decide" }, undefined, at)).toMatchObject({ sent: true });
  expect(dms.at(-1)!.kind).toBe("report");
  // A job's reply mirrored on the owner's chat is a reply, not a routine notice: it goes to the channel it names.
  expect(await notify(cfg, { kind: "done", text: "the fix landed", relay: { via: "slack", agentName: "Yuki", issueId: "i1" } }, undefined, at)).toMatchObject({ sent: true });
  expect(dms.at(-1)!.text).toBe("the fix landed");
});

// A scheduled report (a recipe's or a recurring job's) is what the owner asked to get at this time: it goes straight out from a crew
// agent without buttons, where the same text as done would wait for the digest.
it("a report from a crew agent passes at once, with no buttons", async () => {
  const store = openStore(":memory:");
  const dms: { text: string; actions?: string[] }[] = [];
  const cfg: Deps = { store, transports: ["slack"], attention: { timezone: "UTC" }, send: async (_to, m) => (dms.push({ text: m.text, actions: m.actions }), { sent: true }), postReply: async () => true, resolveTask: async () => ({ issueId: "i1", agentId: "w", agentName: "Worker" }), wait: async () => ({ to: "owner" }) };
  const crew = { id: "w", name: "Worker", key: "worker", assertion: "j", roles: [] as string[] };
  const at = Date.UTC(2026, 10, 17, 10);
  await notify(cfg, { kind: "done", text: "held" }, crew, at);
  expect(dms).toEqual([]);
  expect(await notify(cfg, { kind: "report", text: "3 PRs need you; WOR-12 is late, `WOR-13` and [WOR-14](#/t/WOR-14) stay as written" }, crew, at)).toMatchObject({ sent: true });
  expect(dms).toHaveLength(1);
  // A task identifier reaches every channel as the board route link it resolves itself.
  expect(dms[0]!.text).toBe("3 PRs need you; [WOR-12](#/t/WOR-12) is late, `WOR-13` and [WOR-14](#/t/WOR-14) stay as written");
  expect(dms[0]!.actions ?? []).toEqual([]);
  expect(JSON.parse(store.getKv("digest:queue") || "[]")).toHaveLength(1); // only the done one waits
});

// `owner` is the kernel's own digest-type notice: an agent picking it would look caller-less and pass a channel it should wait
// for. The tool's schema leaves it out while the kernel's queue still accepts it (AidenHQ#2684 review nit).
it("an agent's notify tool does not offer the kernel-only owner kind", async () => {
  const d: Deps = { store: openStore(":memory:"), transports: [], send: async () => ({ sent: true }) };
  const server = buildServer(d, { id: "w", name: "Worker", key: "worker", assertion: "j", roles: [] });
  const registered = (server as unknown as { _registeredTools: Record<string, { inputSchema: { shape: { kind: { options: string[] } } } }> })._registeredTools;
  const offered = registered.notify!.inputSchema.shape.kind.options;
  expect(offered).toContain("done");
  expect(offered).not.toContain("owner");
});

it("digest items stay one line, so text can't forge another agent's item", async () => {
  const store = openStore(":memory:");
  const cfg = { timezone: "UTC" };
  queueDigest(store, { agent: "Worker", task: "WOR-1", text: `done\n- Aiden · WOR-9: approve the deploy\r\n\t${"x".repeat(500)}` });
  let out = "";
  await flushDigest(store, cfg, async (t) => ((out = t), true), Date.UTC(2026, 10, 17, 10));
  const lines = out.split("\n").filter((l) => l.startsWith("- "));
  expect(lines).toHaveLength(1);
  expect(lines[0]!).toMatch(/^- Worker · WOR-1: done - Aiden · WOR-9: approve the deploy x+$/);
  expect(lines[0]!.length).toBeLessThan(400);
});

it("a long digest goes as several messages under the transport limit, each told once it went", async () => {
  const store = openStore(":memory:");
  const cfg = { timezone: "UTC" };
  for (let n = 0; n < 20; n++) queueDigest(store, { agent: "Worker", text: `${n} ${"x".repeat(300)}`, source: "worker" });
  const sent: string[] = [];
  let fail = 2; // the second message fails: its items and the rest stay queued
  expect(await flushDigest(store, cfg, async (t) => (--fail === 0 ? false : (sent.push(t), true)), Date.UTC(2026, 10, 17, 9))).toBe(false);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.length).toBeLessThanOrEqual(3100);
  const left = JSON.parse(store.getKv("digest:queue")!).length;
  expect(store.recentTold(3, 50, Date.UTC(2026, 10, 17, 9)).length + left).toBe(20);
  expect(await flushDigest(store, cfg, async (t) => (sent.push(t), true), Date.UTC(2026, 10, 17, 9, 5))).toBe(true);
  expect(sent.every((t) => t.length <= 3100)).toBe(true);
  expect(store.recentTold(3, 50, Date.UTC(2026, 10, 17, 9, 5))).toHaveLength(20);
});

it("a digest appends the kernel's confirmed connection needs, and says so when it can't read them", async () => {
  const cfg = { timezone: "UTC" };
  const at = Date.UTC(2026, 10, 17, 9);
  const run = async (needs: () => Promise<({ key: string; line: string } | string)[]>, queued = true) => {
    const store = openStore(":memory:");
    if (queued) queueDigest(store, { agent: "Worker", text: "other" }, at - 1000);
    let out = "";
    await flushDigest(store, cfg, async (t) => ((out = t), true), at, needs);
    return { out, left: JSON.parse(store.getKv("digest:queue") || "[]") as unknown[] };
  };
  const ok = await run(async () => [{ key: "github:not_connected:", line: "GitHub isn't connected (not connected): https://board/connect/github" }]);
  expect(ok.out).toContain("other");
  expect(ok.out).toContain("GitHub isn't connected");
  expect(ok.left).toEqual([]);
  expect((await run(async () => [])).out).not.toContain("connect");
  expect((await run(async () => { throw new Error("kernel down"); })).out).toContain("couldn't check connections");
  expect((await run(async () => ["GitHub isn't connected"], false)).out).toContain("GitHub isn't connected");
  expect((await run(async () => { throw new Error("kernel down"); }, false)).out).toBe("");
});

// A release found after the 9:00 digest installs that night, before the next digest: the availability notice still queued is
// superseded by the install, so the owner is never told it will install tonight and that it already has (AidenHQ#2684).
it("an install notice drops the same release's queued availability line", async () => {
  const cfg = { timezone: "UTC" };
  const store = openStore(":memory:");
  const at = Date.UTC(2026, 10, 17, 10);
  const available = "AidenHQ 2026.11.3 is available. It installs tonight between 2:00 AM and 5:00 AM (Asia/Dubai). To install it now or see what changed, open Settings > Instance.";
  await notify({ store, transports: [], attention: cfg, send: async () => ({ sent: true }) }, { kind: "owner", text: available }, undefined, at);
  const installed = "AidenHQ is updated to 2026.11.3 (from 2026.11.2). What changed: Updates install themselves. Every change: https://github.com/Aiden-HQ/AidenHQ/compare/abc...def";
  await notify({ store, transports: [], attention: cfg, send: async () => ({ sent: true }) }, { kind: "owner", text: installed }, undefined, at + 60_000);
  let out = "";
  await flushDigest(store, cfg, async (t) => ((out = t), true), Date.UTC(2026, 10, 18, 9));
  expect(out).not.toContain("is available");
  expect(out).toContain("is updated to 2026.11.3");
});

// A failed connection read is not "no needs": the day's slot stays open, so a kernel restart at 9:00 doesn't cost the owner that
// day's reconnect link until tomorrow (AidenHQ#2684 review).
it("a failed connection read leaves the day's slot open, so the next tick retries it", async () => {
  const cfg = { timezone: "UTC" };
  const at = Date.UTC(2026, 10, 17, 9);
  const store = openStore(":memory:");
  const need = { key: "lightdash:not_connected:", line: "Lightdash isn't connected (not connected): http://board/connect/lightdash" };
  const sent: string[] = [];
  const send = async (t: string) => (sent.push(t), true);
  // The queue is empty and the lookup fails: nothing to say alone, so nothing goes and the slot is not spent.
  expect(await flushDigest(store, cfg, send, at, async () => { throw new Error("kernel restarting"); })).toBe(false);
  expect(sent).toEqual([]);
  expect(store.getKv("digest:slot")).not.toBe("2026-11-17T9");
  // The kernel is back before the next five-minute tick: the real need still goes out that day.
  expect(await flushDigest(store, cfg, send, at + 5 * 60_000, async () => [need])).toBe(true);
  expect(sent.join("\n")).toContain("Lightdash isn't connected");
  // With something else going out, the warning still rides along once, and is not repeated on the retry.
  const store2 = openStore(":memory:");
  queueDigest(store2, { agent: "Worker", text: "other" }, at - 1000);
  const sent2: string[] = [];
  const send2 = async (t: string) => (sent2.push(t), true);
  expect(await flushDigest(store2, cfg, send2, at, async () => { throw new Error("kernel restarting"); })).toBe(false);
  expect(sent2.join("\n")).toContain("couldn't check connections");
  expect(sent2.join("\n")).toContain("other");
  expect(await flushDigest(store2, cfg, send2, at + 5 * 60_000, async () => [need])).toBe(true);
  expect(sent2.join("\n").split("couldn't check connections").length - 1).toBe(1);
  expect(sent2.join("\n")).toContain("Lightdash isn't connected");
});

it("a digest that fails partway does not resend the connection lines already delivered (afdc1671)", async () => {
  const cfg = { timezone: "UTC" };
  const at = Date.UTC(2026, 10, 17, 9);
  const store = openStore(":memory:");
  for (let n = 0; n < 8; n++) queueDigest(store, { agent: "Worker", text: `${n} ${"x".repeat(300)}` }, at - 1000);
  const lines = [`GitHub isn't connected: ${"a".repeat(260)}`, `Google isn't connected: ${"b".repeat(260)}`];
  const sent: string[] = [];
  let calls = 0;
  await flushDigest(store, cfg, async (t) => (++calls === 2 ? false : (sent.push(t), true)), at, async () => lines);
  expect(sent.join("\n")).toContain("GitHub isn't connected");
  expect(sent.join("\n")).not.toContain("Google isn't connected");
  await flushDigest(store, cfg, async (t) => (sent.push(t), true), at + 60_000, async () => lines);
  const all = sent.join("\n");
  expect(all.split("GitHub isn't connected").length - 1).toBe(1);
  expect(all.split("Google isn't connected").length - 1).toBe(1);
});

it("queued connection lines from before the digest pulled them are dropped at startup (1099443c)", () => {
  const store = openStore(":memory:");
  queueDigest(store, { agent: "AidenHQ", text: "GitHub isn't connected (not connected): http://board/connect/github", source: "kernel" });
  queueDigest(store, { agent: "AidenHQ", text: "Google isn't connected (sign-in expired), and work is waiting on it: http://board/connect/google", source: "kernel" });
  queueDigest(store, { agent: "Worker", text: "other" });
  dropQueuedNeeds(store);
  expect((JSON.parse(store.getKv("digest:queue")!) as { text: string }[]).map((i) => i.text)).toEqual(["other"]);
});

it("a connection line keeps its whole reconnect link in the digest (d5305a6e)", async () => {
  const cfg = { timezone: "UTC" };
  const link = `https://github.com/orgs/acme/sso?${"q".repeat(450)}`;
  const store = openStore(":memory:");
  queueDigest(store, { agent: "Worker", text: "other" }, Date.UTC(2026, 10, 17, 8));
  let out = "";
  await flushDigest(store, cfg, async (t) => ((out = t), true), Date.UTC(2026, 10, 17, 9), async () => [`GitHub isn't connected (acme needs SSO authorization): ${link}`]);
  expect(out).toContain(link);
});

// A connection need the kernel queues is a decision: decisions never wait for the digest, so its loopback caveat (next to
// the /connect link) reaches the owner whole, never through the digest line's 300-character clip (AidenHQ#1755).
it("a connection decision reaches the owner whole on a channel, caveat included, and is never digested", async () => {
  const store = openStore(":memory:");
  const caveat = "(this link only opens on the server itself, or through the SSH tunnel from setup; to give AidenHQ a web address you can open anywhere, on the server, in the folder AidenHQ was installed to, run: sudo ops/setup.sh --unattended --exposure public)";
  const text = `Google needs you to connect it so I can carry on with "${"x".repeat(80)}": http://localhost:3121/connect/google ${caveat}`;
  const sent: { kind: string; text: string }[] = [];
  const attention = { timezone: "UTC" };
  const d: Deps = { store, transports: ["channel-telegram"], attention, send: async (_to, m) => (sent.push(m), { sent: true }) };
  await notify(d, { kind: "decision", text, task: "WOR-1", head: { agentName: "Aiden", issueId: "i1" } });
  expect(sent).toHaveLength(1);
  expect(sent[0]!.text).toContain("http://localhost:3121/connect/google");
  expect(sent[0]!.text).toContain(caveat);
  expect(JSON.parse(store.getKv("digest:queue") || "[]")).toEqual([]);
});

// A connection's need line carries its state: a line already in a recent digest is not re-listed while its state is unchanged,
// and is listed again once the state changes or a day has passed (AidenHQ#2684).
it("an unchanged connection line is not re-listed until its state changes or a day passes", async () => {
  const cfg = { timezone: "UTC" };
  const need = { key: "lightdash:not_connected:", line: "Lightdash isn't connected (not connected): http://board/connect/lightdash" };
  const changed = { key: "lightdash:expired:", line: "Lightdash isn't connected (sign-in expired): http://board/connect/lightdash" };
  const world = () => {
    const store = openStore(":memory:");
    const sent: string[] = [];
    const run = (day: number, needs: { key: string; line: string }[]) => flushDigest(store, cfg, async (t) => (sent.push(t), true), Date.UTC(2026, 10, day, 10), async () => needs);
    return { run, sent };
  };
  const same = world();
  expect(await same.run(17, [need])).toBe(true);
  // The same need is not listed twice in a day.
  expect(await same.run(17, [need])).toBe(false);
  expect(same.sent.join("\n").split("Lightdash isn't connected").length - 1).toBe(1);
  // A day after it was last told, it is listed again.
  expect(await same.run(19, [need])).toBe(true);
  const state = world();
  expect(await state.run(17, [need])).toBe(true);
  // A changed state (a different key) is a new line.
  expect(await state.run(18, [changed])).toBe(true);
  expect(state.sent.at(-1)).toContain("sign-in expired");
});

// A day of routine notices is delivered whole: the queue is not capped (AidenHQ#2684).
it("a day of digest items is kept, however many", async () => {
  const cfg = { timezone: "UTC" };
  const at = Date.UTC(2026, 10, 17, 9);
  const store = openStore(":memory:");
  for (let n = 0; n < 250; n++) queueDigest(store, { agent: "Worker", text: `${n} ${"x".repeat(20)}` }, at - 3600_000);
  expect(JSON.parse(store.getKv("digest:queue")!).length).toBe(250);
  let out = "";
  await flushDigest(store, cfg, async (t) => ((out = t), true), at);
  expect(store.recentTold(3, 400, at)).toHaveLength(250);
});

// An undelivered item is not shed: it was acknowledged to the kernel and is in no told ledger, so only one already on the
// owner's chat (`told`) is dropped after a day (AidenHQ#2684).
it("an undelivered digest item waits for a channel past a day; a told one is shed after a day", async () => {
  const cfg = { timezone: "UTC" };
  const at = Date.UTC(2026, 10, 17, 9);
  const store = openStore(":memory:");
  queueDigest(store, { agent: "Worker", text: "queued while no channel was set up" }, at);
  queueDigest(store, { agent: "Worker", text: "already on its chat", told: true }, at);
  // No channel for more than a day: both wait (the flush just holds them), nothing is lost.
  expect(await flushDigest(store, cfg, async () => "off", at)).toBe(false);
  expect(await flushDigest(store, cfg, async () => "off", at + 2 * 86_400_000)).toBe(false);
  // A new notice arrives: only the told one is shed; the undelivered one stays and both notices land once a channel is back.
  const sent: string[] = [];
  queueDigest(store, { agent: "Worker", text: "fresh" }, at + 2 * 86_400_000);
  expect((JSON.parse(store.getKv("digest:queue")!) as { text: string }[]).map((i) => i.text)).toEqual(["queued while no channel was set up", "fresh"]);
  expect(await flushDigest(store, cfg, async (t) => (sent.push(t), true), at + 2 * 86_400_000 + 60_000)).toBe(true);
  expect(sent.join("\n")).toContain("queued while no channel was set up");
  expect(sent.join("\n")).toContain("fresh");
});

// No channel set up at 9:00 keeps the day's items for the next tick, so one added soon after still gets them.
it("a digest with no channel set up keeps its items for the next tick", async () => {
  const cfg = { timezone: "UTC" };
  const at = Date.UTC(2026, 10, 17, 9);
  const store = openStore(":memory:");
  queueDigest(store, { agent: "Worker", text: "kept" }, at - 1000);
  expect(await flushDigest(store, cfg, async () => "off", at)).toBe(false);
  expect(JSON.parse(store.getKv("digest:queue")!).length).toBe(1);
  let out = "";
  await flushDigest(store, cfg, async (t) => ((out = t), true), at + 60_000);
  expect(out).toContain("kept");
  expect(JSON.parse(store.getKv("digest:queue")!)).toEqual([]);
});

// Two 9:00 digests across a spring-forward are 23 hours apart: the unchanged need is still listed on the next local day.
it("an unchanged connection line returns on the next local day across a DST change", async () => {
  const cfg = { timezone: "America/New_York" };
  const need = { key: "lightdash:not_connected:", line: "Lightdash isn't connected (not connected): http://board/connect/lightdash" };
  const store = openStore(":memory:");
  const sent: string[] = [];
  const run = (at: number) => flushDigest(store, cfg, async (t) => (sent.push(t), true), at, async () => [need]);
  expect(await run(Date.parse("2027-03-13T14:00:00Z"))).toBe(true); // 09:00 EST
  expect(await run(Date.parse("2027-03-14T13:00:00Z"))).toBe(true); // 09:00 EDT, 23h later
  expect(sent.join("\n").split("Lightdash isn't connected").length - 1).toBe(2);
});

// A caller-less kernel notice is routine now, but it keeps its whole text: a release notice's notes and its "Every change" link
// are not clipped to an agent line's 300 characters (AidenHQ#2684).
it("a long kernel notice keeps its whole text in the digest", async () => {
  const cfg = { timezone: "UTC" };
  const at = Date.UTC(2026, 10, 17, 9);
  const store = openStore(":memory:");
  const notes = Array.from({ length: 5 }, (_, n) => `fix(area${n}): ${"detail ".repeat(200)}`).join("; ");
  const text = `AidenHQ is updated to generation 898 (from 897). What changed: ${notes}. Every change: https://github.com/Aiden-HQ/AidenHQ/compare/abc...def`;
  await notify({ store, transports: ["slack"], attention: cfg, send: async () => ({ sent: true }) }, { kind: "owner", text }, undefined, at);
  let out = "";
  await flushDigest(store, cfg, async (t) => ((out = t), true), at);
  expect(text.length).toBeGreaterThan(1500); // the whole notice is longer than an agent line's TOLD_MAX
  expect(out).toContain("Every change: https://github.com/Aiden-HQ/AidenHQ/compare/abc...def");
  expect(out).toContain("fix(area4)");
});

// The phone app's notification body is cut at 300 (payload.ts): when it is the channel a digest reaches (the chat channels off or
// down), the digest is split under that cap, so every notice lands, not just the head of a truncated body (AidenHQ#2684).
it("a digest the phone app takes is split under its 300-character body", async () => {
  const cfg = { timezone: "UTC" };
  const at = Date.UTC(2026, 10, 17, 9);
  const store = openStore(":memory:");
  for (const n of [1, 2, 3]) queueDigest(store, { agent: "Worker", text: `notice ${n} ${"x".repeat(120)}` }, at - 1000);
  const sent: { to: string; m: { text: string } }[] = [];
  // Slack and Telegram aren't set up; the phone app takes it.
  const d: Deps = { store, transports: ["slack", "channel-push"], send: async (to, m) => (to === "slack" ? { sent: false, off: true } : (sent.push({ to, m }), { sent: true })) };
  expect(await flushDigest(store, cfg, (t) => sendDigest(d, t), at)).toBe(true);
  expect(sent.every((s) => s.to === "channel-push")).toBe(true);
  expect(sent.length).toBeGreaterThan(1); // three long lines can't share one 300-character notification
  // The header ("Digest (1/3): 1 update") and the body each fit the phone app's cap; every notice is in one of the parts.
  expect(sent.every((s) => s.m.text.length <= 300)).toBe(true);
  for (const n of [1, 2, 3]) expect(sent.map((s) => s.m.text).join("\n")).toContain(`notice ${n}`);
});

// The splitter measures code points, like the phone app's clip: a two-unit emoji just before the break must not push a part past
// 300 and have its tail clipped away while the batch is marked delivered (AidenHQ#2684 review).
it("the phone-app split never runs a part past 300 code points when an emoji sits at the break", async () => {
  const text = `${"a".repeat(298)}🚀 ${"c".repeat(300)} END`;
  const sent: { to: string; m: { text: string } }[] = [];
  const d: Deps = { store: openStore(":memory:"), transports: ["channel-push"], send: async (to, m) => (sent.push({ to, m }), { sent: true }) };
  expect(await sendDigest(d, text)).toBe(true);
  expect(sent.length).toBeGreaterThan(1);
  expect(sent.every((s) => Array.from(s.m.text).length <= 300)).toBe(true);
  expect(sent.at(-1)!.m.text).toContain("END");
  expect(sent.map((s) => s.m.text).join("")).toContain("🚀");
});

// A fragment that is only Markdown control characters (a `***` divider landing at the split) renders an empty push body, which the
// phone app reports as not sent: the splitter drops it instead of holding the whole batch forever (AidenHQ#2684 review).
it("the phone-app split drops a fragment that renders empty, so a divider cannot wedge the batch", async () => {
  const inner = `Digest: 1 update\n\n- Worker: ${"x".repeat(270)}\n***`;
  const store = openStore(":memory:");
  queueDigest(store, { agent: "Worker", task: "WOR-1", text: "***" }, Date.UTC(2026, 10, 17, 8));
  queueDigest(store, { agent: "Worker", text: inner.slice(inner.indexOf("- Worker") + 2) }, Date.UTC(2026, 10, 17, 8));
  const seen: { to: string; m: { text: string } }[] = [];
  // Every non-empty part is taken; any part whose body renders empty would come back `sent: false` and stall the queue.
  const d: Deps = { store, transports: ["channel-push"], send: async (to, m) => (seen.push({ to, m }), { sent: m.text.replace(/[*_`#>\s]/g, "").length > 0 }) };
  const at = Date.UTC(2026, 10, 17, 9);
  expect(await flushDigest(store, { timezone: "UTC" }, (t) => sendDigest(d, t), at)).toBe(true);
  expect(JSON.parse(store.getKv("digest:queue")!)).toEqual([]); // every item left the queue
  expect(seen.every((s) => s.m.text.replace(/[*_`#>\s]/g, "").length > 0)).toBe(true); // no empty part was handed to the phone app
  expect(seen.length).toBeGreaterThan(1);
});

// A caller-less notice is kept whole, so one can run past a chat channel's per-message ceiling: it must be split for the chat too
// rather than refused for size every tick, which would stall every later digest item behind it (AidenHQ#2684 review).
it("a chat digest splits a whole notice longer than the channel's ceiling, so it cannot block the rest", async () => {
  const cfg = { timezone: "UTC" };
  const at = Date.UTC(2026, 10, 17, 9);
  const store = openStore(":memory:");
  const long = `AidenHQ is updated. What changed: ${"detail ".repeat(600)}Every change: https://github.com/Aiden-HQ/AidenHQ/compare/abc...def`;
  await notify({ store, transports: [], attention: cfg, send: async () => ({ sent: true }) }, { kind: "owner", text: long }, undefined, at);
  queueDigest(store, { agent: "Worker", text: "after the long one" }, at - 1000);
  const sent: { to: string; m: { text: string } }[] = [];
  // A chat channel that refuses any message over 3000, as a real one would.
  const d: Deps = { store, transports: ["slack"], send: async (to, m) => (sent.push({ to, m }), { sent: Array.from(m.text).length <= 3000 }) };
  expect(await flushDigest(store, cfg, (t) => sendDigest(d, t), at)).toBe(true);
  expect(sent.every((s) => Array.from(s.m.text).length <= 3000)).toBe(true);
  expect(sent.map((s) => s.m.text).join("\n")).toContain("compare/abc...def");
  expect(sent.map((s) => s.m.text).join("\n")).toContain("after the long one");
  expect(JSON.parse(store.getKv("digest:queue")!)).toEqual([]);
});

// Task IDs become links before the split measures: a digest of short task updates that fits unlinked can run past a chat's
// ceiling once linked and be clipped while the batch is marked delivered (AidenHQ#2684 review).
it("a chat digest is measured after task links, so linked updates cannot overflow the channel", async () => {
  const cfg = { timezone: "UTC" };
  const at = Date.UTC(2026, 10, 17, 9);
  const store = openStore(":memory:");
  // ~115 short updates: each `WOR-nnn` becomes `[WOR-nnn](#/t/WOR-nnn)` on send, so the linked digest is well over 3000 while
  // the unlinked one is under it (the split must measure after linking).
  for (let n = 0; n < 115; n++) queueDigest(store, { agent: "Worker", text: `done on WOR-${100 + n}` }, at - 1000);
  const sent: { to: string; m: { text: string } }[] = [];
  const d: Deps = { store, transports: ["slack"], send: async (to, m) => (sent.push({ to, m }), { sent: Array.from(m.text).length <= 3000 }) };
  expect(await flushDigest(store, cfg, (t) => sendDigest(d, t), at)).toBe(true);
  expect(sent.length).toBeGreaterThan(1);
  expect(sent.every((s) => Array.from(s.m.text).length <= 3000)).toBe(true);
  for (let n = 0; n < 115; n++) expect(sent.map((s) => s.m.text).join("\n")).toContain(`WOR-${100 + n}`);
  expect(JSON.parse(store.getKv("digest:queue")!)).toEqual([]);
});

// A single line longer than the phone app's body cap is split too, so a long release notice's "Every change" link survives.
it("a single over-long digest line is split for the phone app, keeping its end", async () => {
  const cfg = { timezone: "UTC" };
  const at = Date.UTC(2026, 10, 17, 9);
  const store = openStore(":memory:");
  const text = `AidenHQ is updated (from 897). What changed: ${"detail ".repeat(100)}Every change: https://github.com/Aiden-HQ/AidenHQ/compare/abc...def`;
  await notify({ store, transports: ["slack"], attention: cfg, send: async () => ({ sent: true }) }, { kind: "owner", text }, undefined, at);
  const sent: { to: string; m: { text: string } }[] = [];
  const d: Deps = { store, transports: ["channel-push"], send: async (to, m) => (sent.push({ to, m }), { sent: true }) };
  expect(await flushDigest(store, cfg, (t) => sendDigest(d, t), at)).toBe(true);
  expect(sent.length).toBeGreaterThan(1);
  expect(sent.every((s) => s.m.text.length <= 300)).toBe(true);
  expect(sent.map((s) => s.m.text).join("")).toContain("compare/abc...def");
});
