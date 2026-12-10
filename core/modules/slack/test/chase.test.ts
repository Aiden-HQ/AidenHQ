// Open Loops reads a Slack thread with the arguments this module's `open-loops.chase?` entry declares. Slack's tools are the
// vendor's own, so the arguments are the ones this repo already sends to `slack_read_thread` (`channel_id` and `message_ts`).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

test("the declared chase read is the vendor's slack_read_thread with its channel_id and message_ts, and its draft is a tool of this connection", () => {
  const m = parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")) as { contributes: Record<string, { connection: string; read: { tool: string; args: Record<string, string> }; draft: string }[]>; connections: Record<string, { tools: Record<string, string[]> }> };
  const [entry] = m.contributes["open-loops.chase?"] ?? [];
  expect(entry).toBeDefined();
  expect(entry!.read.tool).toBe("slack_read_thread");
  expect(Object.keys(entry!.read.args).sort()).toEqual(["channel_id", "message_ts"]);
  const tools = m.connections[entry!.connection]?.tools;
  expect(tools?.read).toContain(entry!.read.tool);
  expect(Object.values(tools ?? {}).flat()).toContain(entry!.draft);
});
