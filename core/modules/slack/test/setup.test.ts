import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { setupArgs, setupFlows } from "../../../src/board/index.ts";
import { ownerAction, type ModuleHost } from "../../../src/modhost/index.ts";
import { MANIFESTS } from "../src/app-manifests.ts";

const manifest = () => {
  const parsed = parseManifest(Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.manifest;
};
const hostOf = (m: ReturnType<typeof manifest>, saved: string[] = []) => ({ registry: { modules: new Map([["slack", { name: "slack", manifest: m }]]) }, secrets: { saved: (_: string, name: string) => saved.includes(name) } }) as unknown as ModuleHost;

// An action step's op must name one of the module's own write tools, or the Board's press has nothing to run.
test("every Slack setup action presses one of the module's own write tools", () => {
  const m = manifest();
  const actions = (m.setup_flows ?? []).flatMap((f) => f.steps.filter((s) => s.kind === "action").map((s) => ownerAction(m, f.id, s.id)));
  expect(actions).toEqual([{ connection: "slack_config", tool: "create_app" }, { connection: "slack_config", tool: "create_app" }, { connection: "slack_config", tool: "update_app" }]);
});

// Connect Slack is one way per events mode: paste the config token, Create, Allow, (the bot token, if the Allow did not save it), then Socket Mode's
// app-level token or the Events API's URLs, then pair. The client id, signing secret and app id are saved, never pasted.
test("Connect Slack asks for one token, one Allow and one app-level token; the rest is saved for the owner", () => {
  const m = manifest();
  const ids = (id: string) => (m.setup_flows ?? []).find((f) => f.id === id)?.steps.map((s) => s.id);
  expect(ids("slack")).toEqual(["slack_config_token", "create_app", "slack_client_id", "allow", "slack_live_bot_token", "slack_live_app_token", "pair"]);
  expect(ids("slack-http")).toEqual(["slack_config_token", "create_app", "slack_client_id", "allow", "slack_live_bot_token", "slack_signing_secret", "events", "pair"]);
  for (const id of ["slack", "slack-app-update"]) expect((m.setup_flows ?? []).find((f) => f.id === id)?.steps.find((s) => s.kind === "action")?.remember).toEqual({ app_id: "slack_app_id" });
  // Create makes a new app, so the old app's tokens must not stay saved and pass their paste steps by.
  for (const id of ["slack", "slack-http"]) expect((m.setup_flows ?? []).find((f) => f.id === id)?.steps.flatMap((s) => (s.id === "create_app" && s.kind === "action" ? [s.forget] : []))[0]).toEqual(["slack_live_bot_token", "slack_live_app_token"]);
  // The update way asks for its own fresh config token: an owner reopening it is never left without one.
  expect((m.setup_flows ?? []).find((f) => f.id === "slack-app-update")?.steps.map((s) => s.id)).toEqual(["slack_config_token", "update_app", "reinstall"]);
  expect(Object.entries(m.connections?.slack_config?.sends.create_app?.save ?? {})).toEqual([["/credentials/client_id", "slack_client_id"], ["/credentials/signing_secret", "slack_signing_secret"]]);
  expect(m.connections?.slack_config?.sends.create_agent_app?.save).toBeUndefined();
  // The setup token and agents' own apps are extras the owner may never start.
  expect([m.connections?.slack_config?.optional, m.connections?.slack_app?.optional]).toEqual([true, true]);
});

// The one Allow installs the bot of the app AidenHQ made: the bot scopes asked are the advanced app's, and its token is saved.
test("the sign-in installs the app's own bot scopes and saves the bot token", () => {
  const auth = manifest().connections?.slack?.transport;
  const oauth = auth?.kind === "mcp" && typeof auth.auth === "object" && "oauth" in auth.auth ? auth.auth.oauth : undefined;
  expect(oauth?.endpoints?.token).toBe("https://slack.com/api/oauth.v2.access");
  expect(oauth?.scope_param).toBe("user_scope");
  expect(oauth?.install?.when).toBe("slack_app_id");
  expect(Object.entries(oauth?.install?.save ?? {})).toEqual([["/access_token", "slack_live_bot_token"]]);
  expect(oauth?.install?.params.scope?.split(",")).toEqual(MANIFESTS.advanced.oauth_config.scopes.bot);
  // Rotation stays off: the saved bot token is a lasting one.
  expect(MANIFESTS.advanced.settings.token_rotation_enabled).toBe(false);
});

test("the Slack app steps ask for the board's sign-in address as the callback, and it fills in only on an https board", () => {
  const steps = (manifest().setup_flows ?? []).flatMap((f) => f.steps.filter((s) => s.kind === "action"));
  expect(steps.map((s) => s.args?.board_url)).toEqual(["{signin_url}", "{signin_url}", "{signin_url}"]);
  expect(setupArgs(steps[0]?.args, new URL("https://203.0.113.5"))).toEqual({ part: "advanced", board_url: "https://0-signin.203-0-113-5.sslip.io" });
  expect(setupArgs(steps[0]?.args, new URL("https://board.example.com"))).toEqual({ part: "advanced", board_url: "https://board.example.com" });
  expect(setupArgs(steps[0]?.args, undefined)).toEqual({ part: "advanced" });
});

// The way follows the install's events mode, and its links open the app AidenHQ made (Slack's app list before one is made).
test("the setup way follows slack_events and links straight to the app once it is known", () => {
  const m = manifest();
  const flows = (mode: string, app = "") => setupFlows(hostOf(m, ["slack_live_bot_token"]), "slack", (module, key) => (key === "slack_events" ? mode : key === "slack_app_id" ? app : undefined));
  expect(flows("socket")?.map((f) => f.id)).toEqual(["slack", "slack-app-update"]);
  expect(flows("http")?.map((f) => f.id)).toEqual(["slack-http", "slack-signing-secret", "slack-app-update"]);
  const appToken = (app: string) => flows("socket", app)?.[0]?.steps.find((s) => s.id === "slack_live_app_token")?.text ?? "";
  expect(appToken("A0123ABCDEF")).toContain("(https://api.slack.com/apps/A0123ABCDEF)");
  expect(appToken("")).toContain("(https://api.slack.com/apps/)");
  // The bot-token paste is needed only while unsaved: once the Allow saved it, the page passes it by.
  expect(flows("socket")?.[0]?.steps.find((s) => s.id === "slack_live_bot_token")).toMatchObject({ if_unsaved: true, saved: true });
});

// Regenerating the signing secret in Slack makes the saved one wrong: the way asks for it again even though one is saved, and only where Slack posts events.
test("the signing secret can be replaced while one is saved, in the Events API mode only", () => {
  const m = manifest();
  const flow = (mode: string) => setupFlows(hostOf(m, ["slack_signing_secret"]), "slack", (_, key) => (key === "slack_events" ? mode : undefined))?.find((f) => f.id === "slack-signing-secret");
  expect(flow("socket")).toBeUndefined();
  const steps = flow("http")?.steps;
  expect(steps?.map((s) => [s.id, s.kind, s.secret, s.saved])).toEqual([["slack_signing_secret", "paste", "slack_signing_secret", true]]);
  expect(steps?.[0]?.if_unsaved).toBeUndefined();
});
