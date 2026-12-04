// Slack's two event modes (socket, http) compile to their own setup flow and sign-in redirect.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test } from "bun:test";
import YAML from "yaml";
import { compile } from "../modules.ts";

const product = join(import.meta.dirname, "../..");
const market = JSON.parse(readFileSync(join(product, "modules/marketplace.json"), "utf8"));
const tmp = mkdtempSync(join(tmpdir(), "official-slack-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("Slack's two event modes each show their own setup, from a fresh install to connected", () => {
  const flows = (mode) => {
    const dir = join(tmp, `slack-${mode}`);
    mkdirSync(join(dir, "agents"), { recursive: true });
    writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: market.bundle, settings: { timezone: "Europe/London", owner_name: "Sam", owner_email: "me@example.com", product_repo: "acme/aidenhq", ...(mode ? { slack_events: mode } : {}) } }));
    const r = compile(product, dir);
    return { flows: r.points.board.setup_flows.filter((f) => f.module === "slack"), env: r.compose.services["slack-live"]?.environment ?? {} };
  };
  // socket (the default, self-hosted): the app made from an App Configuration Token, then the bot's two pasted tokens.
  const socket = flows(undefined);
  assert.equal(socket.flows.length, 1);
  assert.ok(socket.flows[0].app && socket.flows[0].advanced?.secrets.includes("slack_live_app_token"));
  assert.equal(socket.env.SLACK_EVENTS, "socket");
  // http (hosted): one Connect that carries the bot, then pairing; no app-creation token, no pasted tokens, no Socket Mode.
  const http = flows("http");
  assert.equal(http.flows.length, 1);
  const [only] = http.flows;
  assert.deepEqual([only.signin, only.pair_url, only.app, only.advanced, only.fields], ["slack", "http://slack-live:8089/pair", undefined, undefined, []]);
  assert.equal(http.env.SLACK_EVENTS, "http");
  assert.ok(!JSON.stringify(only).includes("xapp"));
});

test("Slack's sign-in redirect follows slack_events: its hosted app lists only an https callback", () => {
  // The hosted app (slack-app-manifest.hosted.json) registers only https://{{domain}}/slack/callback, so the paste way's loopback
  // would be refused; Socket Mode's app lists the loopback too, so the paste way stays open there.
  const slack = (events) => {
    const dir = mkdtempSync(join(tmpdir(), "slack-mode-"));
    mkdirSync(join(dir, "agents"), { recursive: true });
    const settings = { timezone: "Europe/London", owner_name: "Sam", owner_email: "me@example.com", product_repo: "acme/aidenhq", slack_events: events };
    writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: [...market.bundle, "slack"], settings }));
    const r = compile(product, dir);
    rmSync(dir, { recursive: true, force: true });
    return r.points.board.signins.find((x: { id: string }) => x.id === "slack");
  };
  assert.equal(slack("http").redirect, "https");
  assert.equal(slack("http").also_loopback, true);
  assert.equal(slack("http").redirect_when, undefined, "compile drops the mode key the board doesn't read");
  assert.equal(slack("socket").redirect, "preregistered");
  assert.equal(slack("socket").also_loopback, true);
});
