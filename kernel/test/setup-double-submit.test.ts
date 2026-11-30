// The first-run setup form submitted twice (a double-click): both requests end at the authenticator, never at an
// expired-link page, whichever order they reach the token in.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { createAdmin } from "../src/admin.ts";
import { openAccounts } from "../src/accounts.ts";
import { silent, stepListener } from "./auth-helpers.ts";
import { serve } from "./helpers.ts";

const HOST = "localhost:3120";
let accounts, steps, adminSrv;
before(async () => {
  accounts = await openAccounts({ dataDir: ":memory:", hosts: [HOST], adminUrl: `http://${HOST}`, edgeSecret: () => "", notify: () => {}, log: silent });
  steps = await stepListener(accounts);
  adminSrv = await serve(createAdmin({
    accounts,
    firstRun: { ownerEmail: () => undefined, recoveryKey: () => "", fields: () => [], has: () => false, save: () => {}, forgetRecoveryKey: () => {} },
    ownerMessage: async () => ({ task: { identifier: "WOR-1" } }),
    owner: async () => ({ status: 200, json: {} }),
    hosts: () => [HOST], origins: () => [`http://${HOST}`], frameOrigins: () => [],
  } as any));
});
after(() => { steps.close(); adminSrv.s.close(); accounts.close(); });

const submit = (form: string) => new Promise<{ status?: number; location?: string }>((ok, no) => {
  const r = request(`${adminSrv.url}/setup`, { method: "POST", headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/x-www-form-urlencoded" } },
    (res) => { res.resume(); res.on("end", () => ok({ status: res.statusCode, location: res.headers.location })); });
  r.on("error", no);
  r.end(form);
});

test("two submits of the setup form both continue to the authenticator", async () => {
  const token = new URL(accounts.mintSetup().url).searchParams.get("token");
  const form = new URLSearchParams({ token, email: "owner@example.com", name: "Owner", password: "correct horse battery staple 42" }).toString();
  const [a, b] = await Promise.all([submit(form), submit(form)]);
  assert.deepEqual([a, b], [{ status: 303, location: "/auth/enrol" }, { status: 303, location: "/auth/enrol" }]);
  assert.equal(accounts.hasAdmin(), true);
});
