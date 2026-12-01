// The bot token a hosted Connect saved. slack-mcp (which runs the one sign-in) writes it into the module's state folder; this
// service mounts only that one file read-only (`state: /state/slack_live_bot_token:ro`), never the folder, so its workspace
// store and the owner's tokens stay behind slack-mcp. slack-live reads its settings once at start, so a token that appears or
// changes restarts the process (`restart: unless-stopped`
// or the Deployment brings it back holding the new one).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const BOT_TOKEN_FILE = "slack_live_bot_token";
export const savedBotToken = (): string => {
  const file = process.env.SLACK_BOT_TOKEN_PATH ?? join(process.env.SLACK_STATE_DIR ?? "/state", BOT_TOKEN_FILE);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
};

/** Exits when the saved token is not the one this process started with (checked every `ms`). */
export function restartOnNewToken(started: string, onChange: () => void, ms = 10_000): ReturnType<typeof setInterval> {
  return setInterval(() => { const now = savedBotToken(); if (now && now !== started) onChange(); }, ms).unref();
}
