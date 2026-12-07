import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "bun:test";
import { createPlatform } from "../src/platform.js";
import { buildServer } from "../src/mcp.js";
import { previewApp } from "../src/previews.js";
import type { TlsCheck } from "../src/doors.js";
import { parseApp } from "../src/registry.js";
import { canaryContent, type CanaryResult } from "../src/canary.js";

// The status row carries the running commit, who
// deployed it and the recent deploy history, so a reader can tell the platform's own auto-deploy from a hand deploy.
describe("status row", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "status-"));
    const registryPath = join(dir, "apps.modules.yaml");
    writeFileSync(registryPath, "apps:\n  - { name: notes, repo: example-org/notes, owner: a, description: d }\n");
    const p = createPlatform(
      { registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir } },
      { warn: () => {}, info: () => {} },
    );
    return p;
  };

  it("carries the running commit, who deployed it and the recent deploys", async () => {
    const p = setup();
    expect((await p.status(p.find("notes"))).deploys).toEqual([]);
    p.store.addDeploy({ app: "notes", sha: "a".repeat(40), images_json: "[]", by: "reconcile", at: 1, status: "healthy", detail: "" });
    p.store.addDeploy({ app: "notes", sha: "b".repeat(40), images_json: "[]", by: "auto-deploy", at: 2, status: "healthy", detail: "" });
    const row = await p.status(p.find("notes"));
    expect(row).toMatchObject({ name: "notes", repo: "example-org/notes", owner: "a", sha: "b".repeat(40), deployed_by: "auto-deploy", auto_deploy: true });
    expect(row.deploys?.map((d) => [d.sha.slice(0, 1), d.by, d.status])).toEqual([
      ["b", "auto-deploy", "healthy"],
      ["a", "reconcile", "healthy"],
    ]);
  });
});

// A faulted attempt with nothing running left (the unverified revision was stopped and a previous one could not be
// restored) must not report its commit, time and deployer as the deployed revision: only the fault detail remains, as the
// state reason. A running revision, even behind a fault, is still reported.
describe("status row of a stopped fault", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "status-"));
    const registryPath = join(dir, "apps.modules.yaml");
    writeFileSync(registryPath, "apps:\n  - { name: notes, repo: example-org/notes, owner: a, description: d }\n");
    const p = createPlatform(
      { registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir } },
      { warn: () => {}, info: () => {} },
    );
    return p;
  };

  it("omits the deployed fields when nothing runs, keeping the fault as state_reason", async () => {
    const p = setup();
    p.store.addDeploy({ app: "notes", sha: "a".repeat(40), images_json: "[]", by: "t", at: 5, status: "healthy", detail: "" });
    p.store.addDeploy({ app: "notes", sha: "b".repeat(40), images_json: "[]", by: "auto-deploy", at: 6, status: "unknown", detail: "platform fault: the identity probe couldn't run; stopped" });
    const row = await p.status(p.find("notes"));
    expect(row).toMatchObject({ state: "unknown", state_reason: expect.stringMatching(/^platform fault/) });
    expect(row).not.toHaveProperty("sha");
    expect(row).not.toHaveProperty("deployed_at");
    expect(row).not.toHaveProperty("deployed_by");
    // A revision that is running (a faulted same-commit redeploy, or a fault behind a restore) is still reported.
    p.store.setRunning("notes", "b".repeat(40));
    expect(await p.status(p.find("notes"))).toMatchObject({ state: "unknown", sha: "b".repeat(40), deployed_at: 6, deployed_by: "auto-deploy" });
  });
});

// A panel is an app pinned into the board's nav: the status row carries its label and the app's own URL (the gate's host
// for a shared app), which is all the board needs to link to it. Pinning is sensitive, so an agent proposes it as a card.
describe("panel", () => {
  it("reaches the board through the status row with the shared app's URL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "panel-"));
    const registryPath = join(dir, "apps.modules.yaml");
    writeFileSync(registryPath, "apps:\n  - { name: reading, repo: example-org/reading, owner: a, description: d, port: 4100, panel: Reading list, share: { host: reading.example.com, aud: aud-reading-1 } }\n");
    const p = createPlatform(
      { registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir } },
      { warn: () => {}, info: () => {} },
    );
    expect(await p.status(p.find("reading"))).toMatchObject({ panel: "Reading list", url: "https://reading.example.com" });
    const plain = { name: "notes", repo: "example-org/notes", owner: "a", description: "d" };
    expect(() => parseApp({ ...plain, panel: "<script>" })).toThrow(/panel label/);
    expect(() => parseApp({ ...plain, panel: "approvals" })).toThrow(/board's own tabs/);
  });

  // Without the apps' tailnet node an app requires a signed identity and no browser door mints one, so it gets no URL (a
  // loopback link would only be refused), and previews.ts makes no preview; with the node, both open on it.
  it("gives an app and its previews the apps node's URL only when the node is the instance's door", async () => {
    const dir = mkdtempSync(join(tmpdir(), "status-"));
    const registryPath = join(dir, "apps.modules.yaml");
    writeFileSync(registryPath, "apps:\n  - { name: notes, repo: local/notes, owner: a, description: d, port: 8123 }\n");
    const make = (urlBase: string, node: string) => {
      writeFileSync(join(dir, "apps-node"), node);
      return createPlatform(
        { registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase, appsNodeFile: join(dir, "apps-node"), edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir }, nodeStatus: async () => ({ BackendState: "Running" }) },
        { warn: () => {}, info: () => {} },
      );
    };
    const local = make("", "none\n");
    expect(await local.status(local.find("notes"))).toMatchObject({ url: undefined, unpublished: expect.stringMatching(/No browser door/) });
    expect(local.previewUrl(previewApp(local.find("notes")!, 3, 39100))).toBeUndefined();
    const tailnet = make("https://acme-apps.example.ts.net", "tailnet\n");
    await tailnet.syncEdge().catch(() => {}); // the node's login state is read first (a stub: Running)
    expect(await tailnet.status(tailnet.find("notes"))).toMatchObject({ url: "https://acme-apps.example.ts.net:8123" });
    expect(await tailnet.status(tailnet.find("notes"))).not.toHaveProperty("unpublished");
    expect(tailnet.previewUrl(previewApp(tailnet.find("notes")!, 3, 39100))).toBe("https://acme-apps.example.ts.net:39100");
  });
});

// Doors (src/doors.ts; docs/design/app-doors.md): without the node, the gate serves each exposed app at <app>.<base> to
// admins. The row links it only once the door opens: the app is served (once healthy) and, on a public install, its
// certificate verifies; otherwise it says why. The doors file the gate reads holds exactly the served apps.
describe("doors", () => {
  const make = (gate: object | undefined, tls: TlsCheck = async () => false) => {
    const dir = mkdtempSync(join(tmpdir(), "doors-"));
    const registryPath = join(dir, "apps.modules.yaml");
    writeFileSync(registryPath, "apps:\n  - { name: notes, repo: local/notes, owner: a, description: d, port: 8123 }\n  - { name: quiet, repo: local/quiet, owner: a, description: d, port: 8124, expose: false }\n");
    writeFileSync(join(dir, "apps-node"), "none\n");
    if (gate) writeFileSync(join(dir, "gate.json"), JSON.stringify(gate));
    const p = createPlatform(
      { registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", appsNodeFile: join(dir, "apps-node"), gateFile: join(dir, "gate.json"), doorsFile: join(dir, "doors.json"), edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir }, tlsCheck: tls },
      { warn: () => {}, info: () => {} },
    );
    return { p, dir };
  };
  const healthy = (p: ReturnType<typeof createPlatform>, app: string) => {
    p.store.addDeploy({ app, sha: "a".repeat(40), images_json: "[]", by: "auto-deploy", at: 1, status: "healthy", detail: "" });
    p.store.setRunning(app, "a".repeat(40)); // every healthy path (apply, rollback) sets it; a confirmed stop clears it
  };

  // A target found answering without sign-in stays a `healthy` row (its `down` failed), but it must not be published or
  // offered as a URL: nothing that failed the identity gate keeps a route.
  it("withdraws the route of an app whose only healthy deploy is disqualified", async () => {
    const { p, dir } = make({ doors: { base: "localhost", file: "/previews/doors.json", signin: "http://127.0.0.1:3120" }, origin: { scheme: "http", port: 3130 } });
    healthy(p, "notes");
    await p.syncEdge().catch(() => {});
    expect(JSON.parse(readFileSync(join(dir, "doors.json"), "utf8"))).toEqual({ notes: 8123 });
    p.store.disqualify(p.store.goodDeploys("notes")[0]!.id, "stopped: answers without the platform's sign-in; teardown failed");
    expect(await p.status(p.find("notes"))).toMatchObject({ url: undefined, unpublished: expect.stringMatching(/deployed healthy/) });
    await p.syncEdge().catch(() => {});
    expect(JSON.parse(readFileSync(join(dir, "doors.json"), "utf8"))).toEqual({});
  });

  // A `down` that failed may leave an unverified revision serving, and another healthy row in the history proves nothing
  // about what is up now: the route stays withdrawn until a deploy is recorded healthy.
  it("withholds the route after a failed teardown, whatever else is in the healthy history", async () => {
    const { p, dir } = make({ doors: { base: "localhost", file: "/previews/doors.json", signin: "http://127.0.0.1:3120" }, origin: { scheme: "http", port: 3130 } });
    healthy(p, "notes");
    p.store.addDeploy({ app: "notes", sha: "b".repeat(40), images_json: "[]", by: "auto-deploy", at: 2, status: "healthy", detail: "" });
    expect(p.store.goodDeploys("notes")).toHaveLength(2);
    p.store.withhold("notes", "teardown failed: it may still be serving");
    expect(await p.status(p.find("notes"))).toMatchObject({ url: undefined, unpublished: expect.stringMatching(/deployed healthy/) });
    await p.syncEdge().catch(() => {});
    expect(JSON.parse(readFileSync(join(dir, "doors.json"), "utf8"))).toEqual({});
    p.store.unwithhold("notes"); // a deploy recorded healthy
    expect(await p.status(p.find("notes"))).toMatchObject({ url: "http://notes.localhost:3130" });
  });

  // The doors file is how the gate decides what the app serves: a withheld app must lose its door even when another
  // app's generated Compose file cannot be read while syncEdge builds the targets.
  it("closes a withheld app's door even when another app's Compose file cannot be read", async () => {
    const { p, dir } = make({ doors: { base: "localhost", file: "/previews/doors.json", signin: "http://127.0.0.1:3120" }, origin: { scheme: "http", port: 3130 } });
    healthy(p, "notes");
    await p.syncEdge().catch(() => {});
    expect(JSON.parse(readFileSync(join(dir, "doors.json"), "utf8"))).toEqual({ notes: 8123 });
    p.store.withhold("notes", "teardown failed: it may still be serving");
    // A second publishable app makes syncEdge read Compose files for its target list, where a read can throw; the doors
    // file is written first, so the withheld app's door closes regardless.
    p.store.addDeploy({ app: "quiet", sha: "a".repeat(40), images_json: "[]", by: "auto-deploy", at: 1, status: "healthy", detail: "" });
    await p.syncEdge().catch(() => {});
    expect(JSON.parse(readFileSync(join(dir, "doors.json"), "utf8"))).not.toHaveProperty("notes");
  });

  it("public: the sslip.io URL only after a verified handshake for that name; until then, why", async () => {
    const asked: string[][] = [];
    let ok = false;
    const { p } = make({ doors: { base: "203-0-113-7.sslip.io", file: "/previews/doors.json", signin: "https://203.0.113.7:8446" } }, async (host: string, ip?: string) => (asked.push([host, ip!]), ok));
    healthy(p, "notes");
    expect(await p.status(p.find("notes"))).toMatchObject({ url: undefined, unpublished: expect.stringMatching(/certificate.*Ask Aiden/) });
    await new Promise((r) => setTimeout(r, 0));
    expect(asked[0]).toEqual(["notes.203-0-113-7.sslip.io", "203.0.113.7"]);
    ok = true; // a failed check is retried only after a while: a fresh platform stands in for the wait
    const later = make({ doors: { base: "203-0-113-7.sslip.io", file: "/previews/doors.json", signin: "https://203.0.113.7:8446" } }, async () => true).p;
    healthy(later, "notes");
    await later.status(later.find("notes"));
    await new Promise((r) => setTimeout(r, 0));
    expect(await later.status(later.find("notes"))).toMatchObject({ url: "https://notes.203-0-113-7.sslip.io" });
  });

  it("a Cloudflare domain: the URL once the gate answers there; the instance's own names never get a door", async () => {
    const asked: (string | undefined)[][] = [];
    const gate = { doors: { base: "acme.com", file: "/previews/doors.json", reserved: ["notes"] }, signin: "https://signin.acme.com" };
    const { p, dir } = make(gate, async (host, ip) => (asked.push([host, ip]), true));
    healthy(p, "notes");
    expect(await p.status(p.find("notes"))).toMatchObject({ url: undefined, unpublished: expect.stringMatching(/own addresses/) });
    await p.syncEdge().catch(() => {});
    expect(JSON.parse(readFileSync(join(dir, "doors.json"), "utf8"))).toEqual({});
    const open = make({ doors: { ...gate.doors, reserved: [] }, signin: gate.signin }, async (host, ip) => (asked.push([host, ip]), true)).p;
    healthy(open, "notes");
    await open.status(open.find("notes"));
    await new Promise((r) => setTimeout(r, 0));
    expect(asked).toEqual([["notes.acme.com", undefined]]); // the gate's answer through the tunnel, not a handshake with an IP
    expect(await open.status(open.find("notes"))).toMatchObject({ url: "https://notes.acme.com" });
  });
});

// A preview that can't stay up says why: app_status carries the reason a failed preview recorded, and a healthy one
// carries no reason key at all.
describe("app_status previews", () => {
  const make = () => {
    const dir = mkdtempSync(join(tmpdir(), "previews-status-"));
    const registryPath = join(dir, "apps.modules.yaml");
    writeFileSync(registryPath, "apps:\n  - { name: notes, repo: local/notes, owner: a, description: d, port: 8123 }\n");
    const p = createPlatform(
      { registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir } },
      { warn: () => {}, info: () => {} },
    );
    return p;
  };
  const callStatus = async (p: ReturnType<typeof createPlatform>) => {
    const server = buildServer(p, { id: "id", key: "reader", name: "reader", roles: [] });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const r = (await client.callTool({ name: "app_status", arguments: { name: "notes" } })) as { content: { text: string }[] };
    await client.close();
    return JSON.parse(r.content[0]!.text) as { previews: Record<string, unknown>[] };
  };

  it("a failed preview's reason reaches the payload; a healthy one carries no reason key", async () => {
    const p = make();
    p.store.putPreview({ name: "notes-pr-4", app: "notes", pr: 4, port: 39100, sha: "a".repeat(40), status: "failed", at: 1, comment_id: 104, reason: "its build failed: exit 1" });
    p.store.putPreview({ name: "notes-pr-5", app: "notes", pr: 5, port: 39101, sha: "b".repeat(40), status: "healthy", at: 2, comment_id: 105, reason: null });
    const { previews } = await callStatus(p);
    expect(previews).toEqual([
      { pr: 4, sha: "a".repeat(40), state: "failed", url: undefined, reason: "its build failed: exit 1" },
      { pr: 5, sha: "b".repeat(40), state: "healthy", url: undefined },
    ]);
    expect(previews[1]).not.toHaveProperty("reason");
  });

  it("the cached row /internal/status serves carries no preview reason", async () => {
    const p = make();
    p.store.putPreview({ name: "notes-pr-4", app: "notes", pr: 4, port: 39100, sha: "a".repeat(40), status: "failed", at: 1, comment_id: 104, reason: "its build failed: exit 1" });
    await p.refresh(p.find("notes"));
    const cached = p.cached(p.find("notes")) as { previews: Record<string, unknown>[] };
    expect(cached.previews).toEqual([{ pr: 4, sha: "a".repeat(40), state: "failed", url: undefined }]);
    expect(cached.previews[0]).not.toHaveProperty("reason");
    // The authorized app_status call still carries it.
    expect((await callStatus(p)).previews[0]).toMatchObject({ reason: "its build failed: exit 1" });
  });
});

describe("app_page_canary registration", () => {
  // docs/design/access.md §Test-user sign-in: the tool exists only on an instance that names a test user. A default install
  // lists no tool it can never run (no listener binds, no session mints).
  const tools = async (gateFile?: string) => {
    const dir = mkdtempSync(join(tmpdir(), "canary-tool-"));
    const registryPath = join(dir, "apps.modules.yaml");
    writeFileSync(registryPath, "apps:\n  - { name: notes, repo: local/notes, owner: a, description: d }\n");
    const p = createPlatform(
      { registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir }, ...(gateFile ? { gateFile } : {}) },
      { warn: () => {}, info: () => {} },
    );
    const server = buildServer(p, { id: "id", key: "reader", name: "reader", roles: [] });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const r = await client.listTools();
    await client.close();
    return r.tools;
  };
  const names = async (gateFile?: string) => (await tools(gateFile)).map((t) => t.name);

  it("is absent with no test user, and present once the setting is compiled in", async () => {
    expect(await names()).not.toContain("app_page_canary");
    const dir = mkdtempSync(join(tmpdir(), "canary-gate-"));
    const gateFile = join(dir, "gate.json");
    writeFileSync(gateFile, JSON.stringify({ test_user: { email: "canary@aidenhq.test", apps: ["notes"] } }));
    expect(await names(gateFile)).toContain("app_page_canary");
    // Previews alone are not a test user.
    const other = join(dir, "gate2.json");
    writeFileSync(other, JSON.stringify({ previews: { file: "x", ports: [39000, 39100] } }));
    expect(await names(other)).not.toContain("app_page_canary");
  });
});

describe("app_run plan", () => {
  it("refuses the running revision a failed watch left disqualified, whatever older rows say", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-"));
    const registryPath = join(dir, "apps.modules.yaml");
    writeFileSync(registryPath, "apps:\n  - { name: notes, repo: example-org/notes, owner: a, description: d }\n");
    const p = createPlatform(
      { registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir } },
      { warn: () => {}, info: () => {} },
    );
    const row = (sha: string, status: string, by = "auto-deploy", detail = "") => p.store.addDeploy({ app: "notes", sha, images_json: "[]", by, at: 1, status, detail });
    row("a".repeat(40), "healthy");
    const bad = row("b".repeat(40), "healthy");
    p.store.setRunning("notes", "b".repeat(40));
    // The watch's rollback could not be built: its record names the old commit, the failed revision still runs and is disqualified.
    row("a".repeat(40), "build_failed", "watch-rollback");
    p.store.disqualify(bad, "unhealthy on 4 probes");
    await expect(p.runPlan(p.find("notes")!, "migrate")).rejects.toThrow(/failed its post-deploy checks/);
    // A later attempt at the same commit that built nothing doesn't speak for what runs: the disqualified record still does.
    row("b".repeat(40), "build_failed", "auto-deploy", "nothing was started, the running revision is unchanged");
    await expect(p.runPlan(p.find("notes")!, "migrate")).rejects.toThrow(/failed its post-deploy checks/);
    // One whose `up` failed part-way may have replaced containers: it speaks for what runs.
    row("b".repeat(40), "build_failed", "auto-deploy", "up failed; containers: web exited");
    await expect(p.runPlan(p.find("notes")!, "migrate")).rejects.toThrow(/build_failed/);
  });
});
