// The owner's Slack apps: what a create or an update asks Slack for, with the app's own manifest read for an update.
import { expect, test } from "bun:test";
import type { HostApi, PlanResult } from "@aidenhq/core-sdk";
import { createAgentApp, createApp, onto, retired, updateApp } from "../src/slack-apps.ts";

const body = (r: PlanResult) => ("requests" in r ? r.requests[0]?.body : undefined) as Record<string, string>;
const path = (r: PlanResult) => ("requests" in r ? r.requests[0]?.path : undefined);
const exporting = (answer: unknown): HostApi => ({ http: { fetch: async (req: { url: string }) => ((req.url.endsWith("/apps.manifest.export") ? { status: 200, body: JSON.stringify(answer) } : { status: 404, body: "" })) } }) as unknown as HostApi;

test("an agent's app is the advanced bot named for the agent, without the owner-only parts", () => {
  // The instance's tool never makes an agent's app: its answer's credentials are saved as the instance's sign-in.
  expect(() => createApp({ agent: { key: "aria", name: "Aria" } })).toThrow("create_agent_app");
  const m = JSON.parse(body(createAgentApp({ agent: { key: "aria", name: "Aria" } })).manifest ?? "{}");
  expect(m.display_information.name).toBe("Aria · AidenHQ");
  expect(m.features.bot_user.display_name).toBe("Aria");
  expect(m.features.slash_commands).toBeUndefined();
  expect(m.oauth_config.scopes.user).toBeUndefined();
  expect(m.settings.event_subscriptions.user_events).toBeUndefined();
});

test("an update lays our manifest on the app's own and keeps what the owner set", async () => {
  const mine = { display_information: { name: "My bot" }, features: { bot_user: { display_name: "mybot" } }, oauth_config: { redirect_urls: ["https://mine.example/cb"], scopes: { bot: ["chat:write", "owner:extra"] } } };
  const plan = await updateApp({ app_id: "A0123456789", part: "advanced" }, exporting({ ok: true, manifest: mine }));
  expect(path(plan)).toBe("/apps.manifest.update");
  const m = JSON.parse(body(plan).manifest ?? "{}");
  expect(body(plan).app_id).toBe("A0123456789");
  expect(m.display_information.name).toBe("My bot");
  expect(m.features.bot_user.display_name).toBe("mybot");
  expect(m.oauth_config.redirect_urls).toContain("https://mine.example/cb");
  expect(m.oauth_config.scopes.bot).toContain("owner:extra");
  expect(m.oauth_config.scopes.bot).toContain("chat:write");
});

test("an update keeps how the app receives events", async () => {
  const mine = { display_information: { name: "My bot" }, settings: { socket_mode_enabled: false, event_subscriptions: { request_url: "https://mine.example/events" } } };
  const m = JSON.parse(body(await updateApp({ app_id: "A0123456789", part: "advanced" }, exporting({ ok: true, manifest: mine }))).manifest ?? "{}");
  expect(m.settings.socket_mode_enabled).toBe(false);
  expect(m.settings.event_subscriptions.request_url).toBe("https://mine.example/events");
});

test("an update says why when Slack won't share the app's manifest, and refuses a bad id", async () => {
  await expect(updateApp({ app_id: "A0123456789", part: "basic" }, exporting({ ok: false, error: "invalid_auth" }))).rejects.toThrow("invalid_auth");
  await expect(updateApp({ app_id: "nope", part: "basic" }, exporting({}))).rejects.toThrow("app_id");
});

test("lists keep the app's entries and add ours", () => {
  expect(onto([{ a: 1 }, { b: 2 }], [{ b: 2 }, { c: 3 }])).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
});

test("an update takes our retired /aiden command off an app, keeping unrelated commands and the scope they need", () => {
  const withBoth = { features: { slash_commands: [{ command: "/aiden", url: "x" }, { command: "/mine" }] }, oauth_config: { scopes: { bot: ["commands", "chat:write"] } } };
  expect(retired(withBoth)).toEqual({ features: { slash_commands: [{ command: "/mine" }] }, oauth_config: { scopes: { bot: ["commands", "chat:write"] } } });
  const only = { features: { slash_commands: [{ command: "/aiden" }] }, oauth_config: { scopes: { bot: ["commands", "chat:write"] } } };
  expect(retired(only)).toEqual({ features: {}, oauth_config: { scopes: { bot: ["chat:write"] } } });
});
