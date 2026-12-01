#!/usr/bin/env node
// The Slack module's manifest source (modules/slack/slack-app-manifest.yml) as the JSON slack-live sends to apps.manifest.create/update (connections/slack-live/src/manifests.json; a test compares): `basic` (sign-in app) and `advanced` (bot, Socket Mode, events).
//   node scripts/slack-manifest.ts [--write]   prints the manifests, or rewrites manifests.json and the hosted manifest (modules/slack/slack-app-manifest.hosted.json)
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const here = join(dirname(fileURLToPath(import.meta.url)), "..", "modules", "slack");
export const MANIFESTS_JSON = join(here, "connections", "slack-live", "src", "manifests.json");
const isMap = (v: unknown): v is Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v)) as boolean;
/** Maps merge, lists add, anything else the overlay wins. */
const merge = (a: unknown, b: unknown): unknown => (isMap(a) && isMap(b) ? Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [k, k in b ? (k in a ? merge(a[k], b[k]) : b[k]) : a[k]])) : Array.isArray(a) && Array.isArray(b) ? [...a, ...b] : b);

export function manifests(source = readFileSync(join(here, "slack-app-manifest.yml"), "utf8")) {
  const { advanced, ...basic } = YAML.parse(source);
  return { basic, advanced: merge(basic, advanced) };
}

export const HOSTED_JSON = join(here, "slack-app-manifest.hosted.json");
/**
 * The hosted app's manifest: the advanced one over HTTP. One request URL takes events, the slash command and interactivity, the install
 * returns to the instance's own board callback, and the app has a client secret (no PKCE). `{{domain}}`, `{{slug}}` and `{{handle}}` are the
 * provisioner's: the instance's address, its name's slug (the app is "AidenHQ <slug>", 35 characters at most) and the bot's display name.
 */
export function hosted(m = manifests().advanced as Record<string, any>) {
  const url = "https://{{domain}}/slack/events";
  const out = structuredClone(m);
  out.display_information.name = "AidenHQ {{slug}}";
  out.oauth_config = { ...out.oauth_config, redirect_urls: ["https://{{domain}}/slack/callback"], pkce_enabled: false };
  out.features.bot_user.display_name = "{{handle}}";
  out.features.slash_commands = out.features.slash_commands.map((c: Record<string, unknown>) => ({ ...c, url }));
  out.settings = { ...out.settings, socket_mode_enabled: false, interactivity: { is_enabled: true, request_url: url }, event_subscriptions: { ...out.settings.event_subscriptions, request_url: url } };
  return out;
}
export const hostedJson = (m = hosted()) => `${JSON.stringify(m, null, 2)}\n`;

export const manifestsJson = (m = manifests()) => `${JSON.stringify(m, null, 2)}\n`;

if (import.meta.main) {
  if (process.argv.includes("--write")) {
    writeFileSync(MANIFESTS_JSON, manifestsJson());
    writeFileSync(HOSTED_JSON, hostedJson());
    console.log("slack-manifest: written");
  } else console.log(manifestsJson());
}
