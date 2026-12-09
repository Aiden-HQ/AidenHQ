// Aria on the real module host and Postgres: her settings tools through the kernel's settings service, her proposal on
// mod_aria, her page, and a booking and its reply through the kernel's reviewed, signed writes.
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { AgentId } from "../../../src/kinds/index.ts";
import type { ToolResult } from "../../../src/writes/index.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { client, signIn } from "../../../test/board-signin.ts";
import { until } from "../../../test/until.ts";
import { suggest, teamDomainOf } from "../src/prefill.ts";
import { DEFAULTS, KEYS, problem, problems } from "../src/settings.ts";
import { resetSettings, sharedWorld, truncateModules } from "../../../test/shared-world.ts";
import { ariaWorld } from "./world.ts";

// One world for the file, emptied before each journey; journeys use their own ids and read only theirs.
const fresh = sharedWorld(() => ariaWorld(), async (w) => (await truncateModules(w, "aria"), await resetSettings(w)));
let h: HostWorld;
// The Board journey needs its own world (a listener); it is closed after the file.
let boardWorld: HostWorld | undefined;
afterAll(async () => {
  await boardWorld?.close();
});

const manifest = parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8"));

const ariaId = async (x: HostWorld) => AgentId.parse((await x.q("select id from core.agents where workspace_id = $1 and key = 'aria'", [x.ws]))[0]?.id);
// One task of Aria's whose attempt makes the given tool calls in order; resolves with their results.
async function run(x: HostWorld, calls: { connection: string; tool: string; args: unknown }[], o: { authority?: "owner" | "external" } = {}): Promise<ToolResult[]> {
  const agent = await ariaId(x);
  let out: ToolResult[] | undefined;
  x.bodies.set(agent, async (a) => {
    const got: ToolResult[] = [];
    for (const [i, c] of calls.entries()) got.push(await a.tool(`${c.tool}#${i}`, c));
    out = got;
    return {};
  });
  await x.task(agent, o.authority ? { authority: o.authority } : {});
  return until("Aria's calls to answer", async () => out, 20_000);
}
const page = async (x: HostWorld, tool: string, args: unknown) => {
  const r = await x.host.workers.invoke("aria", `tool:aria.${tool}`, args, 20_000, { bound: { connection: "aria", account: "default" } });
  if (!("ok" in r)) throw new Error(r.why);
  return r.value as Record<string, unknown>;
};
const setting = async (x: HostWorld, key: string) => (await x.core.settings.read(x.ws, [{ kind: "setting", key }]))[0];

test("the manifest's defaults, the tools' defaults and every setting the page edits agree", () => {
  for (const k of KEYS) expect(manifest.settings[k].default).toEqual(DEFAULTS[k]);
  expect(Object.keys(manifest.settings).sort()).toEqual([...KEYS].sort());
  expect([...manifest.pages.aria.settings].sort()).toEqual([...KEYS].sort());
  for (const k of KEYS) expect(manifest.settings[k].writers).toEqual(["owner", "aria.aria_configure"]);
  expect(problems(DEFAULTS)).toEqual({});
  expect(problem("aria_working_hours", { ...(DEFAULTS.aria_working_hours as object), mon: "18:00-09:00" })).toMatch(/ends before/);
  expect(problem("aria_optimizer_prompt", "a\nb")).toBe(problem("aria_optimizer_prompt", "x".repeat(501)));
  // The nightly tidy-up is declared paused; its brief is the owner's saved prompt, read live.
  expect(manifest.routines["optimize-calendar"]).toMatchObject({ status: "paused", schedules: [{ schedule: "0 2 * * *" }] });
  expect(manifest.routines["optimize-calendar"].description).toContain("aria_optimizer_prompt");
});

test("prefill: four weeks of meetings give hours covering at least 90% of them", () => {
  const meetings: { start: string; end: string; all_day?: boolean }[] = [];
  const at = (day: number, hm: string, min: number) => {
    const s = new Date(`2026-11-${String(day).padStart(2, "0")}T${hm}:00Z`);
    meetings.push({ start: s.toISOString(), end: new Date(s.getTime() + min * 60000).toISOString() });
  };
  for (const wk of [2, 9, 16, 23]) for (let d = 0; d < 5; d++) for (const [hm, min] of [["09:00", 30], ["11:00", 30], ["14:00", 45], ["16:00", 30]] as const) at(wk + d, hm, min);
  at(2, "07:00", 30);
  at(23, "20:00", 60);
  meetings.push({ start: "2026-11-04T00:00:00Z", end: "2026-11-05T00:00:00Z", all_day: true });
  const s = suggest(meetings, { timeZone: "Europe/London", calendars: ["primary", "primary"] });
  expect(s.based_on.coverage).toBeGreaterThanOrEqual(0.9);
  expect([s.working_hours.sat, s.working_hours.sun, s.working_hours.wed]).toEqual(["off", "off", "09:00-16:30"]);
  expect(s.blocking_calendars).toEqual(["primary"]);
  expect([teamDomainOf("me@gmail.com"), teamDomainOf("me@acme.com")]).toEqual([undefined, "acme.com"]);
});

test("aria settings are written only through her tools: the page proposes, her call saves, and every save is checked", async () => {
  h = await fresh();
  const x = h;
  // The owner's page only proposes: nothing is saved until the owner's Save.
  const proposed = await page(x, "aria_configure", { changes: { aria_working_hours: { sat: "10:00-14:00" } } });
  expect(proposed._aidenhq).toEqual({ settings_change: [{ kind: "setting", key: "aria_working_hours", value: { ...(DEFAULTS.aria_working_hours as object), sat: "10:00-14:00" } }] });
  expect((await setting(x, "aria_working_hours"))?.value).toEqual(DEFAULTS.aria_working_hours);
  // An altered field Aria can't hold refuses the draft whole; a reset stays a reset, so the default applies again.
  expect((await page(x, "aria_configure", { changes: { aria_stretch_hours: 9 } }))._aidenhq).toEqual({ settings_change: [] });
  expect((await page(x, "aria_configure", { changes: { aria_stretch_hours: null } }))._aidenhq).toEqual({ settings_change: [{ kind: "setting", key: "aria_stretch_hours", value: null }] });
  // Her own call saves, held to the settings that name aria_configure as their writer.
  const [saved, bad] = await run(x, [
    { connection: "aria", tool: "aria_configure", args: { changes: { aria_stretch_hours: 1, aria_working_hours: { sat: "10:00-12:00" } } } },
    { connection: "aria", tool: "aria_configure", args: { changes: { aria_working_hours: { mon: "9am" } } } },
  ]);
  expect(saved).toMatchObject({ kind: "ok", result: { changes: ["aria_working_hours changed", "aria_stretch_hours changed"] } });
  expect(bad).toMatchObject({ kind: "refused", code: "hook_refused", why: expect.stringContaining("mon:") });
  expect((await setting(x, "aria_stretch_hours"))?.value).toBe(1);
  expect((await setting(x, "aria_working_hours"))?.value).toMatchObject({ mon: "09:00-18:00", sat: "10:00-12:00" });
  const [rev] = await x.q("select by from core.revisions where workspace_id = $1 order by seq desc limit 1", [x.ws]);
  expect(rev?.by).toMatchObject({ kind: "agent", agent: await ariaId(x) });
  // Her reset goes back to following the declared default, not to a saved copy of it.
  expect(await run(x, [{ connection: "aria", tool: "aria_configure", args: { changes: { aria_stretch_hours: null } } }])).toMatchObject([{ kind: "ok" }]);
  expect(await setting(x, "aria_stretch_hours")).toMatchObject({ value: 2, overridden: false });
  expect(await run(x, [{ connection: "aria", tool: "aria_configure", args: { changes: { aria_stretch_hours: 1 } } }])).toMatchObject([{ kind: "ok" }]);
  // A save from any other path goes through her hook:validate.
  const stretch = await setting(x, "aria_stretch_hours");
  const refused = await x.core.settings.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "setting", key: "aria_stretch_hours" }, value: 9, base: stretch?.rev ?? 0 }], "board");
  expect(refused).toMatchObject({ code: "invalid", errors: [{ field: "aria_stretch_hours", message: "stretch hours is 0 to 6" }] });
  expect((await page(x, "aria_config", {})).settings).toMatchObject({ aria_stretch_hours: 1 });
}, 90_000);

test("aria's settings change only for the owner, only with values the kernel holds, each pinned to its revision", async () => {
  h = await fresh();
  const x = h;
  // Work someone else asked for never changes the owner's settings.
  const [external] = await run(x, [{ connection: "aria", tool: "aria_configure", args: { changes: { aria_stretch_hours: 1 } } }], { authority: "external" });
  expect(external).toMatchObject({ kind: "refused", code: "hook_refused", why: expect.stringContaining("only the owner") });
  // A line the kernel would refuse (a dollar sign) is refused before it is proposed or recorded.
  expect(problem("aria_preferences", { lines: ["Prioritize deals over $10,000"] })).toMatch(/dollar/);
  const [dollar] = await run(x, [{ connection: "aria", tool: "aria_configure", args: { changes: { aria_preferences: { lines: ["Prioritize deals over $10,000"] } } } }]);
  expect(dollar).toMatchObject({ kind: "refused", code: "hook_refused", why: expect.stringContaining("dollar") });
  // The write saves exactly what was pinned: every value whole with its revision, so the kernel's atomic save refuses the
  // whole change if any one of them moved since (an owner edit to the same value included).
  const [ok] = await run(x, [{ connection: "aria", tool: "aria_configure", args: { changes: { aria_stretch_hours: 1, aria_working_hours: { sat: "10:00-12:00" } } } }]);
  expect(ok).toMatchObject({ kind: "ok", result: { saved: { rev: { "setting:aria_stretch_hours": 1, "setting:aria_working_hours": 1 } } } });
  const [w] = await x.q("select args from core.writes where tool = 'aria_configure' order by created_at desc limit 1");
  expect(w?.args).toEqual({ changes: { aria_stretch_hours: 1, aria_working_hours: { ...(DEFAULTS.aria_working_hours as object), sat: "10:00-12:00" } }, base: { aria_stretch_hours: 0, aria_working_hours: 0 } });
}, 90_000);

test("aria_suggest keeps her proposal for the page, and aria_config shows it with the owner's team", async () => {
  h = await fresh();
  const x = h;
  await x.core.settings.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "setting", key: "owner_email" }, value: "sam@acme.example", base: (await setting(x, "owner_email"))?.rev ?? 0 }], "board");
  const meetings = [8, 9, 10, 15, 16, 17].map((d) => ({ start: `2026-12-${String(d).padStart(2, "0")}T09:00:00Z`, end: `2026-12-${String(d).padStart(2, "0")}T10:00:00Z` }));
  const [r] = await run(x, [{ connection: "aria", tool: "aria_suggest", args: { meetings } }]);
  expect(r).toMatchObject({ kind: "ok", result: { saved: true, based_on: { meetings: 6 } } });
  const cfg = await page(x, "aria_config", {});
  expect(cfg).toMatchObject({ owner_team_domain: "acme.example", timezone: expect.any(String), suggestion: { based_on: { meetings: 6 }, at: expect.any(String) } });
  // The page is served as its MCP Apps resource.
  const p = await x.host.workers.invoke("aria", "page:aria", {}, 10_000);
  expect(p).toMatchObject({ ok: true, value: { contents: [{ uri: "ui://aria/page", mimeType: "text/html;profile=mcp-app" }] } });
  const html = "ok" in p ? String((p.value as { contents: { text: string }[] }).contents[0]?.text) : "";
  for (const s of ["Status", "Your week", "Calendars", "In your words", "Nightly tidy-up"]) expect(html).toContain(`"${s}"`);
}, 90_000);

test("aria books a free slot and replies signed", async () => {
  h = await fresh();
  const x = h;
  const [slots, booked, replied] = await run(x, [
    { connection: "google_workspace", tool: "calendar_find_times", args: { window_start: "2026-12-08T09:00:00+04:00", window_end: "2026-12-08T18:00:00+04:00", duration_min: 30 } },
    { connection: "google_workspace", tool: "calendar_create_event", args: { summary: "Dana / owner", start: "2026-12-08T15:00:00+04:00", end: "2026-12-08T15:30:00+04:00", description: "Catch up on the launch.", request_key: "t1:dana:2026-12-08" } },
    { connection: "google_workspace", tool: "gmail_send", args: { thread_id: "thread-1", to: ["dana@example.com"], body: "You're on Tuesday 3:00 PM." } },
  ]);
  expect(slots).toMatchObject({ kind: "ok", result: { slots: [{ start: "2026-12-08T15:00:00+04:00" }] } });
  expect(booked).toMatchObject({ kind: "ok", result: { id: "evt-1", description: expect.stringMatching(/^Catch up on the launch\.\n\n.*Aria/s) } });
  expect(replied).toMatchObject({ kind: "ok", result: { sent: { body: expect.stringMatching(/^You're on Tuesday 3:00 PM\.\n\n.*Aria/s) } } });
  const writes = await x.q("select tool, state, signed from core.writes where workspace_id = $1 and tool in ('calendar_create_event', 'gmail_send') order by created_at", [x.ws]);
  expect(writes).toMatchObject([
    { tool: "calendar_create_event", state: "delivered", signed: { field: "description" } },
    { tool: "gmail_send", state: "delivered", signed: { field: "body" } },
  ]);
}, 90_000);

test("the Board frames Aria's page and her proposal reaches the Save bar", async () => {
  h = await ariaWorld({ board: true });
  boardWorld = h;
  const http = h.core.http;
  if (!http) throw new Error("the board option starts the listener");
  const c = client(http.url, await signIn(h, http.url));
  const frame = await c.get("/api/pages/aria/frame");
  expect(frame.status).toBe(200);
  expect(frame.headers.get("content-type")).toStartWith("text/html;profile=mcp-app");
  expect(await frame.text()).toContain("<");
  const out = await c.post("/api/pages/aria/tools/aria_configure", { arguments: { changes: { aria_working_hours: { sat: "10:00-14:00" } } }, request: "press-0001" });
  expect(out.status).toBe(200);
  expect(await out.json()).toMatchObject({ proposal: [{ kind: "setting", key: "aria_working_hours" }] });
  // The page only proposes: nothing is saved until the owner's Save.
  expect((await setting(h, "aria_working_hours"))?.value).toEqual(DEFAULTS.aria_working_hours);
}, 60_000);
