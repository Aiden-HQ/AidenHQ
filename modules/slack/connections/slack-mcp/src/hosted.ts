// The hosted Connect (`slack_events: http`): Slack's v2 install, one approval that gives the owner's reads (user scopes) and the instance's
// bot (bot scopes) together, so the owner pastes no token. The grant's bot token goes to slack-live through the module's state folder
// (saved through the kernel's state route where this process has a key) and is never kept in the owner's workspace record.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { canSaveState, saveState, type StateOptions } from "@aidenhq/sdk/state-secrets";
import { HOSTED_BOT_SCOPES } from "./scopes.js";

export const BOT_TOKEN_FILE = "slack_live_bot_token";
export const HOSTED_ENDPOINTS = { authorize: "https://slack.com/oauth/v2/authorize", token: "https://slack.com/api/oauth.v2.access" };

/** The oauth helper asks for the owner's picks as `scope`; v2 calls those `user_scope` and keeps `scope` for the bot. */
export function hostedAuthorize(url: string): string {
  const u = new URL(url);
  const picked = u.searchParams.get("scope");
  u.searchParams.set("scope", HOSTED_BOT_SCOPES.join(","));
  if (picked) u.searchParams.set("user_scope", picked);
  return u.toString();
}

/** The v2 answer: the owner's token and team as the helper reads them, plus the bot's (`bot_token`, taken out before anything is stored). */
export function withBot(answer: Record<string, unknown>, json: Record<string, unknown>): Record<string, unknown> {
  return typeof json.access_token === "string" && json.access_token.startsWith("xoxb-") ? { ...answer, bot_token: json.access_token } : answer;
}

/** Saved through the kernel into the module's own secret store, awaited by the sign-in before it answers (slack-live reads the file); a process with no key (dev, test) writes it in place, mode 600. */
export const saveBotToken = (stateDir: string, state?: StateOptions) => async (token: string): Promise<void> => {
  if (canSaveState(state)) await saveState(BOT_TOKEN_FILE, token, state);
  else writeFileSync(join(stateDir, BOT_TOKEN_FILE), token, { mode: 0o600 });
};
