import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { NetPolicy } from "../../../src/modhost/index.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";
import { fakeGithub } from "./fake-github.ts";

// Which repos the change feed covers comes from the loaded modules' own settings (`feed_repos`), through `settings.feed_repos`: a
// module the github module has never heard of is covered like the official consumers, and the github module names no consumer.

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const manifest = (name: string, body: string) => `protocol: 2\nversion: 1.0.0\ncore: ^3.13.0\nname: ${name}\ntitle: ${name}\ndescription: A test module.\n${body}`;
const setting = (key: string, extra = "") => `settings:\n  ${key}:\n    title: ${key}\n    type: object\n    default: { repos: [] }\n    read_by: [github]\n${extra}`;

async function loaded(modules: Record<string, string>) {
  const official = mkdtempSync(join(tmpdir(), "ahq-feeds-"));
  cpSync(new URL("..", import.meta.url).pathname, join(official, "github"), { recursive: true, filter: (from) => !from.includes("/github/test") });
  for (const [name, body] of Object.entries(modules)) {
    mkdirSync(join(official, name), { recursive: true });
    writeFileSync(join(official, name, "manifest.yaml"), manifest(name, body));
  }
  // Nothing is known to this GitHub: a scope for a repo it never lists is a repo named, not a repo seen.
  const gh = fakeGithub();
  const net: NetPolicy = {
    allowHttp: false,
    resolve: async () => [],
    websocket: () => {
      throw new Error("no websockets in this test");
    },
    request: async (url, o) => {
      const r = await gh.http({ url: url.href, method: o.method, headers: o.headers });
      return { status: r.status, headers: r.headers, body: Buffer.from(r.body) };
    },
  };
  h = await hostWorld({ dirs: { official }, net, credentials: { "github/acct": { authorization: "Bearer vendor-token" } } });
  const w = h;
  const scopes = async () => {
    const r = await w.host.workers.invoke("github", "source:github.scopes", { account: "acct" }, 15_000, { bound: { connection: "github", account: "acct" } });
    if (!("ok" in r)) throw new Error(`scopes: ${JSON.stringify(r)}`);
    return z.array(z.object({ scope: z.string(), requiredBy: z.array(z.string()).optional() })).parse(r.value);
  };
  const feeds = async () => (await scopes()).filter((s) => s.scope.startsWith("feed:")).map((s) => s.scope.slice(5)).sort();
  const save = async (key: string, value: unknown) => {
    const rev = (await w.core.settings.read(w.ws, [{ kind: "setting", key }]))[0]?.rev ?? 0;
    const r = await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "setting", key }, value, base: rev }], "board");
    if ("code" in r) throw new Error(`${key}: ${JSON.stringify(r)}`);
  };
  return { w, feeds, scopes, save };
}

const FEED = "feeds: [github.feed]\n";

test("a module the github module has never heard of gets its repos' feed, its scope asking for no module by name", async () => {
  const { feeds, scopes, save } = await loaded({ newcomer: FEED + setting("newcomer_repos", "    feed_repos: /repos\n") });
  expect(await feeds()).toEqual([]);
  await save("newcomer_repos", { repos: [{ repo: "Acme/Widgets" }, "acme/gadgets"] });
  expect(await feeds()).toEqual(["acme/gadgets", "acme/widgets"]);
  expect((await scopes()).filter((s) => s.scope.startsWith("feed:")).every((s) => s.requiredBy?.length === 1 && s.requiredBy[0] === "@feeds")).toBe(true);
});

test("a setting that names no reader or no pointer adds nothing, and an explicit repo the account cannot see still gets its scope", async () => {
  const { feeds, save } = await loaded({
    mute: FEED + setting("mute_repos", "").replace("    read_by: [github]\n", "") + "",
    quiet: FEED + setting("quiet_repos"),
    loud: FEED + setting("loud_repos", "    feed_repos: /repos\n"),
  });
  await save("mute_repos", { repos: ["o/mute"] });
  await save("quiet_repos", { repos: ["o/quiet"] });
  await save("loud_repos", { repos: ["o/unseen"] });
  expect(await feeds()).toEqual(["o/unseen"]);
});

test("the first-party consumers' settings give the same feed repos as the lists they replaced", async () => {
  // Fixtures with the official modules' names and setting shapes: the product repo and the Maintainer's list sit in the github
  // module's own settings, the rest in their modules'. A disabled approval-carry repo gets none: it stays the one named read.
  const { feeds, save } = await loaded({
    "code-review": FEED + setting("code_review", "    feed_repos: /repos\n"),
    ship: FEED + setting("ship", "    feed_repos: /repos\n") + "  ship_fleet:\n    title: fleet\n    type: array\n    default: []\n    read_by: [github]\n",
    "approval-carry": FEED + setting("approval_carry"),
    maintainer: FEED,
    "chief-of-staff": FEED,
  });
  await save("github_product_repo", "o/product");
  await save("maintainer_repos", { repos: [{ repo: "o/maint" }, "o/maint2"] });
  await save("code_review", { repos: [{ repo: "o/review" }] });
  await save("ship", { repos: { "o/ship": {} } });
  await save("ship_fleet", ["o/fleet"]);
  await save("approval_carry", { repos: { "o/carry": { enabled: true, mode: "observe" }, "o/carry-off": { enabled: false } } });
  await save("github_repos", ["o/own"]);
  expect(await feeds()).toEqual(["o/carry", "o/fleet", "o/maint", "o/maint2", "o/own", "o/product", "o/review", "o/ship"]);
});

test("a product-repo-only install gets its feed, and a repo no module lists gets none", async () => {
  const { feeds, save } = await loaded({});
  await save("github_product_repo", "o/product");
  expect(await feeds()).toEqual(["o/product"]);
});

test("removing the module that lists a repo drops its feed", async () => {
  const { w, feeds, save } = await loaded({ newcomer: FEED + setting("newcomer_repos", "    feed_repos: /repos\n") });
  await save("newcomer_repos", { repos: ["o/r"] });
  expect(await feeds()).toEqual(["o/r"]);
  const subject = { kind: "module" as const, module: "newcomer" };
  const cur = (await w.core.settings.read(w.ws, [subject]))[0];
  await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: { on: false }, base: cur?.rev ?? 0 }], "board");
  await until("the module is off", async () => !w.host.registry.modules.has("newcomer"));
  expect(await feeds()).toEqual([]);
});

test("the official consumers declare the feed and where their settings list repos; no consumer is named in the source files", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const manifestOf = (module: string) => {
    const r = parseManifest(Bun.YAML.parse(read(`../../${module}/manifest.yaml`)), "official");
    if (!r.ok) throw new Error(`${module}: ${r.errors.join("; ")}`);
    return r.manifest;
  };
  for (const m of ["code-review", "ship", "maintainer", "approval-carry", "chief-of-staff"]) expect(manifestOf(m).feeds).toEqual(["github.feed"]);
  for (const [m, key] of [["code-review", "code_review"], ["ship", "ship"]] as const) expect(manifestOf(m).settings?.[key]).toMatchObject({ feed_repos: "/repos", read_by: expect.arrayContaining(["github"]) });
  const own = manifestOf("github").settings;
  expect(own?.maintainer_repos).toMatchObject({ feed_repos: "/repos", read_by: expect.arrayContaining(["github"]) });
  expect(own?.github_product_repo).toMatchObject({ feed_repos: "", read_by: expect.arrayContaining(["github"]) });
  expect(manifestOf("intake").feeds).toEqual(expect.arrayContaining(["telegram_account.message", "telegram_account.chat"]));
  expect(manifestOf("apps-platform").feeds).toEqual(["telegram_account.users", "whatsapp_account.users", "github.feed", "github.branch", "github.emails"]);
  for (const f of ["../src/source.ts", "../../telegram/src/source.ts", "../../whatsapp/src/source.ts"]) expect(read(f)).not.toMatch(/"(intake|apps-platform|code-review|ship|maintainer|approval-carry|chief-of-staff)"/);
});
