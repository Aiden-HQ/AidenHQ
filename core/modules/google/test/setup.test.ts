import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { ownerAction } from "../../../src/modhost/index.ts";
import { declsOf } from "../../../src/runtime/board.ts";
import { GOOGLE } from "../src/client.ts";
import { google } from "../src/module.ts";

// Every `op` a setup step names is registered somewhere: a worker handler, or one of the module's own write tools.
test("every Google setup step's op has a handler in the module's worker", () => {
  const parsed = parseManifest(parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const manifest = parsed.manifest;
  const def = google(GOOGLE);
  for (const f of manifest.setup_flows ?? [])
    for (const s of f.steps) {
      if (!s.op) continue;
      const [, flow, step] = /^setup:([a-z0-9_-]+)\.([a-z0-9_]+)$/.exec(s.op) ?? [];
      expect(ownerAction(manifest, f.id, s.id) ?? def.setup?.[flow ?? ""]?.[step ?? ""]).toBeDefined();
    }
});

// Google refuses an IP as the redirect host: on an https IPv4 board the sign-in returns to the 0-signin name Caddy answers (legacy's reconnect accepted it).
test("Google's sign-in returns by the named sign-in host on an https IP board, and by the board's own name elsewhere", () => {
  const parsed = parseManifest(parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const route = (board: string) => declsOf([{ name: "google", manifest: parsed.manifest }], new URL(board)).find((d) => d.signin)?.signin?.route;
  expect(route("https://203.0.113.7")).toMatchObject({ via: "callback", origin: "https://0-signin.203-0-113-7.sslip.io" });
  expect(route("https://aiden.example.com")).toMatchObject({ via: "callback", origin: "https://aiden.example.com" });
});
