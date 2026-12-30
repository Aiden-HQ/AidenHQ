// `aidenhq settings seed` on a real database: the hosted settings (core and official modules' own) are saved once with install
// authority; a setting the owner saved since is kept on the next seed; a key nobody declares is refused.
import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { seedSettings } from "../../src/lifecycle/index.ts";
import { withDb } from "../harness.ts";

const db = await withDb();
afterAll(() => db.drop());
await db.owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [randomUUID()]));
const env = { DATABASE_URL: db.url };
const hosted = { exposure: "gateway", login: "oidc", oidc_issuer: "https://idp.example.com", oidc_client_id: "client", oidc_owner_subject: "sub-1", oidc_redirect_uri: "https://auth.example.com/callback", slack_events: "http", primer_platform_domain: "aidenhq.example.com", owner_email: "Sam@example.com" };

test("seeded once; an owner's later edit is kept; an undeclared key is refused", async () => {
  const first = await seedSettings(env, hosted);
  expect(Object.values(first).every((v) => v === "saved")).toBe(true);
  const read = async (key: string) => (await db.owner.pool.query("select value from core.settings where key = $1", [key])).rows[0]?.value;
  expect(await read("login")).toBe("oidc");
  // The owner moves Slack to socket mode: the next seed keeps it.
  await db.owner.pool.query("update core.settings set value = '\"socket\"'::jsonb where key = 'slack_events'");
  const again = await seedSettings(env, hosted);
  expect(Object.values(again).every((v) => v === "kept")).toBe(true);
  expect(await read("slack_events")).toBe("socket");
  // The owner the platform names exists once, so their first OIDC sign-in has an account to bind to.
  expect((await db.owner.pool.query("select email, name, role from core.users")).rows).toEqual([{ email: "sam@example.com", name: "Sam", role: "owner" }]);
  await expect(seedSettings(env, { not_a_setting: 1 })).rejects.toThrow("not_a_setting is not a declared setting");
});
