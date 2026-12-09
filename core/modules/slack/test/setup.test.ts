import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { setupArgs, setupFlows } from "../../../src/board/index.ts";
import { ownerAction, type ModuleHost } from "../../../src/modhost/index.ts";

// An action step's op must name one of the module's own write tools, or the Board's press has nothing to run.
test("every Slack setup action presses one of the module's own write tools", () => {
  const parsed = parseManifest(parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const manifest = parsed.manifest;
  const actions = (manifest.setup_flows ?? []).flatMap((f) => f.steps.filter((s) => s.kind === "action").map((s) => ownerAction(manifest, f.id, s.id)));
  expect(actions).toEqual([{ connection: "slack_config", tool: "create_app" }, { connection: "slack_config", tool: "update_app" }]);
});

// Slack refuses an IP as the redirect host: the app is made with the board's sign-in address (0-signin.<ip>.sslip.io on an https IPv4 board), as legacy's app creation did.
// The instance's one app carries the bot (advanced), so the bot's way never makes a second app and a fresh install can copy a bot token.
test("the app is made and updated with the bot, and the bot's ways lead through the app first", () => {
  const parsed = parseManifest(parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const flows = parsed.manifest.setup_flows ?? [];
  for (const id of ["slack", "slack-app-update"]) expect(flows.find((f) => f.id === id)?.steps.find((s) => s.kind === "action")?.args?.part).toBe("advanced");
  for (const id of ["slack-bot", "slack-bot-http"]) {
    const steps = flows.find((f) => f.id === id)?.steps ?? [];
    expect(steps[0]).toMatchObject({ id: "app", kind: "wait", link: { href: "#/connections/setup/slack?flow=slack" } });
  }
  // The HTTP way says where each pasted credential comes from, and who signs the events.
  const http = flows.find((f) => f.id === "slack-bot-http")?.steps ?? [];
  expect(http.find((s) => s.secret === "slack_live_bot_token")?.text).toContain("Bot User OAuth Token");
  expect(http.find((s) => s.secret === "slack_signing_secret")?.text).toContain("Signing Secret");
  // The secret is saved before Slack verifies an address, and all three of Slack's request URLs are named.
  expect(http.findIndex((s) => s.secret === "slack_signing_secret")).toBeLessThan(http.findIndex((s) => s.id === "events"));
  const events = http.find((s) => s.id === "events")?.text ?? "";
  expect(events).toContain("/slack/events");
  expect(events).toContain("Interactivity & Shortcuts");
  expect(events).toContain("Slash Commands");
});

test("the Slack app steps ask for the board's sign-in address as the callback, and it fills in only on an https board", () => {
  const parsed = parseManifest(parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const steps = (parsed.manifest.setup_flows ?? []).flatMap((f) => f.steps.filter((s) => s.kind === "action"));
  expect(steps.map((s) => s.args?.board_url)).toEqual(["{signin_url}", "{signin_url}"]);
  expect(setupArgs(steps[0]?.args, new URL("https://203.0.113.5"))).toEqual({ part: "advanced", board_url: "https://0-signin.203-0-113-5.sslip.io" });
  expect(setupArgs(steps[0]?.args, new URL("https://board.example.com"))).toEqual({ part: "advanced", board_url: "https://board.example.com" });
  expect(setupArgs(steps[0]?.args, undefined)).toEqual({ part: "advanced" });
});

// The bot's way follows the install's events mode: Socket Mode's app token, or the signing secret the Events API verifies.
test("the bot's setup way follows slack_events", () => {
  const parsed = parseManifest(parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const host = { registry: { modules: new Map([["slack", { name: "slack", manifest: parsed.manifest }]]) }, secretSaved: () => false } as unknown as ModuleHost;
  const ways = (mode: string) => setupFlows(host, "slack", (module, key) => (module === "slack" && key === "slack_events" ? mode : undefined))?.map((f) => f.id);
  expect(ways("socket")).toEqual(["slack", "slack-app-update", "slack-bot"]);
  expect(ways("http")).toEqual(["slack", "slack-app-update", "slack-bot-http"]);
});
