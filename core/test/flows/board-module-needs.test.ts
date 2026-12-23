import { afterAll, beforeAll, expect, test } from "bun:test";
import { boardModulesWorld, workerModule } from "../board-world.ts";

// Turning an add-on on takes what it needs with it, in one save: each listed with what it gets, all on or none.
let w: Awaited<ReturnType<typeof boardModulesWorld>>;
beforeAll(async () => {
  const mail = workerModule("mail", { read: "[]" }, { extra: "turn_on_note: Reads your mail.\n" });
  w = await boardModulesWorld({ mail, digest: workerModule("digest", { read: "[]" }, { requires: ["mail"] }), orphan: workerModule("orphan", { read: "[]" }, { requires: ["ghost"] }) });
});
afterAll(async () => {
  await w.close();
});

type TurnOn = { also: { name: string; rev: number }[]; connect: string[] };
type Row = { name: string; on: boolean; rev: number; requires: string[]; turnOn?: TurnOn };
const modules = async () => new Map(((await w.call("GET", "/api/modules", { input: { library: "false" } })).body as { modules: Row[] }).modules.map((m) => [m.name, m]));
const row = async (name: string) => (await modules()).get(name)!;
const change = (module: string, on: boolean, base: number) => ({ subject: { kind: "module", module }, value: { on }, base });
const save = async (...changes: ReturnType<typeof change>[]) => w.call("POST", "/api/settings", { input: { changes } });
const off = async (...names: string[]) => {
  const now = await modules();
  const changes = names.filter((n) => now.get(n)!.on).map((n) => change(n, false, now.get(n)!.rev));
  if (changes.length) expect((await save(...changes)).status).toBe(200);
};

test("an off add-on says what else it turns on and what to connect; one save turns both on, or says what was left out", async () => {
  await off("digest", "mail");
  await w.q("update core.connections set status = 'needs_connect' where workspace_id = $1 and name = 'mail'", [w.ws]);
  const digest = await row("digest");
  expect(digest.requires).toEqual(["board", "mail"]);
  expect(digest.turnOn?.also).toMatchObject([{ name: "mail", title: "mail", note: "Reads your mail." }]);
  expect(digest.turnOn?.connect).toEqual(["mail"]);

  const alone = await save(change("digest", true, digest.rev));
  expect(alone.body).toMatchObject({ code: "needs_on" });
  expect((alone.body as { why: string }).why).toContain("Reads your mail.");
  expect((await row("digest")).on).toBe(false);

  expect((await save(change("digest", true, digest.rev), change("mail", true, digest.turnOn!.also[0]!.rev))).status).toBe(200);
  expect([(await row("digest")).on, (await row("mail")).on]).toEqual([true, true]);
  // What one save turns off isn't there for what it turns on.
  await off("digest");
  expect((await save(change("digest", true, (await row("digest")).rev), change("mail", false, (await row("mail")).rev))).body).toMatchObject({ code: "needs_on" });
  expect((await row("mail")).on).toBe(true);
  // Turning it on connects nothing: the connection still asks.
  expect((await w.q("select status from core.connections where workspace_id = $1 and name = 'mail'", [w.ws]))[0]?.status).toBe("needs_connect");
});

test("one that can't go on leaves all of them off: a stale revision, and an add-on that isn't installed", async () => {
  await off("digest", "mail", "orphan");
  const digest = await row("digest");
  const stale = await save(change("digest", true, digest.rev), change("mail", true, digest.turnOn!.also[0]!.rev + 1));
  expect(stale.body).toMatchObject({ code: "stale_base" });
  expect([(await row("digest")).on, (await row("mail")).on]).toEqual([false, false]);

  // One it needs that can't run holds it back, on or not, and even when the save names it.
  await w.q("update core.modules set state = 'refused', why = 'its module API is too new' where workspace_id = $1 and name = 'mail'", [w.ws]);
  const broken = await save(change("digest", true, digest.rev), change("mail", true, (await row("mail")).rev));
  expect(broken.body).toMatchObject({ code: "needs_unavailable", why: expect.stringContaining("its module API is too new") });
  expect([(await row("digest")).on, (await row("mail")).on]).toEqual([false, false]);

  const orphan = await row("orphan");
  expect(orphan.turnOn?.also).toMatchObject([{ name: "ghost", unavailable: "which isn't installed" }]);
  const refused = await save(change("orphan", true, orphan.rev));
  expect(refused.body).toMatchObject({ code: "needs_unavailable", why: "orphan needs ghost, which isn't installed. Add it first, then turn this on. Nothing was turned on." });
  expect((await row("orphan")).on).toBe(false);
});

test("once a needed add-on's pin moves to what the listing fetched, that version is what's shown and needed", async () => {
  await off("digest", "mail");
  const sha = "a".repeat(40);
  const next = { sha, title: "mail", description: "Mail.", note: "Reads and sends.", access: [], requires: ["ghost"] };
  await w.q("update core.modules set state = 'loaded', why = null, source = $2, about = about || $3 where workspace_id = $1 and name = 'mail'", [w.ws, JSON.stringify({ marketplace: "m", url: "https://example.com/m.git", path: "mail", sha }), JSON.stringify({ next })]);
  expect((await row("digest")).turnOn?.also).toMatchObject([{ name: "ghost" }, { name: "mail", note: "Reads and sends." }]);
});
