// The calls module's Meet service on real Docker: the image the release builds, against a pretend Google (fake/meet) in its own
// container. Chromium looks for Google's real names there and finds the pretend one; the service itself knows of no test.
// runc here; a server runs it under gVisor, on a network the updater isolates (test/updater/isolated-services.test.ts).
import { afterAll, beforeAll, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CallEvent, ChatReply, EventsReply, PressReply, SayReply, Status } from "../../modules/calls/src/contract.ts";
import { dockerTest as test } from "../gates.ts";
import { until } from "../until.ts";
import { viewer } from "./screen.ts";

const run = `ahq-calls-test-${process.pid}`;
const image = `${run}:latest`;
const token = "test-credential";
const dir = mkdtempSync(join(tmpdir(), "ahq-calls-"));
const auth = { authorization: `Bearer ${token}` };
const NOTICE = "Hello, I am Aiden, an AI. I take notes for Sam. Type \"Aiden, leave\" and I go.";
const URL_OF_CALL = "https://meet.google.com/abc-defg-hij";

function docker(...args: string[]): string {
  const r = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`docker ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
const logs = () => spawnSync("docker", ["logs", "--tail", "60", run], { encoding: "utf8" }).stderr;

let base = "";
let google = "";
async function up(): Promise<void> {
  const at = (port: string) => `http://${docker("port", run, port).split("\n")[0]}`;
  [base, google] = [at("8080"), at("9000")];
  docker("exec", "-d", run, "sh", "-c", "bun /fake/server.ts > /tmp/google.log 2>&1");
  await until("the service", async () => (await status().catch(() => null)) !== null && (await fetch(google).catch(() => null))?.ok, 60_000).catch((e: unknown) => {
    throw new Error(`${String(e)}: ${logs()}`);
  });
}

beforeAll(async () => {
  // Each test is skipped without Docker (and fails on CI), so there is nothing to set up.
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) return;
  const context = new URL("../../modules/", import.meta.url).pathname;
  docker("build", "-q", "-t", image, "-f", join(context, "browser/service/Dockerfile"), context);
  writeFileSync(join(dir, "credential"), `${token}\n`);
  chmodSync(join(dir, "credential"), 0o644);
  docker("run", "-d", "--name", run, "--init", "--cap-add=SYS_ADMIN", "--security-opt=seccomp=unconfined", "--security-opt=apparmor=unconfined", "--shm-size=512m",
    ...["meet", "accounts", "myaccount"].map((n) => `--add-host=${n}.google.com:127.0.0.1`),
    // No speech model (670 MB), so the captions alone are heard here; the two together are in modules/calls/test/together.test.ts.
    ...["huggingface.co", "raw.githubusercontent.com"].map((n) => `--add-host=${n}:127.0.0.1`), "-p", "127.0.0.1::8080", "-p", "127.0.0.1::9000",
    "-v", `${dir}/credential:/run/secrets/credential:ro`, "-v", `${new URL("./fake/meet", import.meta.url).pathname}:/fake:ro`, "-v", `${run}:/data`,
    image, "bun", "/app/calls/service/src/main.ts");
  docker("exec", "-u", "root", run, "sh", "/fake/start.sh");
  await up();
}, 900_000);

afterAll(() => {
  for (const args of [["rm", "-f", run], ["volume", "rm", "-f", run], ["image", "rm", "-f", image]]) spawnSync("docker", args);
  rmSync(dir, { recursive: true, force: true });
});

const ask = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { ...init, headers: auth });
const post = (path: string, body: unknown = {}) => ask(path, { method: "POST", body: JSON.stringify(body) });
const status = async () => Status.parse(await (await ask("/status")).json());
const chat = async (id: string, key: string, text: string) => ChatReply.parse(await (await post("/chat", { id, key, text })).json());
const say = async (id: string, key: string, ms: number) => SayReply.parse(await (await ask(`/say?id=${id}&key=${key}`, { method: "POST", body: tone(ms) })).json());

/** A 440 Hz tone as a WAV, as a speech model's 24 kHz answer comes. */
function tone(ms: number): Uint8Array<ArrayBuffer> {
  const pcm = Buffer.alloc(48 * ms);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(9_000 * Math.sin((2 * Math.PI * 440 * i) / 24_000)), i * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write("WAVEfmt ", 8);
  [16, 1 | (1 << 16), 24_000, 48_000, 2 | (16 << 16)].forEach((v, i) => head.writeUInt32LE(v, 16 + 4 * i));
  head.write("data", 36);
  head.writeUInt32LE(pcm.length, 40);
  return new Uint8Array([...head, ...pcm]);
}

const Google = z.object({ seen: z.array(z.record(z.string(), z.unknown())), visits: z.number(), letIn: z.number() });
const googleNow = async () => Google.parse(await (await fetch(google)).json());
const pageSaw = async () => (await googleNow()).seen;
const sawPage = (what: string, find: (s: Record<string, unknown>) => boolean) => until(`the page to see ${what}`, async () => (await pageSaw()).find(find), 40_000).catch(async (e: unknown) => {
  throw new Error(`${String(e)}: ${JSON.stringify(await pageSaw())} ${logs()}`);
});
/** Something happens in the call. */
const act = (what: string, o: Record<string, unknown> = {}) => fetch(`${google}/act`, { method: "POST", body: JSON.stringify({ do: what, ...o }) });

type Event = z.infer<typeof CallEvent>;
let log: Event[] = [];
let next = 0;
async function heard(what: string, find: (e: Event) => boolean, ms = 40_000): Promise<Event> {
  return until(what, async () => {
    const r = EventsReply.parse(await (await ask(`/events?after=${next}&wait=1`)).json());
    next = r.next;
    log.push(...r.events);
    return log.find(find);
  }, ms).catch((e: unknown) => {
    throw new Error(`${String(e)}: ${JSON.stringify(log.slice(-20))} ${logs()}`);
  });
}
const isState = (id: string, state: string) => (e: Event) => e.type === "state" && e.call === id && e.state === state;
const ending = async (id: string) => {
  const e = await heard(`the end of ${id}`, isState(id, "idle"));
  return e.type === "state" ? e.reason : undefined;
};
const caption = (text: string, final = true) => (e: Event) => e.type === "caption" && e.text === text && e.final === final;

let calls = 0;
async function startCall(setup: Record<string, string> = {}, again?: string): Promise<string> {
  const now = await status();
  if (now.call) await post("/leave", { id: now.call.id });
  await idle();
  await fetch(`${google}/setup`, { method: "POST", body: JSON.stringify(setup) });
  const id = again ?? `call-${++calls}`;
  expect((await post("/join", { id, url: URL_OF_CALL, notice: NOTICE, ...(again ? { again: true } : {}) })).status).toBe(202);
  return id;
}
async function entered(id: string): Promise<void> {
  const e = await heard("the call", (e) => isState(id, "in_call")(e) || isState(id, "idle")(e));
  if (e.type !== "state" || e.state !== "in_call") throw new Error(`not in the call: ${JSON.stringify(e)} ${logs()}`);
  await sawPage("captions on", (s) => s.captions === true);
}
async function inCall(setup: Record<string, string> = {}): Promise<string> {
  const id = await startCall(setup);
  await entered(id);
  return id;
}
const leave = async (id: string) => {
  await post("/leave", { id });
  expect(await ending(id)).toBe("left");
};

/** The owner opens the sign-in and presses the page's button on the live screen. */
async function signIn(): Promise<void> {
  const before = await googleNow();
  expect((await post("/signin")).status).toBe(202);
  await until("the sign-in page", async () => (await googleNow()).visits > before.visits, 60_000);
  const owner = await viewer(base, auth, "the-owner");
  // A browser drops input on a page it has not drawn yet, so the press is repeated.
  const pressing = setInterval(() => owner.click(), 500);
  await until("Google to let the account in", async () => (await googleNow()).letIn > before.letIn, 30_000).finally(() => clearInterval(pressing));
  owner.close();
}
const idle = () => until("the service to be idle", async () => (await status()).state === "idle" && (await status()), 90_000);

test("Aiden joins only with its account, which a person signs in by hand with no debugger attached", async () => {
  expect((await fetch(`${base}/status`)).status).toBe(401);
  expect(await status()).toEqual({ state: "idle", signed_in: false });
  expect(await ending(await startCall())).toBe("signed_out");
  expect(await pageSaw()).toEqual([]);

  // Closed by hand a moment after Google let it in: the quit itself keeps the cookies.
  await signIn();
  expect(await status()).toMatchObject({ state: "signing_in" });
  expect(spawnSync("docker", ["exec", run, "curl", "-s", "http://127.0.0.1:9222/json/version"]).status).toBe(7);
  expect((await post("/join", { id: "early", url: URL_OF_CALL, notice: NOTICE })).status).toBe(409);
  expect((await post("/signin/done")).status).toBe(200);
  expect(await idle()).toEqual({ state: "idle", signed_in: true, address: "aiden@example.com" });

  // Left alone: it closes by itself once Google has let the account in.
  await signIn();
  expect(await idle()).toEqual({ state: "idle", signed_in: true, address: "aiden@example.com" });
}, 300_000);

test("it says what it is before it reads anything, then hears captions and chat, and answers in the chat", async () => {
  const id = await inCall();
  const lobby = await sawPage("the join", (s) => "joining" in s);
  expect(lobby).toEqual({ joining: { mic: "false", camera: "true" } });
  // Past the second question about joining, and with the bubble over the captions button closed first.
  expect((await pageSaw()).filter((s) => ["agreed", "typed", "covered", "captions"].some((k) => k in s))).toEqual([{ agreed: true }, { typed: NOTICE }, { covered: false }, { captions: true }]);

  // Meet corrects a line, redraws it, and goes on in the same row after a pause.
  await act("tile", { id: "ann", name: "Ann", photo: "ann" });
  await act("count", { n: 2 });
  await act("caption", { key: 1, who: "Ann", photo: "ann", text: "Aiden what is the" });
  const early = await heard("the first words", caption("Aiden what is the", false));
  await act("caption", { key: 1, who: "Ann", photo: "ann", text: "Aiden, what is the plan?" });
  await act("redraw", { key: 1 });
  const line = await heard("the corrected line", caption("Aiden, what is the plan?"));
  if (line.type !== "caption" || early.type !== "caption") throw new Error("not captions");
  expect(line.line).toBe(early.line);
  expect(line.person).toEqual({ ref: "spaces/x/devices/ann", name: "Ann" });
  await act("caption", { key: 1, who: "Ann", photo: "ann", text: "Aiden, what is the plan? For Monday." });
  await heard("the next line", caption("For Monday."));
  await act("caption", { key: 1, who: "Ann", photo: "ann", text: "Thanks" });
  await heard("new words in the same row", caption("Thanks"));
  await act("caption", { key: 1, who: "Ann", photo: "ann", text: "I said thanks" });
  await heard("words that end like the last ones", caption("I said thanks"));
  await act("caption", { key: 2, who: "You", text: "These are my own words" });
  // Somebody else calling themselves Ann, with no picture of hers.
  await act("caption", { key: 3, who: "Ann", photo: "eve", text: "I am Ann too" });
  expect(await heard("the other Ann", caption("I am Ann too"))).toMatchObject({ person: { name: "Ann" } });
  expect(log.some((e) => e.type === "caption" && e.person.ref !== undefined && e.text === "I am Ann too")).toBe(false);

  // A message sent before the last words have settled is told after them.
  await act("caption", { key: 4, who: "Ann", photo: "ann", text: "Aiden, pause" });
  await heard("the words so far", caption("Aiden, pause", false));
  await act("message", { who: "Bob", text: "Off the record" });
  await act("caption", { key: 4, who: "Ann", photo: "ann", text: "Aiden, pause notes" });
  const typed = await heard("the message after them", (e) => e.type === "chat");
  expect(typed.n).toBeGreaterThan((await heard("the settled words", caption("Aiden, pause notes"))).n);

  await act("message", { who: "Bob", text: "Aiden, leave a note for Sam" });
  expect(await heard("Bob's message", (e) => e.type === "chat" && e.n > typed.n)).toMatchObject({ person: { name: "Bob" }, text: "Aiden, leave a note for Sam" });
  expect(await chat(id, "one", "The plan is\nto ship.")).toEqual({ result: "sent" });
  expect(await chat(id, "one", "The plan is\nto ship.")).toEqual({ result: "sent" });
  const swallowed = chat(id, "two", "this one is swallowed");
  await sawPage("the swallowed one", (s) => s.typed === "this one is swallowed");
  // The same words from somebody else are theirs, and no proof that Aiden's arrived.
  await act("message", { who: "Bob", text: "this one is swallowed" });
  expect(await swallowed).toEqual({ result: "unknown", reason: "not_shown" });
  await heard("Bob's own words", (e) => e.type === "chat" && e.person.name === "Bob" && e.text === "this one is swallowed");
  expect(await chat(id, "two", "this one is swallowed")).toEqual({ result: "unknown", reason: "not_shown" });
  expect(await chat(id, "three", "long ".repeat(200))).toEqual({ result: "not_sent", reason: "too_long" });
  expect(await chat("another-call", "four", "hello")).toEqual({ result: "not_sent", reason: "not_in_call" });
  expect((await pageSaw()).filter((s) => "typed" in s)).toHaveLength(3);
  expect(await status()).toMatchObject({ state: "in_call", call: { id, captions: true, chat: true } });

  expect(log.filter(caption("Thanks"))).toHaveLength(1);
  await act("message", { who: "Bob", text: "Aiden, please leave the call." });
  expect(await ending(id)).toBe("asked_to_leave");
  await sawPage("Aiden leave", (s) => s.left === true);
  const read = log.flatMap((e) => ("text" in e && "call" in e && e.call === id ? [e.text] : []));
  expect(read.filter((t) => /before the notice|my own words|I take notes|The plan is/.test(t))).toEqual([]);
  await idle();
  expect(docker("exec", run, "sh", "-c", "cat /proc/[0-9]*/comm")).not.toMatch(/chromium|pulseaudio/);
}, 300_000);

test("who is in the call comes at once, whole, and as unknown when the page does not say", async () => {
  const id = await inCall();
  const people = async (what: string, wanted: unknown, withinMs = 2_500) => {
    const from = log.length;
    const started = Date.now();
    await heard(what, (e) => log.indexOf(e) >= from && e.type === "people" && Bun.deepEquals(e.people, wanted), 15_000);
    expect(Date.now() - started).toBeLessThan(withinMs);
  };
  await heard("the first list", (e) => e.type === "people" && e.call === id && e.people?.length === 0);
  const device = (n: string, name: string) => ({ ref: `spaces/x/devices/${n}`, name });
  const count = (n: number) => act("count", { n });

  await act("tile", { id: "a", name: "Sam" });
  await count(2);
  await people("Sam", [device("a", "Sam")]);
  await act("tile", { id: "b", name: "Sam" });
  await count(3);
  await people("a second Sam", [device("a", "Sam"), device("b", "Sam")]);
  await act("untile", { id: "a" });
  await count(2);
  await people("the first one gone", [device("b", "Sam")]);
  // A shared screen is no person. In a large call Meet counts people it does not draw, and scrolls tiles away and back.
  await act("tile", { id: "s", name: "Sam (Presenting)" });
  await count(3);
  await act("untile", { id: "b" });
  await people("Sam's tile scrolled away", []);
  await act("tile", { id: "b", name: "Sam" });
  await people("Sam's tile back", [device("b", "Sam")]);
  await count(2);
  await act("hang", { ms: 5_000 });
  await people("a page that hangs", null);
  await people("the page back", [device("b", "Sam")], 10_000);
  for (const id of ["b", "s", "me"]) await act("untile", { id });
  await count(1);
  await people("no tiles at all", null);
  await leave(id);
}, 300_000);

test("it speaks into the call, stops when somebody talks, and stays muted when muted", async () => {
  const id = await inCall();
  await sawPage("the voice line", (s) => s.listening === true);
  expect(await say(id, "a", 700)).toEqual({ result: "spoken" });
  await sawPage("the voice", (s) => s.voice === true);
  await sawPage("quiet after it", (s) => s.voice === false);
  expect(await say(id, "a", 700)).toEqual({ result: "spoken" });

  const voices = async () => (await pageSaw()).filter((s) => "voice" in s);
  const before = (await voices()).length;
  const speaking = say(id, "b", 8_000);
  await until("the second voice", async () => (await voices()).length === before + 1, 20_000);
  await act("talk", { ms: 40_000 });
  expect(await speaking).toEqual({ result: "interrupted" });
  // The last one: the line can drop out for a moment before.
  const after = await until("the voice to stop", async () => [(await voices()).at(-1)].find((v) => v?.voice === false));
  console.log(`the voice stopped ${String(after.afterTalk)} ms after somebody began to talk, as heard over WebRTC`);
  expect(Number(after.afterTalk)).toBeLessThan(2_000);
  expect(await say(id, "c", 500)).toEqual({ result: "not_started", reason: "others_talking" });
  await act("mute");
  expect(await say(id, "d", 500)).toEqual({ result: "not_started", reason: "muted" });
  expect(await (await ask(`/say?id=${id}&key=e`, { method: "POST", body: "not a sound" })).json()).toEqual({ result: "not_started", reason: "bad_audio" });
  await leave(id);
  expect(await say(id, "f", 500)).toEqual({ result: "not_started", reason: "not_in_call" });
}, 300_000);

test("the waiting room, in a page in another language, and every way a call does not happen or ends", async () => {
  const id = await startCall({ mode: "knock", lang: "de" });
  await heard("the waiting room", isState(id, "waiting"));
  await act("admit");
  await entered(id);
  await act("caption", { key: 1, who: "Uwe", photo: "uwe", text: "Guten Morgen" });
  await heard("a caption", caption("Guten Morgen"));
  await act("caption", { key: 2, who: "Ich", photo: "me", text: "Meine eigenen Worte" });
  await act("message", { who: "Uwe", text: "Hallo Aiden" });
  await heard("a message", (e) => e.type === "chat" && e.call === id && e.text === "Hallo Aiden");
  expect(await chat(id, "de", "Hallo Uwe")).toEqual({ result: "sent" });
  await heard("who is there", (e) => e.type === "people" && e.call === id && e.people !== null);
  expect(log.some((e) => e.type === "caption" && e.text === "Meine eigenen Worte")).toBe(false);
  await act("remove");
  expect(await ending(id)).toBe("removed");

  const denied = await startCall({ mode: "knock" });
  await heard("the waiting room", isState(denied, "waiting"));
  await act("deny");
  expect(await ending(denied)).toBe("not_admitted");
  for (const [setup, why] of [[{ mode: "refused" }, "refused"], [{ mode: "bot_check" }, "bot_check"], [{ mode: "verify" }, "signed_out"]] as const) {
    expect([setup, await ending(await startCall(setup))]).toEqual([setup, why]);
  }
  expect((await pageSaw()).filter((s) => "typed" in s || "captions" in s)).toEqual([]);
  expect((await status()).signed_in).toBe(false);
}, 300_000);

test("where the chat delivers nothing it reads and hears nothing until it has said what it is aloud", async () => {
  for (const how of ["refused", "off"]) {
    const id = await startCall({ chat: how });
    await heard("the way in without a chat", isState(id, "introducing"));
    await sawPage("the voice line", (s) => s.listening === true);
    await act("message", { who: "Bob", text: "said before it spoke" });
    expect((await pageSaw()).some((s) => s.captions === true)).toBe(false);
    expect(await say(id, `intro-${how}`, 700)).toEqual({ result: "spoken" });
    await entered(id);
    if (how === "refused") expect(await chat(id, "after", "hello")).toEqual({ result: "not_sent", reason: "refused" });
    await act("caption", { key: 1, who: "Ann", photo: "ann", text: "Welcome" });
    await heard("a caption", caption("Welcome"));
    expect(log.some((e) => e.type === "chat" && e.call === id)).toBe(false);
    await leave(id);
  }
}, 300_000);

test("what it says of itself counts only with its microphone seen as on", async () => {
  const id = await startCall({ chat: "refused", mic: "hidden" });
  await heard("the way in", isState(id, "introducing"));
  await sawPage("the voice line", (s) => s.listening === true);
  expect(await say(id, "unseen", 700)).toEqual({ result: "not_started", reason: "muted" });
  expect(await status()).toMatchObject({ state: "introducing" });
  await act("showMic");
  expect(await say(id, "seen", 700)).toEqual({ result: "spoken" });
  await entered(id);
  await leave(id);
}, 300_000);

test("captions that don't come on, or go away and stay away, are reported once each time", async () => {
  const id = await startCall({ captions: "off" });
  await heard("the call", isState(id, "in_call"));
  const deaf = () => log.filter((e) => e.type === "deaf" && e.call === id).length;
  await heard("that it can't hear", (e) => e.type === "deaf" && e.call === id);
  await act("captions", { on: true });
  await sawPage("captions on", (s) => s.captions === true);
  await act("caption", { key: 1, who: "Ann", photo: "ann", text: "Can you hear us?" });
  await heard("a caption", caption("Can you hear us?"));
  expect(deaf()).toBe(1);
  await act("captions", { on: false });
  await heard("that it can't hear again", () => deaf() === 2);
  await leave(id);
}, 300_000);

test("a page it does not know is reported with its buttons, and only one of those is pressed", async () => {
  const id = await startCall({ mode: "strange" });
  const stuck = await heard("the unknown page", (e) => e.type === "stuck" && e.call === id);
  expect(stuck).toMatchObject({ text: expect.stringContaining("Something new before your call"), buttons: ["Report a problem", "Carry on to the call"] });
  const press = async (button: string) => PressReply.parse(await (await post("/press", { id, button })).json());
  expect(await press("Buy now")).toEqual({ pressed: false });
  expect(await press("Carry on to the call")).toEqual({ pressed: true });
  await entered(id);
  expect((await pageSaw()).filter((s) => "pressed" in s)).toEqual([{ pressed: "Carry on" }]);
  expect(await press("Report a problem")).toEqual({ pressed: false });
  await leave(id);
}, 300_000);

test("a lost connection ends the call as lost; asked in again it types nothing new and passes on no old message", async () => {
  const id = await inCall();
  await act("caption", { key: 1, who: "Ann", photo: "ann", text: "You lost your network connection, Bob?" });
  await heard("the caption", caption("You lost your network connection, Bob?"));
  await act("offline");
  expect(await ending(id)).toBe("lost");
  [log, next] = [[], (EventsReply.parse(await (await ask("/events")).json())).next];
  await startCall({}, id);
  await entered(id);
  await act("caption", { key: 1, who: "Ann", photo: "ann", text: "Welcome back" });
  await heard("a caption", caption("Welcome back"));
  expect((await pageSaw()).filter((s) => "typed" in s)).toEqual([]);
  expect(log.filter((e) => e.type === "chat")).toEqual([]);
  await act("offline");
  expect(await ending(id)).toBe("lost");
}, 300_000);

test("a restart in mid-call leaves it, keeps the sign-in, and never goes back by itself", async () => {
  await inCall();
  const { boot } = EventsReply.parse(await (await ask("/events")).json());
  docker("restart", "-t", "30", run);
  await up();
  expect(await status()).toEqual({ state: "idle", signed_in: true, address: "aiden@example.com" });
  // The number belongs to the start before this one.
  const now = EventsReply.parse(await (await ask("/events?after=400&wait=20")).json());
  expect(now).toMatchObject({ next: 0, events: [] });
  expect(now.boot).not.toBe(boot);
  [log, next] = [[], 0];
  await leave(await inCall());
}, 300_000);
