// Open Loops reads a Gmail conversation with the arguments this module's `open-loops.chase?` entry declares: they must be the
// real argument names of the real tool, so a rename here fails CI instead of the owner's chase.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { gmailReads } from "../src/gmail.ts";

test("the declared chase read validates against gmail_read_thread's schema, and its draft and delete tools belong to this connection", () => {
  const m = Bun.YAML.parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")) as { contributes: Record<string, { connection: string; read: { tool: string; args: Record<string, string> }; draft: string; delete?: string }[]> };
  const [entry] = m.contributes["open-loops.chase?"] ?? [];
  expect(entry).toBeDefined();
  const schema = gmailReads[entry!.read.tool]?.input;
  expect(schema).toBeInstanceOf(z.ZodObject);
  const sample = Object.fromEntries(Object.entries(entry!.read.args).map(([k, v]) => [k, v.replace("{resource}", "12345678").replace("{thread}", "thread-12345").replace("{account}", "owner@example.test")]));
  for (const k of Object.keys(sample)) expect(Object.keys((schema as z.ZodObject).shape)).toContain(k);
  expect(schema!.safeParse(sample).success).toBe(true);
  const tools = (Bun.YAML.parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")) as { connections: Record<string, { tools: Record<string, string[]> }> }).connections[entry!.connection]?.tools ?? {};
  expect(Object.values(tools).flat()).toContain(entry!.draft);
  expect(entry!.delete).toBe("gmail_draft_delete");
  expect(Object.values(tools).flat()).toContain("gmail_draft_delete");
});
