import { afterAll, expect, test } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { generateKeyPairSync } from "node:crypto";
import { z } from "zod";
import { codePart, githubCodeHost, installApps } from "../../src/code/index.ts";
import { createIdentity } from "../../src/identity/index.ts";
import type { Seen } from "../fakes/http-vendor.ts";
import { githubWorld } from "../github-world.ts";
import { until } from "../until.ts";

// The install's GitHub App made from the board (docs/design/github-identity.md): the github module's `app` setup flow sends the owner's
// browser to GitHub with the App's manifest, GitHub sends it back with a one-time code, and the kernel saves the App's id and key where
// the code host reads them. What a box's `gh` found missing is a line on the github connection until a mint for that repo works.

const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const w = await githubWorld({ board: true, publish: {} });
afterAll(() => w.close());
const http = w.h.core.http ?? (() => { throw new Error("no http listener"); })();
const vault = w.h.vault.vault;

// GitHub: the manifest's conversion, the App itself, and its installation on acme/app.
const base = w.vendor.state.answer;
const conversions: string[] = [];
// What the App's installation on acme accepted (an App made by hand may ask for less).
let installed: Record<string, string> = { contents: "write", pull_requests: "write", metadata: "read" };
w.vendor.state.answer = (r: Seen, n: number) => {
  const path = r.path.split("?")[0] ?? "";
  const code = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path)?.[1];
  if (code && r.method === "POST") return (conversions.push(code), code === "good-code" ? { status: 201, body: { id: 4242, slug: "aidenhq-acme", pem: KEY, owner: { login: "acme" } } } : { status: 404, body: { message: "Not Found" } });
  // The App answers only to its own id's JWT.
  const iss = (() => {
    const jwt = String(r.headers.authorization ?? "").replace(/^Bearer /, "").split(".")[1] ?? "";
    return z.object({ iss: z.string() }).safeParse(JSON.parse(Buffer.from(jwt, "base64url").toString() || "{}")).data?.iss;
  })();
  if (path === "/app") return iss === "4242" ? { status: 200, body: { id: 4242, slug: "aidenhq-acme" } } : { status: 401, body: { message: "A JSON web token could not be decoded" } };
  if (path === "/app/installations") return { status: 200, body: [{ id: 9, account: { login: "acme" }, permissions: installed }] };
  if (path === "/repos/acme/app/installation") return { status: 200, body: { id: 9, permissions: { contents: "write", pull_requests: "write", metadata: "read" } } };
  if (path === "/repos/acme/elsewhere/installation") return { status: 404, body: { message: "Not Found" } };
  if (path === "/app/installations/9/access_tokens") return { status: 201, body: { token: "ghs_box", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
  return base(r, n);
};

async function ownerCookie(): Promise<string> {
  const id = createIdentity(w.h.core.store, () => "test-secret-0123456789-0123456789-0123456789");
  await w.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [w.h.ownerId]));
  const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
  const user = await id.signUp(w.h.ws, owner);
  if (typeof user !== "string") throw new Error(user.why);
  const enrolled = await id.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const signedIn = await id.signIn({ ...owner, totp: await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp() });
  if (!("cookie" in signedIn)) throw new Error(signedIn.why);
  return signedIn.cookie;
}
const cookie = await ownerCookie();
const step = (flow: string, id: string, input: Record<string, unknown> = {}) =>
  fetch(`${http.url}/api/connections/setup/github`, { method: "POST", headers: { cookie, origin: http.url, "content-type": "application/json" }, body: JSON.stringify({ flow, step: id, input, request: crypto.randomUUID() }) });
const get = (path: string, o: { cookie?: boolean } = {}) => fetch(`${http.url}${path}`, { redirect: "manual", headers: o.cookie === false ? {} : { cookie } });
const lines = async () => z.array(z.object({ key: z.string().optional(), value: z.string(), hint: z.string().optional() })).nullable().parse((await w.h.q("select lines from core.connections where workspace_id = $1 and name = 'github'", [w.h.ws]))[0]?.lines ?? null) ?? [];

/** Press Create (as the owner, on this board's address), follow the browser to GitHub's form: the state and the manifest it carries. */
async function create(organization = "") {
  const pressed = await step("app", "create_app", { organization });
  expect(pressed.status).toBe(200);
  const go = z.object({ result: z.object({ go: z.string() }) }).parse(await pressed.json()).result.go;
  const page = await get(go);
  expect(page.status).toBe(200);
  const html = await page.text();
  const action = /<form id="go" method="post" action="([^"]+)"/.exec(html)?.[1]?.replaceAll("&#38;", "&") ?? "";
  const manifest = JSON.parse((/name="manifest" value="([^"]+)"/.exec(html)?.[1] ?? "").replace(/&#(\d+);/g, (_, c: string) => String.fromCharCode(Number(c))));
  return { go, action: new URL(action), manifest: z.looseObject({ redirect_url: z.string(), public: z.boolean(), default_permissions: z.record(z.string(), z.string()), hook_attributes: z.looseObject({ active: z.boolean() }) }).parse(manifest), csp: page.headers.get("content-security-policy") ?? "" };
}
/** GitHub sends the browser back (cross-site: no cookie), which hops once on the board to the owner's own finish. */
async function back(redirect: string, query: string, o: { cookie?: boolean } = {}) {
  const hop = await get(`${new URL(redirect).pathname}?${query}`, { cookie: false });
  expect(hop.status).toBe(200);
  const to = (/content="0;url=([^"]+)"/.exec(await hop.text())?.[1] ?? "").replaceAll("&#38;", "&");
  return get(to, o);
}

test("a signed-in github connection with no App says so on its tile, and saving the App's id and key clears it", async () => {
  expect(vault.get("github-app/app_id")).toBeUndefined();
  const tiles = async () =>
    z
      .object({ tiles: z.array(z.object({ name: z.string(), view: z.object({ state: z.string() }), lines: z.array(z.object({ key: z.string().optional(), label: z.string(), value: z.string(), state: z.string(), hint: z.string().optional() })).nullable() })) })
      .parse(await (await get("/api/connections")).json()).tiles;
  const before = (await tiles()).find((t) => t.name === "github");
  expect(before?.view.state).toBe("connected");
  expect(before?.lines).toEqual(expect.arrayContaining([{ key: "app", label: "Set up the App", value: "Agents' computers need the GitHub App to check out code", state: "warn", hint: "#/connections/setup/github?flow=app" }]));
  // Saving both vault entries, as the setup's Create does, takes the line away.
  await vault.put("github-app/app_id", "4242");
  await vault.put("github-app/key.pem", KEY);
  expect(((await tiles()).find((t) => t.name === "github")?.lines ?? []).filter((l) => l.key === "app")).toEqual([]);
  await vault.remove("github-app/app_id");
  await vault.remove("github-app/key.pem");
});

test("Create makes the App through GitHub's manifest flow: the state is the owner's, single use, and the id and key reach the vault", async () => {
  const c = await create();
  const state = c.action.searchParams.get("state") ?? "";
  expect(c.action.origin + c.action.pathname).toBe("https://github.com/settings/apps/new");
  // GitHub sends the browser back to the board address the owner pressed on; the App is public, with no webhook and no administration.
  expect(c.manifest.redirect_url).toBe(`${http.url}/api/connections/setup/github/return/${state}`);
  expect(c.manifest.public).toBe(true);
  expect(c.manifest.hook_attributes.active).toBe(false);
  expect(c.manifest.default_permissions).toMatchObject({ contents: "write", pull_requests: "write", checks: "read" });
  expect(Object.keys(c.manifest.default_permissions)).not.toContain("administration");
  expect(c.csp).toContain("form-action https://github.com");
  // An organization's App is made on that organization's page.
  expect((await create("acme-org")).action.pathname).toBe("/organizations/acme-org/settings/apps/new");

  // An answer GitHub would not convert leaves the vault as it was.
  const bad = await create();
  const refused = await back(bad.manifest.redirect_url, `code=stale-code&state=${bad.action.searchParams.get("state") ?? ""}`);
  expect(decodeURIComponent(refused.headers.get("location") ?? "")).toContain("GitHub did not make the App");
  expect(vault.get("github-app/app_id")).toBeUndefined();
  expect(conversions).toEqual(["stale-code"]);
  conversions.length = 0;
  // A second tab's Create, started before the first one finished.
  const other = await create();
  // A return with no session is refused, and keeps the state for the owner.
  expect((await back(c.manifest.redirect_url, `code=good-code&state=${state}`, { cookie: false })).status).toBe(401);
  const done = await back(c.manifest.redirect_url, `code=good-code&state=${state}`);
  expect(done.status).toBe(303);
  expect(done.headers.get("location")).toBe("/#/connections/setup/github?flow=app&done=create_app");
  expect(vault.get("github-app/app_id")).toBe("4242");
  expect(vault.get("github-app/key.pem")).toBe(KEY.trim());
  expect(await w.h.q("select value from core.settings where workspace_id = $1 and key = 'github_app_slug'", [w.h.ws])).toEqual([{ value: "aidenhq-acme" }]);
  // Setup opened again later (an organization still approving the install) resumes past Create: the App is there to install and test.
  // The settings view the page reads catches up with the save on its own notification.
  const Flows = z.object({ flows: z.array(z.object({ id: z.string(), steps: z.array(z.object({ id: z.string(), saved: z.boolean().optional(), text: z.string().optional() })) })) });
  const app = await until("the setup page to see the App", async () => Flows.parse(await (await get("/api/connections/setup/github")).json()).flows.find((f) => f.id === "app" && f.steps[0]?.saved));
  expect(app?.steps[0]).toMatchObject({ id: "create_app", saved: true });
  expect(app?.steps[1]?.text).toContain("https://github.com/apps/aidenhq-acme/installations/new");

  // The second tab's return never replaces the App the first one saved.
  const late = await back(other.manifest.redirect_url, `code=good-code&state=${other.action.searchParams.get("state") ?? ""}`);
  expect(decodeURIComponent(late.headers.get("location") ?? "")).toContain("AidenHQ already has a GitHub App");
  conversions.length = 1;
  // Spent: the same return again changes nothing and says so.
  const again = await back(c.manifest.redirect_url, `code=good-code&state=${state}`);
  expect(again.headers.get("location")).toContain("error=");
  expect(conversions).toEqual(["good-code"]);
  // Create never replaces the App the install has (one carried over from legacy included).
  const twice = await step("app", "create_app", { organization: "" });
  expect(JSON.stringify(await twice.json())).toContain("AidenHQ already has a GitHub App");
  expect(vault.get("github-app/app_id")).toBe("4242");

  // The code host mints with the saved App at once: no restart.
  const minted = await installApps(githubCodeHost((n) => vault.get(n), { api: w.vendor.url }).app, vault, { api: w.vendor.url }).install?.token("acme/app", { contents: "read", pull_requests: "read" });
  expect(minted?.token).toBe("ghs_box");
});

test("a box's refused gh is a line on the github connection, cleared by Test once the App serves that repository", async () => {
  const need = codePart.appNeed(w.h.core.store, w.h.ws);
  await need("acme/elsewhere", "not_installed");
  await need("acme/app", "not_installed");
  expect((await lines()).map((l) => l.key)).toEqual(["app:acme/elsewhere", "app:acme/app"]);
  expect((await lines())[0]?.hint).toBe("#/connections/setup/github?flow=app");
  // Test: the App works and is installed; the repository it now serves is cleared, the one it still doesn't stays.
  const tested = await step("app", "test");
  expect(tested.status).not.toBe(200);
  expect(JSON.stringify(await tested.json())).toContain("installed on acme, but not on acme/elsewhere");
  expect((await lines()).map((l) => l.key)).toEqual(["app:acme/elsewhere"]);
  // A later mint for that repository clears its line too, and Test then passes, saying what it found.
  await need("acme/elsewhere", null);
  expect(await lines()).toEqual([]);
  const passed = await step("app", "test");
  expect(await passed.json()).toEqual({ result: { slug: "aidenhq-acme", said: "The App aidenhq-acme works and is installed on acme." } });
});

test("Remove forgets the App's id and key; GitHub keeps the App until the owner deletes it there", async () => {
  await codePart.appNeed(w.h.core.store, w.h.ws)("acme/app", "lacks");
  const removed = await step("app-remove", "remove_app");
  expect(removed.status).toBe(200);
  expect(vault.get("github-app/app_id")).toBeUndefined();
  expect(vault.get("github-app/key.pem")).toBeUndefined();
  expect(await lines()).toEqual([]);
  expect(await w.h.q("select value from core.settings where workspace_id = $1 and key = 'github_app_slug'", [w.h.ws])).toEqual([{ value: "" }]);
  // With no App, Test says so.
  const tested = await step("app", "test");
  expect(tested.status).not.toBe(200);
  expect(JSON.stringify(await tested.json())).toContain("there is no GitHub App yet");
});

test("an App made elsewhere is pasted (its ID, then its key), checked with GitHub, and only then becomes the install's App", async () => {
  expect(vault.get("github-app/app_id")).toBeUndefined();
  const paste = (id: string, value: string) => step("app-paste", id, { value });
  expect((await paste("github_app_id", "9999")).status).toBe(200);
  expect((await paste("github_app_key", KEY)).status).toBe(200);
  // A wrong ID: GitHub refuses the JWT, nothing becomes the install's App, and both pastes open again with GitHub's answer.
  const wrong = await step("app-paste", "use_app");
  const unsaved = z.object({ unsaved: z.array(z.object({ secret: z.string(), why: z.string() })) }).parse(await wrong.json()).unsaved;
  expect(unsaved.map((u) => u.secret)).toEqual(["github_app_id", "github_app_key"]);
  expect(unsaved[0]?.why).toContain("GitHub doesn't accept that App ID and key");
  expect(vault.get("github-app/app_id")).toBeUndefined();
  expect((await paste("github_app_id", "4242")).status).toBe(200);
  const used = await step("app-paste", "use_app");
  expect(used.status).toBe(200);
  expect(vault.get("github-app/app_id")).toBe("4242");
  expect(vault.get("github-app/key.pem")).toBe(KEY.trim());
  // The pasted copies are spent; the install page link names the App.
  expect(vault.get("secrets/github/github_app_key") ?? "").toBe("");
  expect(await w.h.q("select value from core.settings where workspace_id = $1 and key = 'github_app_slug'", [w.h.ws])).toEqual([{ value: "aidenhq-acme" }]);
  expect((await step("app", "test")).status).toBe(200);
  // An App made by hand without contents or pull requests can't give a box's `gh` a token: Test says which permissions to give it.
  installed = { metadata: "read", issues: "write" };
  expect(JSON.stringify(await (await step("app", "test")).json())).toContain("has no read access to contents and pull requests");
  installed = { contents: "write", pull_requests: "write", metadata: "read" };
});
