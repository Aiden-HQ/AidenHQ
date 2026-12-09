import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PORT_TODO, parseManifest } from "@aidenhq/core-sdk";
import YAML from "yaml";
import { KEY_TABLE } from "../src/cutover/port-map.ts";
import { exitCode, portModule, render } from "../src/cutover/port-module.ts";

const product = join(import.meta.dir, "../..");
const tmp = mkdtempSync(join(tmpdir(), "port-module-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** A throwaway checkout: its modules/ holds the given legacy module.yaml texts (and any extra files). */
let n = 0;
function checkout(modules: Record<string, string>, files: Record<string, string> = {}): string {
  const root = join(tmp, `root${n++}`);
  for (const [m, yaml] of Object.entries(modules)) {
    mkdirSync(join(root, "modules", m), { recursive: true });
    writeFileSync(join(root, "modules", m, "module.yaml"), yaml);
  }
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, "modules", rel, ".."), { recursive: true });
    writeFileSync(join(root, "modules", rel), text);
  }
  return root;
}
const manifestOf = (root: string, m: string): unknown => Bun.YAML.parse(readFileSync(join(root, "core/modules", m, "manifest.yaml"), "utf8"));
const tree = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) out[join(e.parentPath, e.name)] = createHash("sha256").update(readFileSync(join(e.parentPath, e.name))).digest("hex");
  }
  return out;
};
const get = (o: unknown, ...path: (string | number)[]): unknown => path.reduce<unknown>((v, k) => (typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined), o);

const legacyModules = (): string[] =>
  readdirSync(join(product, "modules"), { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(product, "modules", e.name, "module.yaml"))).map((e) => e.name).sort();

describe("port-module", () => {
  test("porting chief-of-staff twice is a no-op", () => {
    const root = join(tmp, "cos");
    mkdirSync(join(root, "modules"), { recursive: true });
    cpSync(join(product, "modules/chief-of-staff"), join(root, "modules/chief-of-staff"), { recursive: true });
    const first = portModule({ root, module: "chief-of-staff" });
    expect(first.status).toBe("written");
    const before = tree(join(root, "core"));
    expect(Object.keys(before).some((f) => f.endsWith("prompts/how-we-work.md"))).toBe(true);
    expect(Object.keys(before).some((f) => f.endsWith("agents/chief-of-staff/AGENTS.md"))).toBe(true);
    const second = portModule({ root, module: "chief-of-staff" });
    expect(second.status).toBe("unchanged");
    expect(tree(join(root, "core"))).toEqual(before);
    expect(portModule({ root, module: "chief-of-staff", check: true }).status).toBe("unchanged");
  });

  test("every agent-module key has a home", () => {
    const found = new Set<string>();
    for (const m of legacyModules()) for (const k of Object.keys(YAML.parse(readFileSync(join(product, "modules", m, "module.yaml"), "utf8")) ?? {})) found.add(k);
    expect([...found].filter((k) => !(k in KEY_TABLE))).toEqual([]);
    // Nested keys are held by the same walk: every module ports with no unmapped key and a manifest the schema accepts apart from steps left for a person.
    const root = join(tmp, "all");
    mkdirSync(root, { recursive: true });
    cpSync(join(product, "modules"), join(root, "modules"), { recursive: true });
    for (const m of legacyModules()) {
      const r = portModule({ root, module: m });
      expect(r.status).toBe("written");
      expect(r.findings.filter((f) => f.level === "unmapped" || f.level === "invalid").map((f) => `${m} ${f.path}: ${f.message}`)).toEqual([]);
    }
  });

  test("an unknown key stops the port, writes nothing and names the fix", () => {
    const root = checkout({ odd: "name: odd\ndescription: x\nmystery: 1\nagents:\n  a:\n    name: A\n    nonsense: true\n" });
    const r = portModule({ root, module: "odd" });
    expect(r.status).toBe("refused");
    expect(existsSync(join(root, "core"))).toBe(false);
    const found = r.findings.filter((f) => f.level === "unmapped");
    expect(found.map((f) => f.path).sort()).toEqual(["agents.a.nonsense", "mystery"]);
    expect(found.map((f) => f.line).sort()).toEqual([3, 7]);
    for (const f of found) expect(f.fix).toContain("core/src/cutover/port-map.ts");
    expect(exitCode([r])).toBe(1);
    expect(render(r)).toContain("modules/odd/module.yaml:3: unmapped mystery");
  });

  test("a hand-edited manifest is kept until --force", () => {
    const root = checkout({ edit: "name: edit\ndescription: Edit me.\n" });
    expect(portModule({ root, module: "edit" }).status).toBe("written");
    const file = join(root, "core/modules/edit/manifest.yaml");
    writeFileSync(file, `${readFileSync(file, "utf8")}license: MIT\n`);
    const kept = portModule({ root, module: "edit" });
    expect(kept.status).toBe("kept");
    expect(kept.message).toContain("--force");
    expect(readFileSync(file, "utf8")).toContain("license: MIT");
    expect(portModule({ root, module: "edit", check: true }).status).toBe("kept");
    expect(portModule({ root, module: "edit", force: true }).status).toBe("written");
    expect(readFileSync(file, "utf8")).not.toContain("license: MIT");
    writeFileSync(join(root, "modules/edit/module.yaml"), "name: edit\ndescription: Edit me again.\n");
    expect(portModule({ root, module: "edit", check: true }).status).toBe("stale");
    expect(portModule({ root, module: "edit" }).status).toBe("written");
  });

  test("every legacy mapping lands where the table says", () => {
    const root = checkout(
      {
        demo: `
name: demo
description: A demo.
roles:
  declares: [ { id: demo-admin, description: x } ]
  requests: [ kernel.events ]
settings:
  demo_setting: { title: S, type: string, writers: [ demo-admin, owner ] }
connections:
  vendor:
    upstream:
      url: https://mcp.vendor.test/mcp
      auth: { header: x-api-key, secret: vendor_key }
      deny: [ admin, a.b ]
      timeout_s: 90
    guide: Use it.
    tools:
      read: [ list ]
      write: [ post, quiet ]
      destructive: [ drop ]
      unreviewed: [ drop ]
      signed: { post: text }
    tool_timeout_sec: 600
    events: { kinds: [ vendor.event ], filter: [ kind ] }
  own:
    url: http://demo-svc:8100/mcp
    auth: demo_key
    tools: { read: [ look ] }
secrets:
  provided:
    - name: vendor_key
      setup: { label: Key, pattern: '^k-[a-z]+$' }
services:
  data: true
  run:
    demo-svc: { build: ./service, port: 8100, env: { A: b, S: "\${secrets.demo_key}" } }
    engine:
      build: ./engine
      join: [ other ]
      memory: 1g
data_version: 0
agents:
  bot:
    name: Bot
    reasoning_effort: high
    timeout_sec: 60
    heartbeat: true
    roles: [ demo-admin ]
    connections: { vendor: read }
routines:
  daily:
    title: Daily
    agent: bot
    description: Do it.
    concurrency: skip_if_active
    schedules: [ { schedule: "every weekday at 8:00" } ]
  hook:
    title: Hook
    agent: bot
    description: Hook.
    webhook: true
prompts:
  - { id: p1, file: prompts/p1.md, lane: true, when: { roles: [ demo-admin ] } }
subscribes:
  vendor?:
    kind: [ vendor.event ]
    resource: { setting: repos, path: "repos[].repo" }
  feed:
    kind: feed.event
    resource: acme/api
    history: true
check_jobs:
  gate:
    dir: checks
    argv: [ bash, /aidenhq-out/recipe/gate.sh ]
    timeout_min: 10
    title: the gate
writes:
  post: { args: schemas/post.json, floor: 1, tools: [ post ], signs: text }
  quiet: { args: schemas/quiet.json, floor: 1, tools: [ quiet ] }
facts: { a.b: { subject: pr } }
stages: [ { name: a, from: a.b, to: a.c } ]
journeys: [ { name: pr, label: PR, subject: pr, phases: [], end: [ pr.closed ] } ]
generated_secrets: [ demo_key ]
optional_secrets: [ vendor_key ]
checks: [ { id: gate, at: write.filed, kinds: [ vendor.x ] } ]
contributes:
  board.signins:
    - { id: vendor, label: Vendor, connection: vendor, callback: /vendor/callback, redirect: https, missing: m, stopped: s, secrets: [ { secret: vendor_key, when: { a: b } } ] }
  board.pages:
    - { id: demo, title: Demo, icon: rocket, connection: own, view: "ui://demo/page", tools: [ look ] }
  "intake.sources?":
    - { connection: vendor, prefix: vendor, label: Vendor }
  warehouse.sources:
    - { schema: src_vendor, writer: demo-svc }
`,
      },
      {
        "demo/service/Dockerfile": "FROM node:24-alpine\n",
        "demo/engine/Dockerfile": "FROM python:3.12-slim\n",
        "demo/prompts/p1.md": "p1\n",
        "demo/agents/bot/AGENTS.md": "bot\n",
        "demo/checks/gate.sh": "echo\n",
      },
    );
    const r = portModule({ root, module: "demo" });
    expect(r.status).toBe("written");
    const m = manifestOf(root, "demo");
    expect(get(m, "connections", "vendor", "transport")).toEqual({ kind: "mcp", url: "https://mcp.vendor.test/mcp", auth: { header: "x-api-key", secret: "vendor_key" } });
    expect(get(m, "connections", "vendor", "deny")).toBe("admin|a\\.b");
    expect(get(m, "connections", "vendor", "timeout_s")).toBe(300);
    expect(get(m, "connections", "vendor", "sends")).toEqual({ post: { signs: "text" }, quiet: { none: expect.stringContaining(PORT_TODO) }, drop: { none: expect.stringContaining(PORT_TODO) } });
    expect(get(m, "connections", "vendor", "tools", "review")).toEqual({ drop: "none" });
    expect(get(m, "connections", "own", "transport")).toEqual({ kind: "worker" });
    expect(get(m, "events")).toEqual({ kinds: ["vendor.event"] });
    expect(get(m, "secrets", "vendor_key")).toEqual({ header: "x-api-key", hosts: ["mcp.vendor.test"], shape: { pattern: "^k-[a-z]+$" } });
    expect(get(m, "settings", "demo_setting", "writers", 0)).toContain(PORT_TODO);
    expect(get(m, "settings", "demo_setting", "writers", 1)).toBe("owner");
    expect(get(m, "worker", "entry")).toContain(PORT_TODO);
    // The strict services shape: an image to publish, the port and the limits (memory without cpus is half of them) are a person's.
    expect(get(m, "services", "engine")).toEqual({ image: expect.stringContaining(PORT_TODO), port: expect.stringContaining(PORT_TODO), limits: expect.stringContaining(PORT_TODO) });
    expect(get(m, "services", "demo-svc")).toBeUndefined();
    expect(get(m, "migrations")).toBe(true);
    expect(get(m, "agents", "bot")).toEqual({ name: "Bot", effort: "high", connections: { vendor: "read" } });
    expect(get(m, "routines", "daily", "concurrency")).toBe("skip_if_active");
    // Legacy's words become the cron line legacy ran (port-schedule.ts).
    expect(get(m, "routines", "daily", "schedules", 0, "schedule")).toBe("0 8 * * 1-5");
    expect(get(m, "routines", "hook", "webhook")).toContain(PORT_TODO);
    expect(get(m, "prompts", 0)).toEqual({ id: "p1", file: "prompts/p1.md", when: { tools: [expect.stringContaining(PORT_TODO)] } });
    // A bare legacy value becomes a one-item list, and `history` sits beside the filter.
    expect(get(m, "subscribes", "feed")).toEqual({ handler: "on_feed", filter: { kind: ["feed.event"], resource: ["acme/api"] }, history: true });
    expect(get(m, "subscribes", "vendor?")).toEqual({ handler: "on_vendor", filter: { kind: ["vendor.event"], resource: expect.stringContaining(PORT_TODO) } });
    expect(get(m, "checks", "gate")).toEqual({ recipe: "checks", argv: ["bash", "/aidenhq-judge/gate.sh"], timeout_min: 10, title: "the gate" });
    // Legacy journeys are a person's to rewrite in the manifest's shape.
    expect(get(m, "journeys")).toContain(PORT_TODO);
    expect(get(m, "signins", 0)).toEqual({ id: "vendor", label: "Vendor", connection: "vendor", route: { https_only: true }, secrets: ["vendor_key"], missing: "m", stopped: "s" });
    expect(get(m, "pages", "demo")).toEqual({ title: "Demo", icon: "rocket", connection: "own", view: "ui://demo/page", tools: ["look"], order: 10 });
    expect(get(m, "contributes", "intake.sources?", 0, "id")).toBe("vendor");
    expect(get(m, "contributes", "warehouse.sources")).toBeUndefined();
    for (const gone of ["facts", "stages", "writes", "roles", "generated_secrets", "optional_secrets"]) expect(get(m, gone)).toBeUndefined();
    const files = Object.keys(tree(join(root, "core/modules/demo"))).map((f) => f.slice(join(root, "core/modules/demo/").length));
    expect(files.sort()).toEqual(["agents/bot/AGENTS.md", "checks/gate.sh", "manifest.yaml", "prompts/p1.md"]);
    const notes = r.findings.filter((f) => f.level === "note").map((f) => f.path);
    for (const p of ["roles.requests", "facts", "stages", "writes", "agents.bot.timeout_sec", "agents.bot.heartbeat", "agents.bot.roles", "prompts[0].lane", "checks[0]", "contributes.warehouse.sources"]) expect(notes).toContain(p);
    expect(exitCode([r])).toBe(2);
  });

  test("built-in connections become core tools, and retired names drop with a note", () => {
    const root = checkout({
      helper: `
name: helper
description: A helper agent.
requires: [ owner-channel, engine, other ]
agents:
  helper:
    name: Helper
    connections:
      paperclip_tasks: [ task_create, task_update, change_settings ]
      owner_channel: [ notify ]
      fleet_steward?: [ fleet_status ]
      glean?: read
prompts:
  - { id: p, text: hello, when: { tools: [ paperclip_tasks.task_create, owner_channel.notify, glean.search ] } }
  - { id: q, text: hello, when: { tools: [ paperclip_tasks.task_update ] } }
`,
      digest: `
name: digest
description: A recipe.
kind: recipe
requires: [ helper ]
uses:
  paperclip_tasks: [ task_list, task_finish, task_files ]
  owner_channel: [ notify ]
  glean: [ search ]
routines:
  digest: { title: Digest, agent: helper, description: Digest. }
`,
    });
    const helper = portModule({ root, module: "helper" });
    const m = manifestOf(root, "helper");
    expect(get(m, "requires")).toEqual(["other"]);
    expect(get(m, "agents", "helper", "connections")).toEqual({ "core?": ["change_settings"], "glean?": "read" });
    expect(get(m, "prompts", 0, "when", "tools")).toEqual(["core.task_create", "core.notify", "glean.search"]);
    // A built-in tool with no core counterpart is left for a person.
    expect(String(get(m, "prompts", 1, "when", "tools", 0))).toStartWith(PORT_TODO);
    expect(helper.findings.filter((f) => f.level === "note").map((f) => f.message)).toEqual(
      expect.arrayContaining([expect.stringContaining("owner-channel is dropped"), expect.stringContaining("paperclip_tasks is the core tools now"), expect.stringContaining("fleet_steward is dropped")]),
    );
    const digest = portModule({ root, module: "digest" });
    expect(get(manifestOf(root, "digest"), "uses")).toEqual({ glean: ["search"], core: ["notify", "task_list"] });
    expect(digest.findings.map((f) => f.message)).toContainEqual(expect.stringContaining("paperclip_tasks.task_files has no core tool"));
  });

  test("an agent's web_search: disabled is its opt-out of the web, and cached or live is the default", () => {
    const root = checkout({
      web: `
name: web
description: Agents with and without the web.
agents:
  closed: { name: Closed, web_search: disabled }
  cached: { name: Cached, web_search: cached }
  live: { name: Live, web_search: live }
`,
    });
    expect(portModule({ root, module: "web" }).status).toBe("written");
    const m = manifestOf(root, "web");
    expect(get(m, "agents", "closed", "web_search")).toBe("disabled");
    expect(get(m, "agents", "cached", "web_search")).toBeUndefined();
    expect(get(m, "agents", "live", "web_search")).toBeUndefined();
  });

  test("owner review keeps a setting-switched send and a plain owner list", () => {
    const root = checkout({
      mailer: `name: mailer
title: Mailer
description: Sends mail.
connections:
  mail:
    upstream: { url: https://mcp.mailer.test/mcp, auth: oauth }
    tools:
      read: [ look ]
      destructive: [ send, wipe, tidy ]
      owner: { send: "\${settings.send_needs_owner}", wipe: owner }
      unreviewed: [ tidy ]
      signed: { send: body }
`,
    });
    const r = portModule({ root, module: "mailer" });
    expect(r.findings.filter((f) => f.level === "unmapped" || f.level === "invalid")).toEqual([]);
    expect(get(manifestOf(root, "mailer"), "connections", "mail", "tools", "review")).toEqual({ tidy: "none", send: "\${settings.send_needs_owner}", wipe: "owner" });
  });

  test("a bad mapping the schema refuses is reported with its manifest line", () => {
    const root = checkout({ bad: "name: bad\ndescription: Bad.\nconnections:\n  svc:\n    upstream: { url: https://x.test/mcp, auth: oauth }\n    tools: { read: [ delete_all ] }\n" });
    const r = portModule({ root, module: "bad" });
    const invalid = r.findings.filter((f) => f.level === "invalid");
    expect(invalid).toHaveLength(1);
    expect(invalid[0]?.message).toContain("tag it under tools.destructive");
    expect(invalid[0]?.line).toBeGreaterThan(1);
    expect(exitCode([r])).toBe(2);
  });

  test("a service runs on its last Dockerfile stage, and an unresolvable one is left for a person", () => {
    const yaml = (svc: string) => `name: svc\ndescription: S.\nservices:\n  run:\n    ${svc}: { build: ./${svc} }\n`;
    const root = checkout(
      { svc: `${yaml("runner")}    helper: { build: ./helper }\n    weird: { build: ./weird }\n    node: { build: ./node }\n` },
      {
        "svc/runner/Dockerfile": "FROM node:24 AS build\nRUN x\nFROM ghcr.io/actions/actions-runner:2.1\nCOPY --from=build /a /a\n",
        "svc/helper/Dockerfile": "FROM python:3 AS base\nFROM base\n",
        "svc/weird/Dockerfile": "ARG BASE\nFROM ${BASE}\n",
        "svc/node/Dockerfile": "ARG BASE=aidenhq/service-base\nFROM node:24 AS build\nFROM ${BASE}\n",
      },
    );
    const r = portModule({ root, module: "svc" });
    const m = manifestOf(root, "svc");
    expect(Object.keys(get(m, "services") as object).sort()).toEqual(["helper", "runner", "weird"]);
    expect(get(m, "worker", "entry")).toContain("write the worker");
    expect(get(m, "services", "weird", "image")).toContain("does not name its runtime image");
    expect(exitCode([r])).toBe(2);
  });

  test("a linked destination is refused and nothing is written through it", () => {
    const root = checkout({ link: "name: link\ndescription: L.\n" });
    const outside = join(tmp, "outside");
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(root, "core/modules"), { recursive: true });
    symlinkSync(outside, join(root, "core/modules/link"));
    const r = portModule({ root, module: "link" });
    expect(r.status).toBe("refused");
    expect(r.message).toContain("is a link");
    expect(readdirSync(outside)).toEqual([]);
  });

  test("a setup choice and its connect step are left for a person", () => {
    const root = checkout({ pick: "name: pick\ndescription: P.\ncontributes:\n  board.setup_flows:\n    - { title: Pick, signin: pick, choose: { setting: pick_mode, options: [ { value: a }, { value: b } ] } }\n" });
    portModule({ root, module: "pick" });
    const steps = get(manifestOf(root, "pick"), "setup_flows", 0, "steps");
    expect(steps).toEqual([
      { id: "choose", kind: "choose", values: ["a", "b"], op: expect.stringContaining("saves the choice into pick_mode") },
      { id: "connect", kind: "action", op: expect.stringContaining("starts sign-in pick") },
    ]);
  });

  test("a setup way's setting condition is kept, so the Board picks the way for the active mode", () => {
    const root = checkout({ pick: "name: pick\ndescription: P.\nsettings:\n  pick_mode: { title: Pick mode, default: a, values: [ a, b ] }\ncontributes:\n  board.setup_flows:\n    - { title: Pick, choose: { setting: pick_mode, options: [ { value: a }, { value: b } ] }, when: { pick_mode: b } }\n" });
    portModule({ root, module: "pick" });
    expect(get(manifestOf(root, "pick"), "setup_flows", 0, "when")).toEqual({ pick_mode: "b" });
  });

  test("an asset path that climbs out and back in lands inside the port", () => {
    const root = checkout({ climb: "name: climb\ndescription: C.\nprompts:\n  - { id: p, file: prompts/../../climb/x.md }\n" }, { "climb/x.md": "x\n" });
    portModule({ root, module: "climb" });
    expect(existsSync(join(root, "core/modules/climb/x.md"))).toBe(true);
    expect(existsSync(join(root, "core/modules/climb/prompts"))).toBe(false);
  });

});
