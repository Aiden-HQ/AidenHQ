import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { ciWorld, type CiWorld } from "./world.ts";

let h: CiWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

let pos = 100;
const changed = () => ({ position: String(pos++), source: "core", kind: "settings.changed", actor: { kind: "owner" }, body: { subjects: ["ci_runners"] } });
async function sync(x: CiWorld, event = changed()) {
  const r = await x.host.workers.invoke("ci", "subscriber:ci.sync", { events: [event] }, 20_000);
  if (!("ok" in r)) throw new Error(`subscriber failed: ${r.why}`);
  return Array.isArray(r.value) ? r.value : [];
}
const runners = async (x: CiWorld) => (await x.db.owner.pool.query("select org, state from mod_ci.runners order by org")).rows;
const plan = async (x: CiWorld) => {
  const r = await x.host.workers.invoke("ci", "tool:ci.ci_runners", {}, 20_000, { bound: { connection: "ci", account: "default" } });
  return "ok" in r ? r.value : r.why;
};

test("runner registers for a listed repo and is removed when unlisted", async () => {
  h = await ciWorld({ ci_runners: 0, ci_runner_repos: "Aiden-HQ/AidenHQ other-org/app", ci_org_runner_group: "aidenhq", github_fleet_org: "aidenhq-alpha" });
  // A fresh install runs no runner: nothing is asked for while the slots are zero.
  expect(await sync(h)).toEqual([]);
  expect(await runners(h)).toEqual([]);

  h.settings.ci_runners = 2;
  const delivered = changed();
  const first = await sync(h, delivered);
  // The same delivery again (a crash before the checkpoint) returns the same requests.
  expect(await sync(h, delivered)).toEqual(first);
  // The fleet org joins its Default group; another org's runners register only into the restricted group.
  expect(first.map((e) => e.args)).toEqual([{ org: "aidenhq-alpha" }, { org: "Aiden-HQ", runner_group: "aidenhq" }, { org: "other-org", runner_group: "aidenhq" }]);
  expect(first.every((e) => e.kind === "call" && e.connection === "github" && e.tool === "runner_registration_token")).toBe(true);
  expect(await runners(h)).toEqual([
    { org: "Aiden-HQ", state: "requested" },
    { org: "aidenhq-alpha", state: "requested" },
    { org: "other-org", state: "requested" },
  ]);
  // A token lasts an hour: the next CI setting change asks for fresh ones, while a change to another module's setting asks for nothing.
  expect((await sync(h)).length).toBe(3);
  expect(await sync(h, { ...changed(), body: { subjects: ["timezone"] } })).toEqual([]);
  expect(await plan(h)).toMatchObject({ slots: 2, group: "aidenhq", waiting: [] });

  // Unlisting a repo's org removes its registration and asks for nothing new for it.
  h.settings.ci_runner_repos = "Aiden-HQ/AidenHQ";
  expect((await sync(h)).map((e) => e.args.org)).toEqual(["aidenhq-alpha", "Aiden-HQ"]);
  expect(await runners(h)).toEqual([
    { org: "Aiden-HQ", state: "requested" },
    { org: "aidenhq-alpha", state: "requested" },
    { org: "other-org", state: "removed" },
  ]);
  // Back to zero slots: every registration is removed.
  h.settings.ci_runners = 0;
  expect(await sync(h)).toEqual([]);
  expect((await runners(h)).every((r) => r.state === "removed")).toBe(true);
  // An org that comes back asks again.
  h.settings.ci_runners = 1;
  h.settings.ci_runner_repos = "other-org/app";
  expect((await sync(h)).map((e) => e.args.org)).toEqual(["aidenhq-alpha", "other-org"]);
  // No row holds a token, only the org and the state.
  expect(Object.keys((await runners(h))[0] ?? {})).toEqual(["org", "state"]);
});

test("another org's runners wait for their restricted group and are never registered into a Default group", async () => {
  h = await ciWorld({ ci_runners: 1, ci_runner_repos: "other-org/app", ci_org_runner_group: "", github_fleet_org: "aidenhq-alpha" });
  expect((await sync(h)).map((e) => e.args)).toEqual([{ org: "aidenhq-alpha" }]);
  expect(await plan(h)).toMatchObject({ waiting: ["other-org"] });
  h.settings.ci_org_runner_group = "restricted";
  expect((await sync(h)).map((e) => e.args)).toEqual([{ org: "aidenhq-alpha" }, { org: "other-org", runner_group: "restricted" }]);
  expect(await plan(h)).toMatchObject({ waiting: [] });
});

test("the ci module is official, off the default bundle, and its manifest has no unfinished port step", () => {
  const dir = new URL("..", import.meta.url).pathname;
  const parsed = parseManifest(parse(readFileSync(`${dir}manifest.yaml`, "utf8")), "official");
  // An unfinished `TODO(port)` step is refused by the parse.
  expect(parsed).toMatchObject({ ok: true });
  const bundle: { bundle: string[] } = JSON.parse(readFileSync(`${dir}../defaults.json`, "utf8"));
  expect(bundle.bundle).not.toContain("ci");
});
