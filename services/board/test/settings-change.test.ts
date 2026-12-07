// A settings change from the board: refused unless it checks out, otherwise filed as the owner's own task with no assignee,
// the typed change handed to the kernel, which writes it (docs/design/settings-changes.md).
import { mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { stringify } from "yaml";
import { createApp } from "../src/app.js";
import type { Paperclip } from "../src/paperclip.js";
import { changesOf, stageOf } from "../src/settings-change.js";
import { Store } from "../src/store.js";
import { fakeRecords } from "./fake-records.js";

const dir = mkdtempSync(join(tmpdir(), "settings-change-"));
writeFileSync(
  join(dir, "paperclip.yaml"),
  stringify({
    settings: { glean_mcp_url: { value: "", set: false }, grading: { value: "on", set: false }, maintainer_repos: { value: [{ repo: "acme/product" }], set: true } },
    agents: { "chief-of-staff": { name: "Aiden", module: "chief-of-staff", engine: "codex-openrouter", model: "openrouter/a" }, "fleet-engineer": { name: "Platform Engineer", engine: "codex-openrouter", profile: "engineer" }, helper: { name: "Helper", module: "helper", tier: "local" }, "team-eng": { name: "Engineer", profile: "engineer", team: { name: "engineering", members: ["kai"] } }, kai: { name: "Kai", profile: "engineer", member_of: "team-eng" }, "open-loops": { name: "Tess", module: "open-loops", teammate: { job: "Follow-up chaser" } }, "reviewer-manager": { name: "Max", module: "code-review", teammate: { job: "PR reviewer" } } },
    mcp_servers: { crm: { tools: { read: ["crm_find"], write: ["crm_update"] } } },
    routines: { digest: { title: "Digest" } },
  }),
);
writeFileSync(join(dir, "modules.json"), JSON.stringify([{ name: "github", enabled: true, settings: { maintainer_repos: { default: [], entry: "repo", pattern: "^[\\w.-]+/[\\w.-]+$" } } }, { name: "glean", enabled: true, settings: { glean_mcp_url: { default: "", type: "url", host: "*.glean.com" } } }, { name: "core", enabled: true, settings: { grading: { default: "on", values: ["on", "off"] }, ignore_repos: { default: [], pattern: "^[\\w.-]+/[\\w.-]+$" }, http_port: { min: 1, max: 65_535, whole: true } } }, { name: "pr-digest", kind: "recipe", needs: ["jira", "slack?"], enabled: false, browse: true, marketplace: "library", tier: "community" }, { name: "triage", kind: "recipe", needs: ["jira"], enabled: false }, { name: "kernel", enabled: true, settings: { spend_day_usd: { default: 50, min: 0, max: 100_000, exclusiveMin: true }, computers_max: { default: 8, min: 1, max: 64, whole: true } } }]));
process.env.BOARD_PAPERCLIP_CONFIG = join(dir, "paperclip.yaml");
process.env.BOARD_MODULES_FILE = join(dir, "modules.json");
writeFileSync(join(dir, "grants.json"), JSON.stringify({ agents: { pe: { key: "fleet-engineer", roles: ["kernel.platform-engineer"], tools: {} } } }));
process.env.AIDENHQ_GRANTS_FILE = join(dir, "grants.json");

const created: Record<string, any>[] = [];
const comments: { id: string; body: string }[] = [];
const patchStatus: { id: string; patch: Record<string, unknown> }[] = [];
const pc = {
  me: async () => "owner-user",
  agents: async () => [{ id: "pe", name: "Platform Engineer", status: "idle", metadata: { engine: "openrouter", setupKey: "aidenhq:fleet-engineer" } }],
  labels: async () => [{ id: "l1", name: "settings-change", color: "#000" }],
  company: async () => ({ issuePrefix: "WOR" }),
  // Each filing its own task, as the board's does (a cancelled change is not the next change's task).
  createIssue: async (b: Record<string, any>) => (created.push(b), { id: `i${created.length}`, identifier: `WOR-${8 + created.length}`, ...b }),
  // The list cuts descriptions short; the task itself has the whole one.
  labelled: async () => created.map((b, i) => ({ id: `i${i + 1}`, identifier: `WOR-${9 + i}`, title: b.title, status: "in_progress", createdAt: new Date().toISOString(), description: b.description.slice(0, 40), descriptionTruncated: true })),
  issue: async (id: string) => ({ id, identifier: `WOR-${8 + Number(String(id).slice(1))}`, title: created.at(-1)!.title, status: "in_progress", createdAt: new Date().toISOString(), description: created.at(-1)!.description }),
  addComment: async (id: string, body: string) => (comments.push({ id, body }), { id: "c1" }),
  updateIssue: async (id: string, patch: Record<string, unknown>) => (patchStatus.push({ id, patch }), { id }),
} as unknown as Paperclip;

describe("POST /api/settings/change", () => {
  let session: { accountId: string; role: "admin" | "user" } | null = { accountId: "owner", role: "admin" };
  const store = new Store(":memory:");
  const records = fakeRecords();
  const app = createApp({ paperclip: pc, store, records, log: pino({ level: "silent" }), allowedHosts: ["localhost:3120"], staticDir: "/nonexistent", timezone: "UTC", session: () => session });
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(() => app.close());
  const post = (body: unknown) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const text = JSON.stringify(body);
      const req = request({ host: "127.0.0.1", port, method: "POST", path: "/api/settings/change", headers: { host: "localhost:3120", "content-type": "application/json", "x-aidenhq-board": "1" } }, (res) => {
        let out = "";
        res.on("data", (c) => (out += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: out ? JSON.parse(out) : null }));
      });
      req.on("error", reject);
      req.end(text);
    });

  it("refuses a URL that fails the check, an unknown setting and a heartbeat on a runner agent", async () => {
    expect(await post({ changes: [{ kind: "setting", key: "glean_mcp_url", value: "https://evil.example.com/mcp" }] })).toMatchObject({ status: 400, body: { error: expect.stringContaining("glean.com") } });
    expect(await post({ changes: [{ kind: "setting", key: "glean_mcp_url", value: "https://acme.glean.com/mcp?token=x" }] })).toMatchObject({ status: 400, body: { error: expect.stringContaining("credentials") } });
    expect((await post({ changes: [{ kind: "setting", key: "nope", value: "x" }] })).status).toBe(400);
    expect((await post({ changes: [{ kind: "setting", key: "grading", value: "maybe" }] })).status).toBe(400);
    // A number is checked against its declared range before filing: 0 above a strict min, a fraction of a whole count, over the max.
    expect(await post({ changes: [{ kind: "setting", key: "spend_day_usd", value: 0 }] })).toMatchObject({ status: 400, body: { error: expect.stringContaining("above 0") } });
    expect(await post({ changes: [{ kind: "setting", key: "computers_max", value: 1.5 }] })).toMatchObject({ status: 400, body: { error: expect.stringContaining("whole number") } });
    expect(await post({ changes: [{ kind: "setting", key: "computers_max", value: 65 }] })).toMatchObject({ status: 400, body: { error: expect.stringContaining("1 to 64") } });
    expect((await post({ changes: [{ kind: "agent", agent: "fleet-engineer", field: "heartbeat", value: 4 }] })).status).toBe(400);
    // A number a module declares bounds for but gives no default (a marketplace module): its value is a number, not text, so a
    // card or an agent sending "5" is refused here rather than filed and failed by compile after the owner's Save.
    expect(await post({ changes: [{ kind: "setting", key: "http_port", value: "5" }] })).toMatchObject({ status: 400, body: { error: expect.stringContaining("must be a number") } });
    expect((await post({ changes: [{ kind: "setting", key: "http_port", value: 70_000 }] })).status).toBe(400);
    // An empty entry in a list fails the setting's pattern the same way compile checks it (`[]` empties the list).
    expect(await post({ changes: [{ kind: "setting", key: "ignore_repos", value: ["acme/probe", ""] }] })).toMatchObject({ status: 400, body: { error: expect.stringContaining("must match") } });
    // A list of entries keeps its maps: a bare name over one would drop its fields, and an entry must be a repo.
    expect(await post({ changes: [{ kind: "setting", key: "maintainer_repos", value: ["acme/product"] }] })).toMatchObject({ status: 400, body: { error: expect.stringContaining("keep them") } });
    expect((await post({ changes: [{ kind: "setting", key: "maintainer_repos", value: [{ repo: "acme/product" }, { repo: "not a repo" }] }] })).status).toBe(400);
    expect(created).toHaveLength(0);
  });

  it("refuses new kinds that name nothing real, or the wrong kind of agent", async () => {
    for (const ch of [
      { kind: "grants", agent: "chief-of-staff", connection: "crm", tools: ["crm_drop"] },
      { kind: "grants", agent: "helper", connection: "crm", tools: ["crm_find"] },
      { kind: "handbook", agent: "helper", text: "x" },
      { kind: "unfork", agent: "chief-of-staff" },
      { kind: "routine", routine: "nope", field: "model", value: "x/y" },
      { kind: "pin", name: "glean", sha: "main" },
      { kind: "marketplace", op: "add", name: "acme", sha: "a".repeat(40) },
      // A team member has no heartbeat of its own.
      { kind: "agent", agent: "kai", field: "heartbeat", value: 4 },
    ]) expect((await post({ changes: [ch] })).status, JSON.stringify(ch)).toBe(400);
    expect(created).toHaveLength(0);
  });

  it("files the owner's own task with no assignee, and hands the typed change to the kernel", async () => {
    const url = "https://acme-be.glean.com/mcp/default";
    const changes = [{ kind: "setting", key: "glean_mcp_url", value: url }, { kind: "agent", agent: "chief-of-staff", field: "reasoning_effort", value: "high" }, { kind: "grants", agent: "chief-of-staff", connection: "crm", tools: ["crm_find"] }];
    const r = await post({ changes });
    expect(r).toMatchObject({ status: 200, body: { identifier: "WOR-9" } });
    const t = created.at(-1)!;
    expect(t).toMatchObject({ labelIds: ["l1"], status: "todo" });
    expect(t.assigneeAgentId).toBeUndefined();
    expect(changesOf(t.description)?.map((c) => c.kind)).toEqual(["setting", "agent", "grants"]);
    expect(store.meta(`settings-change:i${created.length}`)).toBe(JSON.stringify(changes));
    expect(records.settings.at(-1)).toEqual({ task: `i${created.length}`, changes });
  });

  it("asks the module's validate hook first: its refusal is the field's error and nothing is filed", async () => {
    const asked: unknown[] = [];
    const was = records.validate;
    records.validate = async (module, settings) => (asked.push([module, settings]), { ok: false, errors: [{ field: "glean_mcp_url", message: "that workspace isn't reachable" }] });
    const before = created.length;
    const r = await post({ changes: [{ kind: "setting", key: "glean_mcp_url", value: "https://acme-be.glean.com/mcp/default" }] });
    records.validate = was;
    expect(r).toMatchObject({ status: 422, body: { error: "glean_mcp_url: that workspace isn't reachable", errors: [{ field: "glean_mcp_url", message: "that workspace isn't reachable" }] } });
    expect(asked).toEqual([["glean", { glean_mcp_url: "https://acme-be.glean.com/mcp/default" }]]);
    expect(created).toHaveLength(before);
  });

  it("refuses a Library install whose required needs aren't connected, whatever the dialog showed", async () => {
    const before = created.length;
    const install = (entry: string) => new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "POST", path: "/api/library/install", headers: { host: "localhost:3120", "content-type": "application/json", "x-aidenhq-board": "1" } }, (res) => {
        let out = "";
        res.on("data", (c) => (out += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: out ? JSON.parse(out) : null }));
      });
      req.on("error", reject);
      req.end(JSON.stringify({ entry, digest: "0".repeat(64) }));
    });
    expect(await install("pr-digest@library")).toMatchObject({ status: 422, body: { error: "Connect jira first: pr-digest@library reads from it." } });
    // An official recipe named with its marketplace is the same entry; one the Library doesn't list is refused, not waved through.
    expect(await install("triage@aidenhq")).toMatchObject({ status: 422, body: { error: "Connect jira first: triage@aidenhq reads from it." } });
    expect(await install("nope@library")).toMatchObject({ status: 422, body: { error: "there is no nope@library in the Library" } });
    expect(created).toHaveLength(before);
  });

  it("an apply mid-flight is a retryable 503: nothing was written, and the answer says when to save again", async () => {
    const was = records.settingsChange;
    records.settingsChange = async () => { throw Object.assign(new Error("an apply is running, retry shortly"), { refused: false, status: 503, retry_after_s: 30 }); };
    const before = created.length;
    const r = await new Promise<{ status: number; retry: string | undefined; body: any }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "POST", path: "/api/settings/change", headers: { host: "localhost:3120", "content-type": "application/json", "x-aidenhq-board": "1" } }, (res) => {
        let out = "";
        res.on("data", (c) => (out += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, retry: res.headers["retry-after"] as string | undefined, body: JSON.parse(out) }));
      });
      req.on("error", reject);
      req.end(JSON.stringify({ changes: [{ kind: "setting", key: "glean_mcp_url", value: "https://acme.glean.com/mcp/default" }] }));
    });
    records.settingsChange = was;
    // The task is closed with the reason: a retry reuses it, so the owner's page shows one attempt, and the 503 keeps its hint.
    expect(r).toMatchObject({ status: 503, retry: "30", body: { error: "not written: an apply is running, retry shortly", retry_after_s: 30 } });
    expect(comments.at(-1)!.body).toBe("**Not written:** an apply is running, retry shortly");
    expect(patchStatus.at(-1)!.patch).toEqual({ status: "cancelled" });
    expect(created.length).toBeGreaterThan(before);
    // The failed attempt's row is cancelled, so the later "where it stands" read is still the first filed change's.
    created.length = before;
  });

  it("lists a filed change with where it stands", async () => {
    const r = await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "GET", path: "/api/settings/changes", headers: { host: "localhost:3120" } }, (res) => {
        let out = "";
        res.on("data", (c) => (out += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(out) }));
      });
      req.on("error", reject);
      req.end();
    });
    expect(r.status).toBe(200);
    expect(r.body.changes[0]).toMatchObject({ identifier: "WOR-9", stage: "working", items: [{ kind: "setting", key: "glean_mcp_url" }, { kind: "agent", field: "reasoning_effort" }, { kind: "grants", connection: "crm" }] });
  });

  it("renames a teammate by the one name rule: unique against every agent's name and key, hidden ones included", async () => {
    const rename = (agent: string, value: string) => post({ changes: [{ kind: "agent", agent, field: "name", value }] });
    const before = created.length;
    for (const [agent, value, why] of [
      ["open-loops", "aiden", "already an agent's name"],
      ["open-loops", "Engineer", "already an agent's name"],
      ["open-loops", "reviewer manager", "an agent's key"],
      ["fleet-engineer", "Nova", "only a teammate is renamed"],
      ["open-loops", "N".repeat(25), "1 to 24"],
    ]) expect(await rename(agent!, value!), `${agent} → ${value}`).toMatchObject({ status: 400, body: { error: expect.stringContaining(why!) } });
    expect(created).toHaveLength(before);
    expect((await rename("open-loops", "Nova")).status).toBe(200);
    expect(created.at(-1)!.title).toBe("Settings: rename Tess to Nova");
  });

  it("accepts an agent's routing title and description, and refuses a blank, multiline or over-long one", async () => {
    const before = created.length;
    const text = (field: string, value: string) => post({ changes: [{ kind: "agent", agent: "chief-of-staff", field, value }] });
    const r = await text("title", "  Runs the fleet.  ");
    expect(r.status).toBe(200);
    expect(created).toHaveLength(before + 1);
    expect(created.at(-1)!.title).toBe("Settings: Aiden's title → Runs the fleet.");
    for (const [field, value, why] of [
      ["description", "", "non-empty text"],
      ["title", "one\ntwo", "one line"],
      ["title", "x".repeat(121), "at most 120 characters"],
      ["description", "x".repeat(1001), "at most 1,000 characters"],
    ] as const) expect(await text(field, value), `${field} ${value.length}`).toMatchObject({ status: 400, body: { error: expect.stringContaining(why) } });
    expect((await text("description", "Runs the fleet and answers for it.")).status).toBe(200);
    expect(created.at(-1)!.title).toBe("Settings: Aiden's description updated");
  });

  it("needs a signed-in admin", async () => {
    session = { accountId: "u", role: "user" };
    expect((await post({ changes: [{ kind: "setting", key: "autonomy", value: "tier0" }] })).status).toBe(403);
    session = { accountId: "owner", role: "admin" };
  });
  it("a local agent's rules are its whole handbook: accepted; its grants are its module.yaml's: refused; a routine's status is the live controls'", async () => {
    expect(await post({ changes: [{ kind: "grants", agent: "helper", connection: "crm", tools: ["crm_find"] }] })).toMatchObject({ status: 400, body: { error: expect.stringContaining("module.yaml") } });
    expect((await post({ changes: [{ kind: "routine", routine: "digest", field: "status", value: "paused" }] })).status).toBe(400);
    const before = created.length;
    expect((await post({ changes: [{ kind: "rules", agent: "helper", text: "# Helper\n\nYou help." }] })).status).toBe(200);
    expect(created).toHaveLength(before + 1);
  });
});

describe("where a settings change stands", () => {
  const card = (over: Record<string, unknown>) => ({ id: "A-1", action: "apply" as const, state: "pending" as const, outcome: null, tier: 2 as const, outcomeText: null, ...over });
  it("follows the task, then its apply card", () => {
    expect(stageOf("in_progress", [], new Date().toISOString()).stage).toBe("working");
    expect(stageOf("in_progress", [], new Date(Date.now() - 3_600_000).toISOString()).stage).toBe("failed");
    expect(stageOf("in_progress", undefined, new Date(Date.now() - 3_600_000).toISOString()).stage).toBe("working");
    expect(stageOf("in_progress", [card({})], new Date().toISOString())).toMatchObject({ stage: "waiting", tier: 2 });
    expect(stageOf("done", [card({ state: "running" })], new Date().toISOString()).stage).toBe("applying");
    expect(stageOf("done", [card({ state: "approved" })], new Date().toISOString()).stage).toBe("applying");
    expect(stageOf("done", [card({ state: "used", outcome: "applied" })], new Date().toISOString()).stage).toBe("applied");
    // A `used` record with no outcome is an end, not a live edit: only a claimed (`running`) record is in flight.
    expect(stageOf("done", [card({ state: "used" })], new Date().toISOString()).stage).toBe("closed");
    expect(stageOf("done", [card({ state: "rejected" })], new Date().toISOString()).stage).toBe("rejected");
  });
});
