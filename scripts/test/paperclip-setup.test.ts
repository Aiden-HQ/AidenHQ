// An apply pushes the instance repo before it runs this script, so a section literal that doesn't parse leaves the
// instance half-applied. The sections (scripts/prompts/*.md) are where shared handbook text lives: keep them parseable and present.
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { engineTakesModel } from "../paperclip-model.ts";

const script = join(dirname(fileURLToPath(import.meta.url)), "../paperclip-setup.ts");

// An Engineer may name a role the provider resolves at admission; a plain model still has to carry the engine's prefix.
test("an Engineer's role model passes the engine prefix check; a non-role model without the prefix fails", () => {
  assert.equal(engineTakesModel("role:advisor", "openrouter/"), true);
  assert.equal(engineTakesModel("openrouter/anthropic/claude-opus-4", "openrouter/"), true);
  assert.equal(engineTakesModel("anthropic/claude-opus-4", "openrouter/"), false);
  assert.equal(engineTakesModel("role:boss", "openrouter/"), false);
});

// The startup wait is bounded by elapsed time, not by a probe count: a server that accepts connections but stops answering
// /api/health must not stretch it to a 30 s deadline per probe (it runs the stale-Postgres recovery at a minute and fails at
// three). Measured here, so the budget is what the loop does, not what a comment says.
test("the health wait is bounded by elapsed time, not by a probe count", async () => {
  const { createServer } = await import("node:http");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawn } = await import("node:child_process");
  let probes = 0;
  const server = createServer((req) => {
    // Accepts the connection and then never answers: the shape the finding is about.
    if (req.url === "/api/health") { probes++; return; }
    res.setHeader("content-type", "application/json");
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "pcs-h-"));
  writeFileSync(join(dir, "paperclip_owner_password"), "vault-pass-123");
  writeFileSync(join(dir, "paperclip.yaml"), "company: { name: work }\n");
  writeFileSync(join(dir, ".env"), `AIDENHQ_SECRETS_DIR=${dir}\n`);
  const started = Date.now();
  // A short budget for the test (still more than two probe intervals): the loop's shape (elapsed-time bound, ~2 s between probes) is measured, not the
  // production three minutes.
  const budget = 5_000;
  const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: dir, AIDENHQ_ENV_FILE: join(dir, ".env"), AIDENHQ_PAPERCLIP_CONFIG: join(dir, "paperclip.yaml"), PAPERCLIP_URL: `http://127.0.0.1:${server.address().port}`, AIDENHQ_HEALTH_TIMEOUT_MS: String(budget) } });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const code = await new Promise((r) => child.on("close", r));
  const secs = (Date.now() - started) / 1000;
  server.close();
  assert.notEqual(code, 0);
  assert.match(err, /Paperclip did not become healthy/, err);
  // The bound is elapsed time, and a probe never outlives what is left of it: the old count (90 probes of up to 30 s) ran
  // far past any budget a server that accepts but never answers would give.
  assert.ok(secs >= budget / 1000 - 1 && secs < budget / 1000 + 4, `the wait ran ${secs.toFixed(1)}s`);
  // The server sees the request it never answered; the loop moved on past it rather than waiting out a 30 s deadline.
  assert.ok(probes >= 1, `no probe reached the server`);
}, { timeout: 40_000 });

// An unattended install or a rerun from a script has no terminal: setup signs in with what ops/setup.sh made the account
// from (the owner's email, the vault's password), and when something is still missing it stops instead of waiting on a prompt.
test("setup never waits on a prompt without a terminal; the owner's email and the vault's password sign it in", async () => {
  const { createServer } = await import("node:http");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawn } = await import("node:child_process");
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({ path: req.url, body: body ? JSON.parse(body) : undefined });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/health") return res.end(JSON.stringify({ status: "ok", bootstrapStatus: "bootstrap_pending" }));
      if (req.url === "/api/auth/sign-in/email") { res.statusCode = 401; return res.end("{}"); }
      res.end("{}"); // sign-up without a session cookie: setup stops there
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "pcs-"));
  writeFileSync(join(dir, "paperclip_owner_password"), "vault-pass-123");
  const run = (cfg) => {
    writeFileSync(join(dir, "paperclip.yaml"), cfg);
    writeFileSync(join(dir, ".env"), `AIDENHQ_SECRETS_DIR=${dir}\n`);
    const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: dir, AIDENHQ_ENV_FILE: join(dir, ".env"), AIDENHQ_PAPERCLIP_CONFIG: join(dir, "paperclip.yaml"), PAPERCLIP_URL: `http://127.0.0.1:${server.address().port}` } });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    return new Promise((r) => child.on("close", (code) => r({ code, err })));
  };
  try {
    const ok = await run("company: { name: work }\nowner_name: Sam\nsettings: { owner_email: { value: sam@example.com } }\n");
    assert.match(ok.err, /no session cookie/, ok.err);
    assert.deepEqual(seen.find((s) => s.path === "/api/auth/sign-up/email").body, { name: "Sam", email: "sam@example.com", password: "vault-pass-123", rememberMe: true });
    const missing = await run("company: { name: work }\n");
    assert.notEqual(missing.code, 0);
    assert.match(missing.err, /no terminal to ask "Paperclip email:"/, missing.err);
  } finally { server.close(); }
});

