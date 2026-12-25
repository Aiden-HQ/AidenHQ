// The operator scripts (ops/operator/) against a real core: the one-time sign-in through the owner's OAuth (loopback listener, the
// owner approving in a browser session), then `msg` as the operator's labelled post that wakes an agent on a closed chat.
import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexTask } from "../../src/search/index.ts";
import { boardPart } from "../../src/board/index.ts";
import { TaskId } from "../../src/kinds/index.ts";
import { until } from "../until.ts";
import { signIn } from "../board-world.ts";
import { world } from "../fixture.ts";

const OPS = join(import.meta.dir, "..", "..", "..", "ops", "operator");
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const run = (file: string, args: string[], env: Record<string, string>, input = "") =>
  new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const p = spawn(file, args, { env: { PATH: process.env.PATH ?? "", ...env } });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code: code ?? 1, out, err }));
    p.stdin.end(input);
  });

const ops = (sub: string, args: string[], env: Record<string, string>, input = "") => run("node", [join(OPS, "aidenhq-ops.mjs"), sub, ...args], env, input);

test("sign in once, then msg posts as the operator and wakes the agent, reopening a closed chat", async () => {
  const w = await world({ parts: { board: boardPart }, board: { listen: { port: 0, hostname: "127.0.0.1" } } });
  cleanups.push(() => w.close());
  const base = w.core.http?.url ?? "";
  // The owner's browser session.
  const cookie = await signIn(w, base);

  const dir = mkdtempSync(join(tmpdir(), "ops-"));
  const env = { AIDENHQ_OPS_DIR: dir };
  // `login`: the script prints the address; the owner opens it signed in and approves; the browser lands on the script's loopback listener.
  const login = spawn("node", [join(OPS, "aidenhq-ops.mjs"), "login", "--url", base, "--no-open"], { env: { PATH: process.env.PATH ?? "", ...env } });
  let said = "";
  const link = await new Promise<string>((resolve, reject) => {
    login.stdout.on("data", (d) => {
      said += d;
      const m = /(http\S+\/oauth2\/authorize\?\S+)/.exec(said);
      if (m?.[1]) resolve(m[1]);
    });
    login.on("close", () => reject(new Error(`login ended: ${said}`)));
  });
  const auth = await fetch(link, { headers: { cookie }, redirect: "manual" });
  const consent = new URL(auth.headers.get("location") ?? "", base);
  const ok = await fetch(`${base}/oauth2/consent`, { method: "POST", headers: { cookie, origin: base, "content-type": "application/json" }, body: JSON.stringify({ accept: true, oauth_query: consent.hash.slice(consent.hash.indexOf("?") + 1) }) });
  await fetch(String((await ok.json()).url));
  await new Promise((r) => login.on("close", r));
  expect(statSync(join(dir, "tokens.json")).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(join(dir, "tokens.json"), "utf8")).refresh_token).toEqual(expect.any(String));

  const chief = await w.agent("chief-of-staff");
  const internal = await w.agent("core-box-proof");
  const paused = await w.agent("paused-root");
  await w.q("update core.agents set internal = true where workspace_id = $1 and id = $2", [w.ws, internal]);
  await w.q("update core.agents set enabled = false where workspace_id = $1 and id = $2", [w.ws, paused]);
  let n = 0;
  w.bodies.set(chief, async () => ({ reply: `heard ${++n}` }));
  const chatOf = async () => String((await w.q("select chat_task from core.agents where id = $1", [chief]))[0]?.chat_task);

  // No task: the agent's own chat, made by the first message. The post is the operator's, labelled in code, with no marker text.
  const first = await ops("msg", ["chief-of-staff"], env, "Heads-up from the operator.\n");
  expect(first.code).toBe(0);
  expect(first.out.trim()).toMatch(/^200 T-\d+$/);
  const chat = await chatOf();
  const posted = async () => (await w.q("select body, authority, operator, author->>'kind' as by from core.comments where task_id = $1 and author->>'kind' <> 'agent' order by at, id", [chat]));
  await until("the agent's reply", async () => (await w.q("select 1 from core.comments where task_id = $1 and author->>'kind' = 'agent' and kind = 'comment'", [chat])).length === 1);
  expect((await posted())[0]).toMatchObject({ authority: "owner", operator: true });
  expect(String((await posted())[0]?.body)).toContain("Heads-up from the operator.");
  expect(String((await posted())[0]?.body)).not.toContain("aidenhq-from");

  // A closed chat, reached by its number (a WOR-n names the same number): the post reopens it and the agent answers.
  const num = Number((await w.q("select number from core.tasks where id = $1", [chat]))[0]?.number);
  await w.q("update core.tasks set status = 'done' where id = $1", [chat]);
  const second = await ops("msg", [`WOR-${num}`], env, "Second post, after the chat closed.");
  expect([second.code, second.out.trim()]).toEqual([0, `200 T-${num}`]);
  await until("the agent's reply", async () => (await w.q("select 1 from core.comments where task_id = $1 and author->>'kind' = 'agent' and kind = 'comment'", [chat])).length === 2);
  expect((await w.q("select status from core.tasks where id = $1", [chat]))[0]?.status).not.toBe("done");

  // Refused loudly: an unknown task, an empty message.
  const none = await ops("msg", ["T-99999999"], env, "x");
  expect(none.code).not.toBe(0);
  expect(none.err).toMatch(/refused/);
  expect((await ops("msg", [`T-${num}`], env, "  \n")).code).not.toBe(0);

  // The other readers run against the same core.
  for (const [script, args] of [["approvals", []], ["forms", []], ["alerts", []], ["tick", [`T-${num}`]]] as const) {
    const r = await ops(script, [...args], env);
    expect([script, r.code, r.err]).toEqual([script, 0, ""]);
  }
  // A long ask is not silently cut: tick names the chat and points at the exact part to read, and get_task returns it whole.
  const longAsk = `Operator ask: sudo apt-get update && sudo apt-get install -y gocryptfs\n\n${"Run the one-time host-root install. ".repeat(60)}Done when: \`gocryptfs -version\` reports 2.4.`;
  const longPosted = await ops("msg", [`T-${num}`], env, longAsk);
  expect(longPosted.code).toBe(0);
  const longComment = (await w.q("select id, body from core.comments where task_id = $1 and body like 'Operator ask:%' order by at desc, id desc limit 1", [chat]))[0];
  const longId = String(longComment?.id ?? "");
  const tick = await ops("tick", [`T-${num}`], env);
  expect([tick.code, tick.err]).toEqual([0, ""]);
  expect(tick.out).toContain(`== Aiden chat T-${num} (last 3)`);
  const cutLine = tick.out.split("\n").find((line) => line.includes("truncated"));
  expect(cutLine).toBeDefined();
  expect(cutLine).toContain(`T-${num}`);
  expect(cutLine).toContain(longId);
  expect(tick.out.split("\n").filter((line) => line.includes("truncated"))).toHaveLength(1);
  const shortLine = tick.out.split("\n").find((line) => line.includes("heard "));
  expect(shortLine).toBeDefined();
  expect(shortLine).not.toContain("truncated");
  const whole = await ops("call", ["get_task", JSON.stringify({ id: `T-${num}`, part: longId })], env);
  expect(whole.code).toBe(0);
  const full = String(JSON.parse(whole.out).text ?? "");
  expect(full.replace(/^<untrusted-data source="[^"]*">|<\/untrusted-data>$/g, "")).toBe(String(longComment?.body ?? ""));
  // The Maintainer watch's fleet half: tasks found by words.
  const made = await run("node", [join(OPS, "aidenhq-ops.mjs"), "call", "create_task", JSON.stringify({ title: "Maintainer sweep of the open issues" })], env);
  await w.core.store.tx((tx) => indexTask(tx, w.ws, TaskId.parse(JSON.parse(made.out).id)));
  const found = await run("node", [join(OPS, "aidenhq-ops.mjs"), "find", "Maintainer"], env);
  expect(found.code).toBe(0);
  expect(found.out).toMatch(/^ {2}T-\d+ open .*Maintainer sweep of the open issues<\/untrusted-data>$/m);
  writeFileSync(join(dir, "mock.png"), Buffer.from("89504e470d0a1a0a0000", "hex"));
  const attached = await ops("attach", [`T-${num}`, join(dir, "mock.png")], env);
  expect([attached.code, attached.out.trim()]).toEqual([0, "mock.png 200"]);
  expect((await w.q("select name, mime from core.attachments where task_id = $1", [chat]))[0]).toMatchObject({ name: "mock.png", mime: "image/png" });
}, 120_000);
