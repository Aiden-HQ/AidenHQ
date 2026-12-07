import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { validateDecl } from "../../src/sources/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// The Google, Microsoft and Primer sources in the real module host, driven with the runner's own payloads: each declares
// its source from its worker, and a first cursor is asked for as the runner asks (with the kernel's clock in `now`).

const modules = new URL("../../modules/", import.meta.url).pathname;
let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

test("the mail, drive, Microsoft and Primer sources declare themselves, and Graph's first cursor takes the kernel's clock", async () => {
  h = await hostWorld({ dirs: { official: modules } });
  const rows = await h.q("select name, state, why from core.modules where name = any($1)", [["google", "microsoft", "primer"]]);
  expect(rows.filter((r) => r.state !== "loaded").map((r) => `${String(r.name)}: ${String(r.why)}`)).toEqual([]);
  const Decl = z.object({ ok: z.literal(true), value: z.object({ decl: z.unknown(), listen: z.boolean() }) });
  for (const [module, source, listen] of [["google", "gmail", false], ["google", "docs", false], ["microsoft", "microsoft", false], ["primer", "primer", true]] as const) {
    const answer = Decl.parse(await h.host.workers.invoke(module, `source:${source}.decl`, {}, 10_000));
    expect(validateDecl(answer.value.decl).name).toBe(source);
    expect(answer.value.listen).toBe(listen);
  }
  const at = new Date("2030-06-01T00:00:00Z").toISOString();
  const start = await h.host.workers.invoke("microsoft", "source:microsoft.start", { account: "acct", scope: "mail:inbox", since: "now", now: at }, 10_000);
  expect(start).toMatchObject({ ok: true, value: { kind: "token", token: expect.stringContaining(encodeURIComponent(at)) } });
}, 60_000);

test("the Gmail source declares a summon with no reaction, so mail to an agent's address opens a task", async () => {
  h = await hostWorld({ dirs: { official: modules } });
  const sources = h.host.registry.modules.get("google")?.manifest.sources;
  expect(sources?.gmail?.summon).toEqual({});
  expect(sources?.docs?.summon).toBeUndefined();
}, 60_000);
