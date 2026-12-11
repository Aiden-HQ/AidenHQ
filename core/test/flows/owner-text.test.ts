import { afterEach, expect, test } from "bun:test";
import type { Actor } from "../../src/kinds/index.ts";
import { redact } from "../../src/memory/index.ts";
import { MASK, TITLE_MAX, maskSecrets, taskTitle } from "../../src/text/index.ts";
import { comment } from "../../src/work/index.ts";
import { boardWorld, type BoardWorld } from "../board-world.ts";
import { VENDOR_TOKEN_SAMPLES, repeatTo } from "../vendor-tokens.ts";

let w: BoardWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const KEY = `ghp_${"a1B2c3D4e5".repeat(4)}`;
const attested: Actor = { kind: "connector", connection: "attesting", externalId: "owner", attestedOwner: true };
const bodies = async (x: BoardWorld) => (await x.q("select body from core.comments order by id")).map((r) => String(r.body));

test("maskSecrets keeps code-like references and masks a key", () => {
  expect(maskSecrets(`use ${KEY} now`)).toBe(`use ${MASK} now`);
  for (const kept of ["token: ${process.env.GITHUB_TOKEN}", "password: <your-password-here>", "api_key: config.apiKey"]) expect(maskSecrets(kept)).toBe(kept);
});

test("a long hyphenated paste with credential words is masked in linear time", () => {
  const t = Date.now();
  maskSecrets("token-secret-".repeat(1000));
  expect(Date.now() - t).toBeLessThan(500);
  const value = "x1y2z3".repeat(4);
  expect(maskSecrets(`"api_key": "${value}" and AWS_SECRET_ACCESS_KEY=${value}`)).toBe(`"api_key": "${MASK}" and AWS_SECRET_ACCESS_KEY=${MASK}`);
});

test("a key the owner types is stored masked at every entry point", async () => {
  const x = (w = await boardWorld());
  const agent = await x.agent("aiden");
  await x.q("update core.agents set key = 'chief-of-staff' where id = $1", [agent]);
  const mine = await x.call("POST", "/api/tasks", { input: { title: `Use ${KEY}`, body: `token is ${KEY}`, assignee: "me" } });
  expect(mine.status).toBe(200);
  const task = (mine.body as { id: string }).id;
  const row = (await x.q("select title, body from core.tasks where id = $1", [task]))[0];
  expect(`${row.title} ${row.body}`).not.toContain(KEY);
  expect(row.body).toContain(MASK);

  const entries: [string, () => Promise<{ status: number }>][] = [
    ["comment", () => x.call("POST", "/api/tasks/:id/comments", { params: { id: task }, input: { body: `c ${KEY}` } })],
    ["aside", () => x.call("POST", "/api/tasks/:id/aside", { params: { id: task }, input: { text: `a ${KEY}` } })],
    ["not-right", () => x.call("POST", "/api/tasks/:id/not-right", { params: { id: task }, input: { text: `n ${KEY}` } })],
    ["agent chat", () => x.call("POST", "/api/agents/:key/chat", { params: { key: "chief-of-staff" }, input: { body: `m ${KEY}` } })],
    ["assign note", () => x.call("POST", "/api/tasks/:id/assign", { params: { id: task }, input: { to: "me", note: `h ${KEY}` } })],
  ];
  for (const [name, p] of entries) expect([name, (await p()).status]).toEqual([name, 200]);
  const chat = await x.call("POST", "/api/chats", { input: { text: `${"x".repeat(100)} ${KEY}` } });
  expect(chat.status).toBe(200);

  const all = await bodies(x);
  expect(all.length).toBeGreaterThanOrEqual(6);
  expect(all.filter((b) => b.includes("ghp_"))).toEqual([]);
  expect((await x.q("select title from core.tasks")).map((r) => String(r.title)).filter((t) => t.includes("ghp_"))).toEqual([]);
  expect((await x.q("select body from core.corrections")).filter((r) => String(r.body).includes("ghp_"))).toEqual([]);
});

test("an attested owner's channel message is masked", async () => {
  const x = (w = await boardWorld());
  const agent = await x.agent("aiden");
  const task = await x.task(agent);
  await x.tx((t) => comment(t, task, { body: `owner ${KEY}`, by: attested }));
  const all = await bodies(x);
  expect(all).toContain(`owner ${MASK}`);
});

test("every vendor token shape is masked in owner text and memory (host-metrics checks a log line)", () => {
  const leaks = VENDOR_TOKEN_SAMPLES.flatMap((token) => {
    const text = `before ${token} after`;
    const masked = { owner: maskSecrets(text), memory: redact(text) };
    return Object.entries(masked)
      .filter(([, out]) => out.includes(token.split(/\s/).at(-1) ?? token) || !out.startsWith("before ") || !out.endsWith(" after"))
      .map(([name]) => `${name}: ${token.slice(0, 12)}`);
  });
  expect(leaks).toEqual([]);
});

test("memory also masks the shorter legacy shapes", () => {
  for (const token of [`ghp_${repeatTo("a1B2", 24)}`, `sk-${repeatTo("abc1", 20)}`, `github_pat_${repeatTo("ab_1", 24)}`, `ahq_${repeatTo("Ab9x", 20)}`]) expect(redact(`x ${token} y`)).toBe("x [secret] y");
});

test("a password holding a token is masked whole", () => {
  const token = VENDOR_TOKEN_SAMPLES.find((t) => t.startsWith("ahq")) ?? "";
  expect(maskSecrets(`password: "pre-${token}-post"`)).toBe(`password: "${MASK}"`);
});

test("a Slack token with an underscore is masked whole in owner text and memory", () => {
  const token = `xoxb-${repeatTo("1234567890ab_", 30)}`;
  expect(maskSecrets(`x ${token} y`)).toBe(`x ${MASK} y`);
  expect(redact(`x ${token} y`)).toBe("x [secret] y");
});

test("a key the owner types into a task's edit is stored masked", async () => {
  const x = (w = await boardWorld());
  const made = await x.call("POST", "/api/tasks", { input: { title: "Plain", body: "plain", assignee: "me" } });
  expect(made.status).toBe(200);
  const task = (made.body as { id: string }).id;
  const edited = await x.call("POST", "/api/tasks/:id/edit", { params: { id: task }, input: { title: `Use ${KEY}`, description: `token is ${KEY}` } });
  expect(edited.status).toBe(200);
  const row = (await x.q("select title, body from core.tasks where id = $1", [task]))[0];
  expect(`${row.title} ${row.body}`).not.toContain(KEY);
  expect(row.body).toBe(`token is ${MASK}`);
});

test("a title is one short line, and what was cut leads the body", () => {
  expect(taskTitle("Reply to Dana", "Details")).toEqual({ title: "Reply to Dana", body: "Details" });
  expect(taskTitle("  Reply to Dana  ", undefined)).toEqual({ title: "Reply to Dana", body: undefined });
  const whole = "**Asking** which vendor?\n\n1. Northwind\n2. Globex";
  expect(taskTitle(whole, "Context")).toEqual({ title: "**Asking** which vendor?", body: `${whole}\n\nContext` });
  const long = `${"word ".repeat(60)}end`;
  const cut = taskTitle(long, undefined);
  expect(cut.title.length).toBeLessThanOrEqual(TITLE_MAX);
  expect(cut.title.endsWith("...")).toBe(true);
  expect(cut.body).toBe(long.trim());
  // Never inside a character, and any line break ends the line.
  const emoji = taskTitle(`${"a".repeat(TITLE_MAX - 4)}😀 tail`, undefined).title;
  expect(emoji).toBe(`${"a".repeat(TITLE_MAX - 4)}😀...`);
  expect(taskTitle("first\rsecond", undefined)).toEqual({ title: "first", body: "first\rsecond" });
});
