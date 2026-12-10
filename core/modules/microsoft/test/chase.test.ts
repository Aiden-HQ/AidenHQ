// Open Loops reads an Outlook conversation with the arguments this module's `open-loops.chase?` entry declares: they must be the
// real argument names of the real tool, so a rename here fails CI instead of the owner's chase.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { reads } from "../src/reads.ts";

test("the declared chase read validates against outlook_read_thread's schema, and its draft is a tool of this connection", () => {
  const m = parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")) as { contributes: Record<string, { connection: string; read: { tool: string; args: Record<string, string> }; draft: string }[]>; connections: Record<string, { tools: Record<string, string[]> }> };
  const [entry] = m.contributes["open-loops.chase?"] ?? [];
  expect(entry).toBeDefined();
  const schema = reads[entry!.read.tool]?.input;
  expect(schema).toBeInstanceOf(z.ZodObject);
  const sample = Object.fromEntries(Object.entries(entry!.read.args).map(([k, v]) => [k, v.replace("{resource}", "owner@example.test").replace("{thread}", "AAQkAGI2").replace("{account}", "owner@example.test")]));
  for (const k of Object.keys(sample)) expect(Object.keys((schema as z.ZodObject).shape)).toContain(k);
  expect(schema!.safeParse(sample).success).toBe(true);
  expect(Object.values(m.connections[entry!.connection]?.tools ?? {}).flat()).toContain(entry!.draft);
});
