import { afterAll, expect, test } from "bun:test";
import { createPrivateKey, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { mint, mintAgent, signer } from "../../modules/apps-platform/gate/src/identity.ts";
import { subOf } from "../../sdk/src/person-id.ts";
import { identityKeys } from "../../src/modhost/index.ts";

// The verifier every app copies (the starter's aidenhq-identity.mjs) against the platform's one signer, the gate: mint() with its
// own key for people and mintAgent() with the apps platform's key (the vault's identity/apps.pem) for agents, over the keys file
// the kernel publishes to every app.

type Who = { sub: string; email: string; name: string; role: string; kind: string };
type Identity = { identify(req: { headers: Record<string, string>; method: string; url: string }): Who | null };
// The verifier is plain JS with no types (apps copy it with no build step); this is its shape as the starter's server uses it.
const starter: { createIdentity(o: { app: string; keysFile: string; now: () => number }): Identity } = await import(join(import.meta.dir, "../../modules/apps-platform/starter/aidenhq-identity.mjs"));

const NOW = 1_800_000_000;
const all = new Map<string, string>();
const vault = { get: (k: string) => all.get(k), put: async (k: string, v: string) => void all.set(k, v), remove: async (k: string) => void all.delete(k), list: () => [...all.keys()] };
const dir = mkdtempSync(join(tmpdir(), "app-identity-"));
const keysFile = join(dir, "keys.json");
writeFileSync(keysFile, identityKeys(vault));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { identify } = starter.createIdentity({ app: "tracker", keysFile, now: () => NOW });
const gate = signer(vault.get("identity/gate.pem") ?? "");
const apps = signer(vault.get("identity/apps.pem") ?? "");
const agent = (app: string, key: string, scope: { role: string; methods: string[]; path?: string }) => mintAgent(apps, app, { agent: key, ...scope }, NOW * 1000);
const person = { email: "ada@example.com", name: "Ada", role: "member", idp: "access" };

const ask = (token: string, method = "GET", url = "/api/read/items?x=1") => {
  try {
    return identify({ headers: { "x-aidenhq-identity": token }, method, url });
  } catch (e) {
    return z.object({ status: z.number(), message: z.string() }).parse(e);
  }
};

// A token signed by one of the platform's own keys with any claims: the shapes neither signer makes.
const kids = z.object({ keys: z.array(z.object({ iss: z.string(), kid: z.string() })) }).parse(JSON.parse(identityKeys(vault))).keys;
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const raw = (key: "gate" | "apps", claims: object) => {
  const kid = kids.find((k) => k.iss === `aidenhq-${key}`)?.kid;
  const body = `${b64({ alg: "EdDSA", kid, typ: "JWT" })}.${b64(claims)}`;
  return `${body}.${sign(null, Buffer.from(body), createPrivateKey(vault.get(`identity/${key}.pem`) ?? "")).toString("base64url")}`;
};
const personClaims = { iss: "aidenhq-gate", aud: "tracker", sub: subOf(person.email), kind: "person", email: person.email, name: "Ada", role: "member", idp: "access", iat: NOW, exp: NOW + 300 };
const agentClaims = { iss: "aidenhq-apps", aud: "tracker", sub: "agent:scout", kind: "agent", email: "", name: "scout", role: "member", methods: ["GET"], path: "/api/read/items", idp: "aidenhq-apps", iat: NOW, exp: NOW + 300 };

test("a person from the gate and an agent from the platform are both accepted", async () => {
  expect(ask(await mint(gate, "tracker", person, NOW * 1000), "POST", "/anything")).toEqual({ sub: subOf(person.email), email: person.email, name: "Ada", role: "member", kind: "person" });
  expect(ask(await agent("tracker", "scout", { role: "member", methods: ["GET"], path: "/api/read/items" }))).toEqual({ sub: "agent:scout", email: "", name: "scout", role: "member", kind: "agent" });
  // The hand signer makes exactly what the real ones do, so each refusal below differs from an accepted token in one field.
  expect(ask(raw("gate", personClaims))).toMatchObject({ kind: "person" });
  expect(ask(raw("apps", agentClaims))).toMatchObject({ kind: "agent" });
});

test("a token for another app, the wrong kind for its issuer, or another issuer's key is refused", async () => {
  expect(ask(await mint(gate, "other", person, NOW * 1000))).toEqual({ status: 401, message: "identity not for this app" });
  expect(ask(raw("gate", { ...personClaims, kind: "agent", sub: "agent:scout" }))).toEqual({ status: 401, message: "identity not for this app" });
  expect(ask(raw("apps", { ...agentClaims, kind: "person" }))).toEqual({ status: 401, message: "identity not for this app" });
  // The agents' key may not speak for a person, even with a person's claims whole.
  expect(ask(raw("apps", personClaims))).toEqual({ status: 401, message: "identity not for this app" });
});

test("an expired token, one issued in the future, or one living over 300 s is refused", async () => {
  expect(ask(await mint(gate, "tracker", person, (NOW - 300) * 1000))).toEqual({ status: 401, message: "identity expired" });
  expect(ask(raw("gate", { ...personClaims, iat: NOW + 61, exp: NOW + 361 }))).toEqual({ status: 401, message: "identity expired" });
  expect(ask(raw("gate", { ...personClaims, exp: NOW + 301 }))).toEqual({ status: 401, message: "identity expired" });
});

test("a blocked role, a forged signature or a bad subject is refused", async () => {
  expect(ask(await mint(gate, "tracker", { ...person, role: "blocked" }, NOW * 1000))).toEqual({ status: 401, message: "bad identity" });
  const [h, c] = raw("gate", personClaims).split(".");
  expect(ask(`${h}.${c}.${raw("apps", personClaims).split(".")[2]}`)).toEqual({ status: 401, message: "bad identity" });
  expect(ask(raw("apps", { ...agentClaims, sub: "u_x" }))).toEqual({ status: 401, message: "bad identity" });
});

test("an agent's token is good only for the method and path it names", async () => {
  const token = await agent("tracker", "scout", { role: "member", methods: ["GET"], path: "/api/read/items" });
  expect(ask(token, "POST")).toEqual({ status: 403, message: "identity not for this request" });
  expect(ask(token, "GET", "/api/read/other")).toEqual({ status: 403, message: "identity not for this request" });
});
