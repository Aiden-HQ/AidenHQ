// Open Loops reads a Telegram chat with the arguments this module's `open-loops.chase?` entry declares: they must be the real
// argument names of the real tool, so a rename here fails CI instead of the owner's chase.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { registerReads } from "../src/reads.ts";

test("the declared chase read validates against telegram_read_chat's schema, and its draft is a tool of this connection", () => {
  const m = parse(readFileSync(new URL("../../manifest.yaml", import.meta.url), "utf8")) as { contributes: Record<string, { connection: string; read: { tool: string; args: Record<string, string> }; draft: string }[]>; connections: Record<string, { tools: Record<string, string[]> }> };
  const [entry] = m.contributes["open-loops.chase?"] ?? [];
  expect(entry).toBeDefined();
  const schemas = new Map<string, z.ZodObject>();
  // The tools register themselves on an MCP server: capture each one's input schema.
  const server = { registerTool: (name: string, spec: { inputSchema: z.ZodObject }) => void schemas.set(name, spec.inputSchema) };
  registerReads(server as never, { td: () => undefined, me: () => undefined });
  const schema = schemas.get(entry!.read.tool);
  expect(schema).toBeDefined();
  const sample = Object.fromEntries(Object.entries(entry!.read.args).map(([k, v]) => [k, v.replace("{resource}", "12345678").replace("{thread}", "1700000000").replace("{account}", "acct")]));
  for (const k of Object.keys(sample)) expect(Object.keys(schema!.shape)).toContain(k);
  expect(schema!.safeParse(sample).success).toBe(true);
  expect(Object.values(m.connections[entry!.connection]?.tools ?? {}).flat()).toContain(entry!.draft);
});
