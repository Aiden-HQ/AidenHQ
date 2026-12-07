import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// The product's real core/modules on a fresh database. A module's optional grant on a connection another module
// provides must not depend on which of them publishes first, so chief-of-staff loads on the very first start.

const real = new URL("../../modules/", import.meta.url).pathname;

// `apps` is served by apps-platform, which has no protocol 2 port yet: a stand-in declares just the tools the agents grant.
const APPS = `protocol: 2
name: apps-stand-in
title: Apps stand-in
description: Test stand-in for the apps connection until apps-platform is ported.
connections:
  apps:
    transport:
      kind: mcp
      url: http://127.0.0.1:9/mcp
      auth: none
    tools:
      read: [app_list, app_status, app_view, web_view, warehouse_query, source_new, source_ack]
`;

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

test("chief-of-staff loads on the first start, after google's tools are published", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-real-modules-"));
  cpSync(real, dir, { recursive: true, filter: (p) => !p.includes("node_modules") });
  mkdirSync(join(dir, "apps-stand-in"));
  writeFileSync(join(dir, "apps-stand-in", "manifest.yaml"), APPS);
  h = await hostWorld({ dirs: { official: dir } });
  const rows = await h.q("select name, state, why from core.modules where name = any($1) order by name", [["apps-stand-in", "aria", "chief-of-staff", "google", "meetings", "tasks"]]);
  expect(rows.map((r) => `${String(r.name)} ${String(r.state)} ${String(r.why ?? "")}`.trim())).toEqual(["apps-stand-in loaded", "aria loaded", "chief-of-staff loaded", "google loaded", "meetings loaded", "tasks loaded"]);
  const nora = await h.q("select skills from core.agents where key = 'meetings'");
  expect(nora[0]?.skills).toContain("tasks.owner-triage");
});
