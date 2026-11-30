// The model step's sign-in link: a pasted code or address opens in a new tab (the setup page keeps its code field), while a key's
// flow returns here and stays in this tab.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdmin } from "../src/admin.ts";
import { openAccounts } from "../src/accounts.ts";
import { PASSWORD, jsonBrowser, silent, stepListener, totp } from "./auth-helpers.ts";
import { serve } from "./helpers.ts";

const HOST = "localhost:3120";
const tokenOf = (url: string) => url.split("token=").pop();
const signin = (id: string, label: string, paste: "code" | "key" | "address") => ({
  id, label, blurb: `${label} sign-in`,
  signedIn: () => false,
  begin: async () => ({ url: `https://${id}.example/authorize?state=s1`, paste }),
});
const code = signin("claude", "Claude", "code"), key = signin("chatgpt", "ChatGPT", "key"), address = signin("codex", "ChatGPT plan", "address");
const all = [code, key, address];
const model = {
  signins: () => all,
  signin: (id: string) => all.find((x) => x.id === id),
  begin: (id: string) => all.find((x) => x.id === id)!.begin(),
  confirm: () => false,
  confirms: () => false,
  signedIn: () => false,
  ready: () => false,
  notice: () => undefined,
  switching: () => false,
  current: () => "claude",
  swaps: async () => [],
  billing: () => "plan",
  dayCap: () => undefined,
  suggest: async () => ({ picks: { default: { model: "m", effort: "" }, checker: { model: "m", effort: "" }, advisor: { model: "m", effort: "" } }, models: ["m"] }),
  complete: async () => ({ ok: true }),
};

let accounts, steps, adminSrv;
before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "test-model-link-"));
  mkdirSync(join(dir, "gate"));
  accounts = await openAccounts({
    dataDir: ":memory:", hosts: [HOST], adminUrl: `http://${HOST}`,
    gate: () => ({ password: true, appHosts: [], apps: {}, test: { email: "test@example.com", apps: [] } }),
    gateAccountsFile: join(dir, "gate", "accounts.json"), gateSecret: () => "g".repeat(64), edgeSecret: () => "", notify: () => {},
    log: silent,
  });
  steps = await stepListener(accounts);
  adminSrv = await serve(createAdmin({
    accounts,
    firstRun: { ownerEmail: () => undefined, recoveryKey: () => "", fields: () => [], has: () => false, save: () => {}, forgetRecoveryKey: () => {} },
    ownerMessage: async () => ({ task: { identifier: "WOR-1" } }),
    owner: async () => ({ status: 200, json: {} }),
    hosts: () => [HOST], origins: () => [`http://${HOST}`], frameOrigins: () => [],
    model,
  } as any));
});
after(() => { steps.close(); adminSrv.s.close(); accounts.close(); });

const call = (method: string, path: string, jar?: Map<string, string>, form = "") => new Promise<any>((ok, no) => {
  const headers: Record<string, string> = { host: HOST, ...(jar?.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}) };
  if (method === "POST") Object.assign(headers, { "content-type": "application/x-www-form-urlencoded", origin: `http://${HOST}` });
  const r = request(`${adminSrv.url}${path}`, { method, headers }, (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => ok({ status: res.statusCode, body: d })); });
  r.on("error", no);
  r.end(form || undefined);
});

/** A ready owner's cookie jar: the admin listener's page needs an enrolled authenticator. */
async function ownerJar(): Promise<Map<string, string>> {
  const { url } = await accounts.setup("owner@example.com", "Owner");
  const b = jsonBrowser(steps.url, HOST);
  assert.equal((await b("POST", "/api/auth/reset-password", { token: tokenOf(url), newPassword: PASSWORD })).status, 200);
  assert.equal((await b("POST", "/api/auth/sign-in/email", { email: "owner@example.com", password: PASSWORD })).status, 200);
  const uri = (await b("POST", "/api/auth/two-factor/enable", { password: PASSWORD })).json.totpURI;
  assert.equal((await b("POST", "/api/auth/two-factor/verify-totp", { code: totp(uri) })).status, 200);
  return b.jar as Map<string, string>;
}

const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";

test("a sign-in that ends in a paste opens in a new tab; a key's flow stays in this one", async () => {
  const jar = await ownerJar();
  for (const [id, newTab] of [["claude", true], ["codex", true], ["chatgpt", false]] as const) {
    const page = await call("GET", `/setup/model?provider=${id}`, jar);
    assert.equal(page.status, 200, page.body);
    const began = await call("POST", "/setup/model", jar, `provider=${id}&action=begin&csrf=${encodeURIComponent(csrfOf(page.body))}`);
    assert.equal(began.status, 200);
    const link = /<a class="b" href="https:\/\/[^"]+"([^>]*)>Connect [^<]+<\/a>/.exec(began.body)?.[1] ?? "";
    if (newTab) assert.match(link, /target="_blank" rel="noopener"/);
    else assert.doesNotMatch(link, /target=/);
  }
});
