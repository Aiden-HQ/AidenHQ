import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { validateDecl } from "../../src/sources/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// The ported source modules in the real module host: each loads with its `sources:` entry, and its worker answers the
// `decl` op with a declaration the kernel accepts.

const SOURCES = ["linear", "notion", "jira", "hubspot"];
const modules = new URL("../../modules/", import.meta.url).pathname;

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

test("each ported source module declares its source from its worker", async () => {
  h = await hostWorld({ dirs: { official: modules } });
  const rows = await h.q("select name, state, why from core.modules where name = any($1)", [SOURCES]);
  expect(rows.filter((r) => r.state !== "loaded").map((r) => `${String(r.name)}: ${String(r.why)}`)).toEqual([]);
  for (const name of SOURCES) {
    const r = await h.host.workers.invoke(name, `source:${name}.decl`, {}, 10_000);
    const answer = z.object({ ok: z.literal(true), value: z.object({ decl: z.unknown(), listen: z.boolean() }) }).parse(r);
    expect(validateDecl(answer.value.decl).name).toBe(name);
    // Its first cursor, as the runner asks for it (scopes read the module's settings, which this host leaves unset).
    const start = await h.host.workers.invoke(name, `source:${name}.start`, { account: "acct", scope: "x", since: "now" }, 10_000);
    expect(start).toMatchObject({ ok: true, value: { kind: name === "notion" ? "token" : "time" } });
  }
}, 60_000);
