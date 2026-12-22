// The browser service on real Docker: the image the release builds, its bridge (the contract in modules/browser/src) and a real
// page in its own Chromium. runc here, so Chromium's setuid sandbox gets SYS_ADMIN; a server runs it under gVisor, with every
// capability dropped, on a network the updater isolates (test/updater/isolated-services.test.ts).
import { afterAll, beforeAll, expect } from "bun:test";
import type { z } from "zod";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandReply, ControlReply, ResetReply, State, type Op } from "../../modules/browser/src/contract.ts";
import { dockerTest as test } from "../gates.ts";
import { until } from "../until.ts";

const run = `ahq-browser-test-${process.pid}`;
const image = `${run}:latest`;
const token = "test-credential";
const dir = mkdtempSync(join(tmpdir(), "ahq-browser-"));
const auth = { authorization: `Bearer ${token}` };

function docker(...args: string[]): string {
  const r = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`docker ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A page that counts what reaches it in its title, sends a form, keeps a cookie, and has one address that never answers. */
const SITE = `
let sent = 0;
const html = (title, body) => new Response('<!doctype html><title>' + title + '</title>' + body, { headers: { "content-type": "text/html" } });
Bun.serve({ port: 8000, hostname: "127.0.0.1", idleTimeout: 0, async fetch(req) {
  const url = new URL(req.url);
  if (url.pathname === "/hang") await new Promise(() => {});
  if (url.pathname === "/login") return new Response("<title>in</title>", { headers: { "content-type": "text/html", "set-cookie": "session=kept; Max-Age=3600; Path=/" } });
  if (url.pathname === "/who") return html("who " + (req.headers.get("cookie") ?? "nobody"), "");
  if (url.pathname === "/send") return html("sent " + ++sent, "<p>" + url.searchParams.get("q") + "</p>");
  if (url.pathname === "/count") return html("drawing", '<body style="margin:0;height:100vh">here<script>let n=0;onclick=()=>document.title="clicks "+(++n);new PerformanceObserver(()=>setTimeout(()=>requestAnimationFrame(()=>document.title="clicks "+n),500)).observe({type:"paint",buffered:true})</script>');
  return html("form", '<form action="/send"><input name=q aria-label=words><button>Send</button></form>');
} });`;

let base = "";
async function up(): Promise<void> {
  base = `http://${docker("port", run, "8080").split("\n")[0]}`;
  docker("exec", "-d", run, "bun", "-e", SITE);
  await until("the browser", async () => (await state().catch(() => null))?.browser === "up", 120_000).catch((e: unknown) => {
    throw new Error(`${String(e)}: ${docker("logs", "--tail", "50", run)}`);
  });
}

beforeAll(async () => {
  // Each test is skipped without Docker (and fails on CI), so there is nothing to set up.
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) return;
  const context = new URL("../../modules/browser/", import.meta.url).pathname;
  docker("build", "-q", "-t", image, "-f", join(context, "service/Dockerfile"), context);
  writeFileSync(join(dir, "credential"), `${token}\n`);
  chmodSync(join(dir, "credential"), 0o644);
  docker("run", "-d", "--name", run, "--init", "--cap-add=SYS_ADMIN", "--security-opt=seccomp=unconfined", "--security-opt=apparmor=unconfined",
    "--shm-size=512m", "-p", "127.0.0.1::8080", "-v", `${dir}/credential:/run/secrets/credential:ro`, "-v", `${run}:/data`, image);
  await up();
}, 900_000);

afterAll(() => {
  for (const args of [["rm", "-f", run], ["volume", "rm", "-f", run], ["image", "rm", "-f", image]]) spawnSync("docker", args);
  rmSync(dir, { recursive: true, force: true });
});

const post = async (path: string, body: unknown) => (await fetch(`${base}${path}`, { method: "POST", headers: auth, body: JSON.stringify(body) })).json();
const state = async () => State.parse(await (await fetch(`${base}/state`, { headers: auth, signal: AbortSignal.timeout(5_000) })).json());

let n = 0;
const id = () => `command-${++n}`;
async function command(op: z.infer<typeof Op>, at: { id?: string; generation?: number; instanceId?: string } = {}) {
  const s = await state();
  return CommandReply.parse(await post("/command", { instanceId: at.instanceId ?? s.instanceId, generation: at.generation ?? s.generation, id: at.id ?? id(), command: op }));
}
async function control(mode: "none" | "agent" | "owner", controllerId?: string) {
  const s = await state();
  return ControlReply.parse(await post("/control", { instanceId: s.instanceId, expectedGeneration: s.generation, generation: s.generation + 1, mode, ...(controllerId ? { controllerId } : {}) }));
}
const snapshotOf = (r: z.infer<typeof CommandReply>) => {
  if (!r.ok || r.state !== "done") throw new Error(`not done: ${JSON.stringify(r)}`);
  return r.result;
};
const refOf = (snapshot: string, what: RegExp) => snapshot.split("\n").find((l) => what.test(l))!.match(/ref=(e\d+)/)![1]!;

/** A viewer past the RFB handshake: `click` presses the left button in the middle of the screen. */
async function viewer(name: string) {
  const ws = new WebSocket(`${base.replace("http", "ws")}/screen?viewer=${name}`, { headers: auth } as never);
  ws.binaryType = "arraybuffer";
  const got: number[] = [];
  let closed = false;
  ws.onmessage = (e) => void got.push(...new Uint8Array(e.data as ArrayBuffer));
  ws.onclose = () => void (closed = true);
  const read = async (bytes: number) => {
    await until("the screen", async () => closed || got.length >= bytes);
    if (got.length < bytes) throw new Error("the screen closed");
    return got.splice(0, bytes);
  };
  await read(12);
  ws.send(new TextEncoder().encode("RFB 003.008\n"));
  await read((await read(1))[0]!);
  ws.send(new Uint8Array([1]));
  await read(4);
  ws.send(new Uint8Array([1]));
  await read(24);
  const pointer = (buttons: number) => ws.send(new Uint8Array([5, buttons, 2, 128, 1, 144]));
  return {
    closed: () => closed,
    /** Moves there, then presses and releases. */
    click() {
      pointer(0);
      pointer(1);
      pointer(0);
    },
    close: () => ws.close(),
  };
}

test("only the kernel's bearer is answered, and nobody drives until given control", async () => {
  expect((await fetch(`${base}/state`)).status).toBe(401);
  expect((await fetch(`${base}/screen?viewer=viewer-one`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
  expect(await state()).toMatchObject({ contract: 1, browser: "up", profile: "new", mode: "none", generation: 0 });
  expect(await command({ op: "snapshot" })).toMatchObject({ ok: false, code: "wrong_mode" });
}, 60_000);

test("the agent reads and acts on a real page, and a repeated command id never runs twice", async () => {
  expect(await control("agent")).toMatchObject({ ok: true, mode: "agent", interrupted: false });
  const page = snapshotOf(await command({ op: "open", url: "http://127.0.0.1:8000/" }));
  const words = refOf(page.snapshot!, /textbox "words"/);
  const effect = id();
  const typed: z.infer<typeof Op> = { op: "type", ref: words, text: "--help is not a flag", submit: true };
  const first = await command(typed, { id: effect });
  expect(first).toMatchObject({ ok: true, state: "done" });
  await until("the form to be sent", async () => (await state()).page?.title === "sent 1").catch(async (e: unknown) => {
    throw new Error(`${String(e)}: ${JSON.stringify({ first, now: await state(), page: await command({ op: "snapshot" }) })}`);
  });
  expect(await command(typed, { id: effect })).toEqual(first);
  expect(await command({ op: "scroll", direction: "down" }, { id: effect })).toMatchObject({ ok: false, code: "id_reused" });
  const sent = snapshotOf(await command({ op: "snapshot" }));
  expect(sent.title).toBe("sent 1");
  expect(sent.snapshot).toContain("--help is not a flag");
  expect(await command({ op: "click", ref: "e999" })).toMatchObject({ ok: false, code: "stale_ref" });
  expect(await command({ op: "snapshot" }, { generation: 0 })).toMatchObject({ ok: false, code: "stale_generation" });
  expect(await command({ op: "snapshot" }, { instanceId: "another-instance" })).toMatchObject({ ok: false, code: "stale_instance" });
}, 120_000);

test("a viewer speaking an older RFB version is cut off before it can slip input past the filter", async () => {
  const ws = new WebSocket(`${base.replace("http", "ws")}/screen?viewer=old-viewer`, { headers: auth } as never);
  let code: number | undefined;
  ws.onclose = (e) => void (code = e.code);
  // Sent in answer to the screen's own greeting, so the screen was there to refuse nothing itself.
  ws.onmessage = () => ws.send(new TextEncoder().encode("RFB 003.003\n"));
  await until("the old viewer to be cut off", async () => code !== undefined);
  expect(code).toBe(1002);
}, 60_000);

test("only the controller's clicks reach the page, and a reconnect replaces the older socket", async () => {
  snapshotOf(await command({ op: "open", url: "http://127.0.0.1:8000/count" }));
  // A browser drops input on a page it has not drawn yet.
  await until("the page to be drawn", async () => (await state()).page?.title === "clicks 0");
  expect(await control("owner", "viewer-one")).toMatchObject({ ok: true, mode: "owner" });
  expect(await command({ op: "snapshot" })).toMatchObject({ ok: false, code: "wrong_mode" });
  const other = await viewer("viewer-two");
  other.click();
  expect((await state()).page?.title).toBe("clicks 0");
  const older = await viewer("viewer-one");
  const owner = await viewer("viewer-one");
  await until("the older socket to close", async () => older.closed());
  // The bystander's click went first: one click counted means only the controller's arrived.
  owner.click();
  await until("the click", async () => (await state()).page?.title === "clicks 1");
  owner.close();
  other.close();
}, 120_000);

test("taking over mid-command stops its driver, and the command says its end is not known", async () => {
  await control("agent");
  const s = await state();
  const hanging = { instanceId: s.instanceId, generation: s.generation, id: id(), command: { op: "open", url: "http://127.0.0.1:8000/hang" } };
  const pending = post("/command", hanging);
  await until("the command to be running", async () => CommandReply.parse(await post("/command", { ...hanging, id: id(), command: { op: "snapshot" } })).ok === false);
  expect(await post("/command", hanging)).toEqual({ ok: true, state: "pending" });
  const started = Date.now();
  expect(await control("owner", "viewer-one")).toMatchObject({ ok: true, interrupted: true });
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(CommandReply.parse(await pending)).toMatchObject({ ok: true, state: "unknown" });
}, 120_000);

test("a restart keeps the logins and starts a new instance with nobody driving; reset forgets them", async () => {
  await control("agent");
  snapshotOf(await command({ op: "open", url: "http://127.0.0.1:8000/login" }));
  const before = await state();
  docker("restart", "-t", "30", run);
  await up();
  const after = await state();
  expect(after).toMatchObject({ profile: "ok", mode: "none", generation: 0 });
  expect(after.instanceId).not.toBe(before.instanceId);
  await control("agent");
  expect(snapshotOf(await command({ op: "open", url: "http://127.0.0.1:8000/who" })).title).toBe("who session=kept");
  const s = await state();
  const reset = { instanceId: s.instanceId, generation: s.generation, id: "reset-once" };
  const done = ResetReply.parse(await post("/reset", reset));
  expect(done).toMatchObject({ ok: true });
  expect(ResetReply.parse(await post("/reset", reset))).toEqual(done);
  expect(await state()).toMatchObject({ profile: "new", mode: "none", browser: "up" });
  await control("agent");
  expect(snapshotOf(await command({ op: "open", url: "http://127.0.0.1:8000/who" })).title).toBe("who nobody");
}, 300_000);
