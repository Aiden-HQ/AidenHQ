// Phase 5's gate: the owner signs in to the built web served by the kernel's one listener, changes settings in a real
// browser, and the kernel's next model step and next agent write follow at once, with Undo and a second page's stale save.
// It needs a Chromium that playwright-core can launch (`bunx playwright-core install chromium-headless-shell`) and the
// web's dependencies (`cd core/web && bun install`); without either it skips and says why, except on CI, where it fails.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import { z } from "zod";
import type { AgentId, TaskId, UserId } from "../../src/kinds/index.ts";
import type { AttemptCtx } from "../../src/work/index.ts";
import type { Executor, ReviewHook } from "../../src/writes/index.ts";
import { owner, world, type World } from "../fixture.ts";
import { until } from "../until.ts";
import { boardPart } from "../../src/board/index.ts";

const web = fileURLToPath(new URL("../../web/", import.meta.url));
const why = !existsSync(join(web, "node_modules")) ? "core/web has no node_modules (run `bun install` there)" : undefined;
const browser: Browser | undefined = why
  ? undefined
  : await chromium.launch().catch((e: unknown) => {
      console.warn(`phase5-gate: no Chromium playwright-core can launch (${String(e).split("\n")[0]}); run \`bunx playwright-core install chromium-headless-shell\``);
      return undefined;
    });
// CI installs both (ci.yml core-pg), so there a missing one fails instead of skipping: a skipped gate proves nothing.
if (!browser && process.env.CI) throw new Error(`phase5-gate: ${why ?? "no browser"} on CI`);
if (why) console.warn(`phase5-gate: skipped: ${why}`);
else if (!browser) console.warn("phase5-gate: skipped: no browser");

const alex = { email: "alex@example.com", name: "Alex", password: "phase five gate password" };
const Out = z.object({ say: z.string() });
let w: World | undefined;
let dist: string | undefined;
let ctx: BrowserContext | undefined;
const delivered: unknown[] = [];

beforeAll(async () => {
  if (!browser) return;
  // The web built fresh for this run, served the way production serves it: static files on the kernel's listener.
  dist = mkdtempSync(join(tmpdir(), "phase5-web-"));
  const built = spawnSync("bun", ["run", "build", "--outDir", dist, "--logLevel", "error"], { cwd: web, encoding: "utf8", env: { ...process.env, NODE_ENV: "production" } });
  if (built.status !== 0) throw new Error(`the web build failed: ${built.stderr}`);
  const executor: Executor = { execute: async (c) => (delivered.push(c.args), { outcome: "delivered", result: { ok: true } }) };
  const review: ReviewHook = async () => ({ decision: "approve", reason: "a note to a teammate" });
  w = await world({ parts: { board: boardPart }, executor, review, board: { listen: { port: 0, hostname: "127.0.0.1", webDir: dist } } });
  ctx = await browser.newContext({ viewport: { width: 1512, height: 982 } });
});

afterAll(async () => {
  await ctx?.close();
  await browser?.close();
  await w?.close();
  if (dist) rmSync(dist, { recursive: true, force: true });
});

// The fixture's owner has no password: Alex signs up with one and an authenticator, as on a fresh install.
async function signUp(x: World): Promise<{ user: UserId; code: () => Promise<string> }> {
  await x.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [x.ownerId]));
  const user = await x.core.identity.signUp(x.ws, alex);
  if (typeof user !== "string") throw new Error(`sign-up failed: ${user.why}`);
  const enrolled = await x.core.identity.enrollTotp(alex);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const secret = base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "");
  return { user, code: () => createOTP(secret).totp() };
}

const spendInput = (p: Page) => p.getByRole("spinbutton", { name: "Daily spend limit" });
const receipt = (p: Page) => p.locator(".st-receipt");
// A control's shown value catches up with a save or an Undo once the page re-reads.
const shows = (l: Locator, value: string) => until(`the control shows ${value}`, async () => (await l.inputValue()) === value);
const pressed = (l: Locator) => until("the choice is pressed", async () => (await l.getAttribute("aria-pressed")) === "true");

test.skipIf(!browser)(
  "phase 5 gate: settings saved in the browser apply live, undo, conflict across pages, and autonomy gates writes",
  async () => {
    const x = w!;
    const url = x.core.http!.url;
    const { user, code } = await signUp(x);
    const agent = await x.agent("mailer");
    await x.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write')", [x.ws]);
    await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [x.ws, agent]);
    const task = (title: string) => x.task(agent, { title, by: owner(user) });
    const dayLimit = async () => (await x.core.settings.read(x.ws, [{ kind: "setting", key: "spend_day_usd" }]))[0]?.value;
    const autonomy = async () => (await x.core.settings.read(x.ws, [{ kind: "setting", key: "autonomy" }]))[0]?.value;

    // One model step of `usd` on a fresh task (Task 4's harness); resolves to the attempt.
    const modelStep = async (usd: number) => {
      x.bodies.set(agent, async (a: AttemptCtx) => (await a.model("m#1", { schema: Out, estimateUsd: usd, call: async () => ({ value: { say: "hi" }, receipt: { model: "m", costUsd: usd, tokens: {} } }) }), {}));
      const t = await task("Think");
      await x.settled(t);
      return (await x.attempts(t))[0];
    };
    // One reversible write (`chat.send`) on a fresh task.
    const write = async () => {
      x.bodies.set(agent, async (a: AttemptCtx) => (await a.tool("w", { connection: "chat", tool: "send", args: { text: "hi" } }), { reply: "sent" }));
      return task("Send the note");
    };
    const pending = (t: TaskId) => until("a pending owner decision", async () => (await x.q("select * from core.decisions where task_id = $1 and state = 'pending'", [t]))[0]);

    // Sign in through the web's sign-in page.
    const a = await ctx!.newPage();
    await a.goto(`${url}/#/sign-in`);
    await a.getByLabel("Email").fill(alex.email);
    await a.getByLabel("Password").fill(alex.password);
    await a.getByLabel("Authenticator code").fill(await code());
    await a.getByRole("button", { name: "Sign in" }).click();
    // Signed in, the page reloads into the frame: Settings › Agents › Spend through its links.
    await a.getByRole("navigation").getByRole("link", { name: "Settings", exact: true }).click();
    await a.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "Spend" }).click();

    // Settings › Agents › Spend: a day limit of $1 binds the next model step.
    await shows(spendInput(a), "50");
    await spendInput(a).fill("1");
    await a.getByRole("button", { name: "Save" }).click();
    await receipt(a).getByText("Daily spend limit: 50 → 1").waitFor();
    expect(await dayLimit()).toBe(1);
    // Two steps each under the cap, at one frozen instant (one billing day, whatever the wall clock reads): only their sum is over it.
    x.clock.frozenAt = Date.now();
    expect((await modelStep(0.9))?.state).toBe("done");
    expect((await modelStep(0.2))?.why).toContain("spend_limit");
    delete x.clock.frozenAt;

    // Undo on the receipt: the old limit is live again for the next step.
    await receipt(a).getByRole("button", { name: "Undo" }).click();
    await receipt(a).waitFor({ state: "detached" });
    expect(await dayLimit()).toBe(50);
    await shows(spendInput(a), "50");
    expect((await modelStep(0.2))?.state).toBe("done");

    // The same card in a second page, edited before the first saves: its save is on a stale base.
    const b = await ctx!.newPage();
    await b.goto(`${url}/#/settings/spend`);
    await shows(spendInput(b), "50");
    await spendInput(b).fill("4");
    await spendInput(a).fill("3");
    await a.getByRole("button", { name: "Save" }).click();
    await receipt(a).getByText("Daily spend limit: 50 → 3").waitFor();
    await b.getByRole("button", { name: "Save" }).click();
    const bar = b.getByRole("region", { name: "Unsaved changes" });
    await bar.getByText("Changed elsewhere", { exact: true }).waitFor();
    await b.getByText("Changed elsewhere: 3.").waitFor();
    expect(await dayLimit()).toBe(3);
    await bar.getByRole("button", { name: "Use 3" }).click();
    await bar.waitFor({ state: "detached" });
    await b.close();

    // Autonomy off: the next reversible write waits for the owner, after the reviewer, and nothing is sent.
    await a.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "Autonomy" }).click();
    const group = a.getByRole("group", { name: "Autonomy" });
    await pressed(group.getByRole("button", { name: "Full" }));
    await group.getByRole("button", { name: "Off" }).click();
    await a.getByRole("button", { name: "Save" }).click();
    await receipt(a).getByText("Autonomy: Full → Off").waitFor();
    expect(await autonomy()).toBe("off");
    const held = await write();
    const decision = await pending(held);
    expect(delivered).toEqual([]);

    // Undo restores full: the next reversible write runs with no owner decision.
    await receipt(a).getByRole("button", { name: "Undo" }).click();
    await receipt(a).waitFor({ state: "detached" });
    expect(await autonomy()).toBe("full");
    await pressed(group.getByRole("button", { name: "Full" }));
    const free = await write();
    await x.settled(free);
    expect(delivered).toHaveLength(1);
    expect(await x.q("select 1 from core.decisions where task_id = $1", [free])).toEqual([]);

    // The held write was really waiting on the owner: approving it sends it.
    await x.tx((t) => x.core.writes.decide(t.tx, t.ws, decision.id, { digest: decision.digest, decision: "approve", by: { user }, via: "board" }));
    await x.settled(held);
    expect(delivered).toHaveLength(2);
    await a.close();
  },
  120_000,
);
