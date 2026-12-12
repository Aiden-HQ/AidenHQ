import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { ownerAction } from "../../../src/modhost/index.ts";
import { declsOf } from "../../../src/board/index.ts";
import { GOOGLE } from "../src/client.ts";
import { google } from "../src/module.ts";

// Every `op` a setup step names is registered somewhere: a worker handler, or one of the module's own write tools.
test("every Google setup step's op has a handler in the module's worker", () => {
  const parsed = parseManifest(Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const manifest = parsed.manifest;
  const def = google(GOOGLE);
  for (const f of manifest.setup_flows ?? [])
    for (const s of f.steps) {
      if (s.kind === "paste" || s.kind === "wait" || !s.op) continue;
      const [, flow, step] = /^setup:([a-z0-9_-]+)\.([a-z0-9_]+)$/.exec(s.op) ?? [];
      expect(ownerAction(manifest, f.id, s.id) ?? def.setup?.[flow ?? ""]?.[step ?? ""]).toBeDefined();
    }
});

// Google refuses an IP as the redirect host: on an https IPv4 board the sign-in returns to the 0-signin name Caddy answers (legacy's reconnect accepted it).
test("Google's sign-in returns by the named sign-in host on an https IP board, and by the board's own name elsewhere", () => {
  const parsed = parseManifest(Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const route = (board: string) => declsOf([{ name: "google", manifest: parsed.manifest }], new URL(board)).find((d) => d.signin)?.signin?.route;
  expect(route("https://203.0.113.7")).toMatchObject({ via: "callback", origin: "https://0-signin.203-0-113-7.sslip.io" });
  expect(route("https://aiden.example.com")).toMatchObject({ via: "callback", origin: "https://aiden.example.com" });
});

// Full Drive access is only for comments on arbitrary shared Docs: it is offered at Connect, never asked by default.
test("Connect offers the optional full-Drive group unticked, and the default grant never asks it", () => {
  const parsed = parseManifest(Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const manifest = parsed.manifest;
  const transport = manifest.connections?.google_workspace?.transport;
  const scopes = transport?.kind === "http" && typeof transport.auth === "object" && "oauth" in transport.auth ? transport.auth.oauth.scopes : undefined;
  const broad = "https://www.googleapis.com/auth/drive";
  expect(scopes?.always).not.toContain(broad);
  const signin = declsOf([{ name: "google", manifest }], new URL("https://aiden.example.com")).find((d) => d.name === "google_workspace")?.signin;
  const group = signin?.groups?.find((g) => g.id === "drive");
  expect(group).toMatchObject({ scopes: [broad], on: false });
  expect(group?.label).toBeTruthy();
  expect(group?.label).not.toBe("drive");
});
