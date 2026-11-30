// The model step's pages: a provider card's button starts its sign-in (no interstitial); a pasted code or address opens in a new
// tab (the page keeps its field), a key's flow returns here and stays in this tab; a device sign-in shows its code and moves on by
// itself once approved (a fake vendor through the real model step).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdmin } from "../src/admin.ts";
import { createModelStep } from "../src/model-step.ts";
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
let approved = false;
const device = {
  id: "device", label: "Device", blurb: "Device sign-in", privacy: { text: "Your prompts go to Device Inc.", links: [{ label: "Its terms", href: "https://device.example/terms" }] },
  signedIn: () => approved,
  begin: async () => ({ url: "https://device.example/activate", paste: null, device: { code: "WDJB-MJHT", expiresAt: Date.now() + 900_000 } }),
  poll: async () => (approved ? { ok: true as const, account: "acct" } : "pending" as const),
  finish: async () => ({ ok: false as const, why: "no" }),
};
const all = [signin("claude", "Claude", "code"), signin("chatgpt", "ChatGPT", "key"), signin("codex", "ChatGPT plan", "address"), device];
let st = { provider: "none", picks: {} };
const pick = (model: string) => ({ model, effort: "" });
const adapters = all.map((x) => ({ id: x.id, billing: "plan", probe: async () => true, catalog: async () => [{ id: "m", tools: true }], suggest: () => ({ default: pick("m"), checker: pick("m"), advisor: pick("m") }) }));
const model = createModelStep({ signins: () => all as never, adapters: () => adapters as never, gw: { provider: () => st as never, setProvider: (v) => { st = v as never; }, paused: () => undefined, unpause() {} } });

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
    firstRun: { ownerEmail: () => undefined, fields: () => [], has: () => false, save: () => {} },
    ownerMessage: async () => ({ task: { identifier: "WOR-1" } }),
    owner: async () => ({ status: 200, json: {} }),
    hosts: () => [HOST], origins: () => [`http://${HOST}`], frameOrigins: () => [], boardUrl: () => "http://board.example",
    model,
  } as any));
});
after(() => { steps.close(); adminSrv.s.close(); accounts.close(); });

const call = (method: string, path: string, jar?: Map<string, string>, form = "") => new Promise<any>((ok, no) => {
  const headers: Record<string, string> = { host: HOST, ...(jar?.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}) };
  if (method === "POST") Object.assign(headers, { "content-type": "application/x-www-form-urlencoded", origin: `http://${HOST}` });
  const r = request(`${adminSrv.url}${path}`, { method, headers }, (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => ok({ status: res.statusCode, body: d, location: res.headers.location })); });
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

test("a card's button starts the sign-in: a paste opens in a new tab, a key's flow stays here; a device code moves on by itself", async () => {
  const jar = await ownerJar();
  const page = await call("GET", "/setup/model", jar);
  assert.equal(page.status, 200, page.body);
  assert.match(page.body, /Recommended/);
  // A privacy notice shows on the card under the button whose click starts the sign-in (that click is the consent).
  assert.match(page.body, /value="device"><input type="hidden" name="action" value="begin">[^]*?<\/form><p class="foot small">Your prompts go to Device Inc\./);
  const csrf = encodeURIComponent(csrfOf(page.body));
  for (const [id, newTab] of [["claude", true], ["codex", true], ["chatgpt", false]] as const) {
    const began = await call("POST", "/setup/model", jar, `provider=${id}&action=begin&csrf=${csrf}`);
    assert.equal(began.status, 200);
    const link = new RegExp(`<a class="btn[^"]*" href="https://${id}\\.example/[^"]+"([^>]*)>`).exec(began.body)?.[1] ?? "";
    if (newTab) assert.match(link, /target="_blank" rel="noopener"/);
    else assert.match(began.body, /Continue with ChatGPT/), assert.doesNotMatch(link, /target=/);
  }
  const began = await call("POST", "/setup/model", jar, `provider=device&action=begin&csrf=${csrf}`);
  assert.deepEqual([began.status, began.location], [303, "/setup/model?device=WDJB-MJHT&provider=device"]);
  const waiting = await call("GET", "/setup/model?device=WDJB-MJHT", jar);
  assert.equal(waiting.status, 200);
  assert.match(waiting.body, /WDJB-MJHT/);
  assert.match(waiting.body, /http-equiv="refresh"/);
  assert.match(waiting.body, /href="https:\/\/device\.example\/activate" target="_blank"/);
  approved = true;
  const done = await call("GET", "/setup/model?device=WDJB-MJHT", jar);
  assert.deepEqual([done.status, done.location], [303, "http://board.example/auth/start"]);
  assert.equal(st.provider, "device");
  // An attempt the kernel no longer holds (a restart drops them): said so, with one button that starts a new one.
  const lost = await call("GET", "/setup/model?device=WDJB-MJHT&provider=device", jar);
  assert.equal(lost.status, 200);
  assert.match(lost.body, /This sign-in is no longer available/);
  assert.match(lost.body, /name="provider" value="device"><input type="hidden" name="action" value="begin">/);
});
