import { expect, test } from "bun:test";
import { parse } from "yaml";
import { parseManifest, withLegacyLocalHeader } from "@aidenhq/core-sdk";
import { currentManifest, migrate, setCore } from "../../src/modhost/api3/index.ts";

const OLD = `# A module written for module API 2.
protocol: 2
version: 1.2.0
core: ^2.4.0
name: demo
title: Demo
description: A demo.
connections:
  demo:
    transport: { kind: worker }
    tools:
      read:
        - list
        # Only by name.
        - secret_list
      named: [secret_list]
settings:
  mode:
    title: Mode
    editable: true # nothing read it
routines:
  daily:
    title: Daily
    agent: demo-bot
    description: Runs daily.
    wake: live
    webhook: true
`;

test("a module API 2 manifest is rewritten to module API 3, keeping its comments, and a second run changes nothing", () => {
  const once = migrate(OLD, "^3.0.0");
  expect(once.applied).toEqual(["named-implies-read", "dead-keys"]);
  expect(once.src).toBe(`# A module written for module API 2.
protocol: 2
version: 1.2.0
core: ^3.0.0
name: demo
title: Demo
description: A demo.
connections:
  demo:
    transport: { kind: worker }
    tools:
      read:
        - list
      named: [secret_list]
settings:
  mode:
    title: Mode
routines:
  daily:
    title: Daily
    agent: demo-bot
    description: Runs daily.
`);
  expect(migrate(once.src, "^3.0.0")).toEqual({ src: once.src, applied: [] });
});

test("a manifest that names no version or core range gets both, after protocol", () => {
  expect(setCore("protocol: 2\nname: demo\n", "^2.0.0 || ^3.0.0")).toBe("protocol: 2\nversion: 1.0.0\ncore: ^2.0.0 || ^3.0.0\nname: demo\n");
  expect(setCore("protocol: 2\nversion: 2.0.0\nname: demo\n", "^3.0.0")).toBe("protocol: 2\nversion: 2.0.0\ncore: ^3.0.0\nname: demo\n");
  expect(setCore("protocol: 2\nname: demo\nversion: 2.0.0", "^3.0.0")).toBe("protocol: 2\nname: demo\nversion: 2.0.0\ncore: ^3.0.0\n");
});

test("a read list whose every entry is named becomes an empty list, never a bare key", () => {
  const src = "protocol: 2\nconnections:\n  c:\n    transport: { kind: worker }\n    tools:\n      read:\n        - a\n      named: [a]\n";
  expect(migrate(src, "^3.0.0").src).toContain("      read: []\n      named: [a]\n");
});

test("build_kit's download of a module made for module API 2 comes down migrated; a current one comes down as written", () => {
  expect(currentManifest(OLD)).toBe(migrate(OLD, "^3.0.0").src);
  const current = migrate(OLD, "^3.0.0").src.replace("core: ^3.0.0", "core: ^3.0.0 # kept as written");
  expect(currentManifest(current)).toBe(current);
});

// The loader's translation of a module API 2 manifest (`fromApi2`) and the codemod's rewrite of its text are the same move.
test("a module API 2 manifest reads the same through the loader's translation as after the codemod", () => {
  const old = [
    "protocol: 2",
    "version: 1.0.0",
    "core: ^2.6.0",
    "name: legacy",
    "title: Legacy",
    "description: A module API 2 module.",
    "connections:",
    "  web:",
    "    transport: { kind: http, base: https://api.example.com, auth: { header: authorization, secret: web_key } }",
    "    tools: { read: [items], write: [post] }",
    "    sends: { post: { none: a note in the owner's own account } }",
    "  signin:",
    "    transport:",
    "      kind: mcp",
    "      url: https://mcp.example.com/mcp",
    "      auth:",
    "        oauth:",
    "          register: dynamic",
    "          scopes: { always: [read] }",
    "    tools: { read: [search] }",
    "  open:",
    "    transport: { kind: mcp, url: https://open.example.com/mcp, auth: none }",
    "    tools: { read: [look] }",
    "settings:",
    "  legacy_paused: { title: Paused, default: false, editable: false }",
    "calls:",
    "  as: legacy-bot",
    "  paused_by: legacy_paused",
    "  web: [post]",
    "agents:",
    "  legacy-bot: { name: Legacy, internal: true }",
    "routines:",
    "  daily: { title: Daily, agent: legacy-bot, description: d, wake: live }",
    "",
  ].join("\n");
  const recipe = "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: digest\ntitle: D\ndescription: d\nkind: recipe\nneeds: [open?]\nuses: { open: read }\nweb_search: true\nroutines:\n  run: { title: Run, agent: legacy-bot, description: d }\n";
  for (const src of [old, recipe]) {
    const loaded = parseManifest(parse(src), "local");
    const moved = parseManifest(parse(migrate(src, "^3.0.0").src), "local");
    if (!loaded.ok || !moved.ok) throw new Error(JSON.stringify([loaded, moved]));
    expect({ ...loaded.manifest, core: "" }).toEqual({ ...moved.manifest, core: "" });
  }
});

test("a sign-in route's https_only: false is dropped as nothing read it, by the codemod and the loader alike; true stays, refused naming it", () => {
  const signin = (v: boolean) => `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: demo\ntitle: Demo\ndescription: A demo.\nconnections:\n  vendor:\n    transport:\n      kind: http\n      base: https://api.example.com\n      auth: none\nsignins:\n  - id: vendor\n    label: Vendor\n    connection: vendor\n    missing: Sign in to Vendor.\n    stopped: Vendor stopped.\n    route:\n      named_host: true\n      https_only: ${v}\n`;
  const off = migrate(signin(false), "^3.0.0").src;
  expect(off).not.toContain("https_only");
  const loaded = parseManifest(parse(signin(false)), "local");
  const moved = parseManifest(parse(off), "local");
  expect(loaded.ok && moved.ok ? loaded.manifest : loaded).toEqual(moved.ok ? moved.manifest : moved);
  expect(migrate(signin(true), "^3.0.0").src).toContain("https_only: true");
  const held = parseManifest(parse(signin(true)), "local");
  expect(held.ok).toBe(false);
  if (!held.ok) expect(held.errors.join("\n")).toContain("https_only");
});

test("a local manifest that names no core range reads as the previous major's, so its old shapes load through the translation", () => {
  const raw = parse("protocol: 2\nname: demo\ntitle: Demo\ndescription: A demo.\nconnections:\n  vendor:\n    transport:\n      kind: http\n      base: https://api.example.com\n      auth: none\n    tools:\n      read: [list]\n");
  const r = parseManifest(withLegacyLocalHeader(raw), "local");
  expect(r.ok && r.manifest.connections?.vendor?.transport).toMatchObject({ auth: { kind: "none" } });
});
