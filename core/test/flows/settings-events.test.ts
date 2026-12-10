import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// A module subscription naming `core` hears `settings.changed` for the settings that module declares, and only those keys:
// it never sees another module's.

let h: Awaited<ReturnType<typeof hostWorld>> | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

function modules(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-settings-events-"));
  const heard = `export default { ops: { subscriber: async (_rest, input, ctx) => { for (const e of input.events) await ctx.db.query("insert into heard (kind, body) values ($1, $2)", [e.kind, JSON.stringify(e.body)]); return []; } } };`;
  for (const name of ["alpha", "beta"]) {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    mkdirSync(join(dir, name, "migrations"), { recursive: true });
    const manifest = `settings:\n  ${name}_level:\n    title: ${name} level\n    type: number\n    writers: [owner]\n    default: 1\nsubscribes:\n  core:\n    handler: on_core\n    filter:\n      kind: [settings.changed]`;
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A test module.\nmigrations: true\nworker: { entry: src/main.ts }\n${manifest}\n`);
    writeFileSync(join(dir, name, "migrations", "0001_heard.sql"), "create table heard (n bigserial primary key, kind text not null, body jsonb not null);\n");
    writeFileSync(join(dir, name, "src", "main.ts"), heard);
  }
  return dir;
}

test("a module hears settings.changed for its own setting keys only", async () => {
  h = await hostWorld({ dirs: { official: modules() }, livenessMs: 10_000 });
  const x = h;
  const save = async (changes: Record<string, number>) => {
    const subjects = Object.keys(changes).map((key) => ({ kind: "setting" as const, key }));
    const revs = await x.core.settings.read(x.ws, subjects);
    const r = await x.core.settings.ownerSave(x.ws, x.ownerId, Object.entries(changes).map(([key, value], i) => ({ subject: { kind: "setting" as const, key }, value, base: revs[i]?.rev ?? 0 })), "board");
    if ("kind" in r && r.kind === "refused") throw new Error(JSON.stringify(r));
  };
  const heard = async (name: string) => (await x.db.owner.pool.query(`select kind, body->'keys' as keys from "mod_${name}".heard order by n`)).rows;
  const caughtUp = async () => {
    const head = Number((await x.q("select position from events.heads"))[0]?.position);
    const subs = await x.q("select position from core.subscriptions where module in ('alpha', 'beta')");
    return subs.length === 2 && subs.every((s) => Number(s.position) >= head) ? true : undefined;
  };
  await save({ alpha_level: 2 });
  await until("alpha hears its setting", async () => ((await heard("alpha")).length ? true : undefined), 30_000);
  await until("both subscriptions pass the save", caughtUp, 30_000);
  expect(await heard("alpha")).toEqual([{ kind: "settings.changed", keys: ["alpha_level"] }]);
  expect(await heard("beta")).toEqual([]);
  // One save of both: each hears only its own key.
  await save({ alpha_level: 3, beta_level: 4 });
  await until("both subscriptions pass the second save", async () => ((await heard("beta")).length ? caughtUp() : undefined), 30_000);
  expect(await heard("alpha")).toEqual([{ kind: "settings.changed", keys: ["alpha_level"] }, { kind: "settings.changed", keys: ["alpha_level"] }]);
  expect(await heard("beta")).toEqual([{ kind: "settings.changed", keys: ["beta_level"] }]);
}, 120_000);
