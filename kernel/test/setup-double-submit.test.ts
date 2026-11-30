// First-run setup and the authenticator with the password in hand (real Better Auth cookies through the admin listener): the
// form submitted twice (a double-click) never shows an expired link; the QR shows at once, stays the same on a refresh or a
// wrong code, and its code ends on the board's Home. Sign-in for an enrolled admin asks for the code; set-password signs in.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { createAdmin } from "../src/admin.ts";
import { openAccounts } from "../src/accounts.ts";
import { silent, totp } from "./auth-helpers.ts";
import { serve } from "./helpers.ts";

const HOST = "localhost:3120", BOARD = "http://board.example";
const PW = "correct horse battery staple 42";
let accounts, adminSrv;
before(async () => {
  accounts = await openAccounts({ dataDir: ":memory:", hosts: [HOST], adminUrl: `http://${HOST}`, edgeSecret: () => "", notify: () => {}, log: silent });
  adminSrv = await serve(createAdmin({
    accounts,
    firstRun: { ownerEmail: () => undefined, recoveryKey: () => "", fields: () => [], has: () => false, save: () => {}, forgetRecoveryKey: () => {} },
    ownerMessage: async () => ({ task: { identifier: "WOR-1" } }),
    owner: async () => ({ status: 200, json: {} }),
    hosts: () => [HOST], origins: () => [`http://${HOST}`], frameOrigins: () => [], boardUrl: () => BOARD,
  } as any));
});
after(() => { adminSrv.s.close(); accounts.close(); });

/** A browser on the admin listener: form posts, its own cookie jar. */
function browser() {
  const jar = new Map<string, string>();
  return (method: string, path: string, form?: Record<string, string>) => new Promise<{ status?: number; location?: string; html: string }>((ok, no) => {
    const headers: Record<string, string> = { host: HOST, ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}) };
    if (method === "POST") Object.assign(headers, { origin: `http://${HOST}`, "content-type": "application/x-www-form-urlencoded" });
    const r = request(`${adminSrv.url}${path}`, { method, headers }, (res) => {
      for (const c of res.headers["set-cookie"] ?? []) { const kv = c.split(";")[0]!, i = kv.indexOf("="); if (/max-age=0/i.test(c) || i === kv.length - 1) jar.delete(kv.slice(0, i)); else jar.set(kv.slice(0, i), kv.slice(i + 1)); }
      let html = ""; res.on("data", (d) => (html += d)); res.on("end", () => ok({ status: res.statusCode, location: res.headers.location, html }));
    });
    r.on("error", no);
    r.end(form ? new URLSearchParams(form).toString() : undefined);
  });
}
const keyOf = (html: string) => /class="key"[^>]*>([A-Z2-7 ]+)</.exec(html)?.[1]?.replace(/ /g, "") ?? "";
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";

test("two submits of the setup form: the QR at once or the authenticator step, never an expired link; the QR stays until verified", async () => {
  const token = new URL(accounts.mintSetup().url).searchParams.get("token")!;
  const form = { token, email: "owner@example.com", name: "Owner", password: PW };
  const [a, b] = [browser(), browser()];
  const both = await Promise.all([a("POST", "/setup", form), b("POST", "/setup", form)]);
  const qr = both.find((r) => r.status === 200)!, other = both.find((r) => r !== qr)!;
  assert.deepEqual([other.status, other.location], [303, "/auth/enrol"]);
  const key = keyOf(qr.html);
  assert.match(key, /^[A-Z2-7]{16,}$/, "the QR page shows its key at once, without a second password prompt");
  const ua = qr === both[0] ? a : b;

  // A refresh shows the same QR; a wrong code too.
  const again = await ua("GET", "/auth/enrol");
  assert.equal(keyOf(again.html), key);
  const wrong = await ua("POST", "/auth/enrol", { csrf: csrfOf(again.html), code: String((Number(totp(key)) + 1) % 1_000_000).padStart(6, "0") });
  assert.equal(wrong.status, 400);
  assert.equal(keyOf(wrong.html), key);
  // The right code: Home.
  const done = await ua("POST", "/auth/enrol", { csrf: csrfOf(wrong.html), code: totp(key) });
  assert.deepEqual([done.status, done.location], [303, `${BOARD}/auth/start`]);

  // Signing in again: the code challenge, with a safe next.
  const c = browser();
  const signed = await c("POST", `/auth/sign-in?next=${encodeURIComponent("https://evil.example")}`, { email: "owner@example.com", password: PW });
  assert.equal(signed.status, 303);
  assert.equal(signed.location, `/auth/totp?next=${encodeURIComponent(`${BOARD}/auth/start`)}`);
});

test("set-password (an account reset) signs the admin in and shows the authenticator's QR", async () => {
  const { url } = await accounts.reset("owner@example.com");
  const token = new URL(url).searchParams.get("token")!;
  const ua = browser();
  const r = await ua("POST", "/auth/set-password", { token, password: PW });
  assert.equal(r.status, 200, r.html);
  assert.match(keyOf(r.html), /^[A-Z2-7]{16,}$/);
  // Reset again before the code is entered: the new link starts a new authenticator, whose code works.
  const second = await accounts.reset("owner@example.com");
  const r2 = await ua("POST", "/auth/set-password", { token: new URL(second.url).searchParams.get("token")!, password: PW });
  const key = keyOf(r2.html);
  assert.notEqual(key, keyOf(r.html));
  const done = await ua("POST", "/auth/enrol", { csrf: csrfOf(r2.html), code: totp(key) });
  assert.deepEqual([done.status, done.location], [303, `${BOARD}/auth/start`]);
});
