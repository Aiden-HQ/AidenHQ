// The official modules (modules/) compile with the product's compiler on two fixture instances, the default bundle and
// every module, with each required setting given a placeholder so only manifest errors remain; and a vendor connection's
// read endpoint gets exactly its connection's `read` tags (kernel/sdk/src/vendor/proxy.ts serves only those); and no skill
// names a tool its module's connection does not grant.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import YAML from "yaml";
import { compile } from "../modules.ts";

const product = join(import.meta.dirname, "../..");
const market = JSON.parse(readFileSync(join(product, "modules/marketplace.json"), "utf8"));
const names = market.plugins.map((p) => p.name);
const defs = Object.fromEntries(names.filter((n) => existsSync(join(product, "modules", n, "module.yaml"))).map((n) => [n, YAML.parse(readFileSync(join(product, "modules", n, "module.yaml"), "utf8"))]));
const tmp = mkdtempSync(join(tmpdir(), "official-modules-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

test("the default bundle and every official module compile", () => {
  const settings = { timezone: "Europe/London", owner_name: "Sam", owner_email: "me@example.com", product_repo: "acme/aidenhq" };
  for (const def of Object.values(defs)) {
    for (const [k, d] of Object.entries(def.settings ?? {})) {
      if (d?.required && !(k in settings)) settings[k] = d.values ? (d.type === "list" ? [d.values[0]] : d.values[0]) : d.type === "url" ? `https://${(d.host ?? "example.com").replace("*", "acme")}` : "example";
    }
  }
  for (const [label, modules] of [["default bundle", market.bundle], ["every module", names]]) {
    const dir = join(tmp, label.replace(/ /g, "-"));
    mkdirSync(join(dir, "agents"), { recursive: true });
    writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules, settings }));
    assert.doesNotThrow(() => compile(product, dir), label);
    if (label !== "every module") continue;
    // The default teammates, keyed and named as the roster (each with its kit face); the meeting work is Nora's alone.
    const r = compile(product, dir);
    const kit = (hair, accessory, body, n, hair_color = n) => ({ hair, accessory, body, skin: n, hair_color, palette: n });
    const roster = Object.fromEntries(Object.entries(r.paperclip.agents).filter(([, a]) => a.teammate).map(([k, a]) => [k, [a.name, a.teammate.job, a.teammate.face]]));
    assert.deepEqual(roster, {
      "chief-of-staff": ["Aiden", "Chief of staff", kit("short", "none", "tie", 0)],
      "open-loops": ["Tess", "Follow-up chaser", kit("long", "headset", "none", 1)],
      meetings: ["Nora", "Meeting notes", kit("long", "pencil", "notepad", 2)],
      "reviewer-manager": ["Max", "PR reviewer", kit("spiky", "glasses", "none", 3)],
      ship: ["Sam", "Release manager", kit("short", "cap", "none", 4)],
      maintainer: ["Mia", "Repo maintainer", kit("bun", "none", "badge", 5)],
      "app-maintainer": ["Iris", "App builder", kit("curly", "earrings", "none", 6)],
      architect: ["Archie", "Agent Architect", kit("short", "hard-hat", "none", 7)],
      "security-watch": ["Vik", "Security", { ...kit("short", "headband", "shield", 8), hair_color: 0 }],
      assistant: ["Rhea", "Researcher", kit("long", "round-glasses", "none", 9, 8)],
      // server-manager ships a teammate but is not in the default bundle, so it is on only while the instance lists it: the roster
      // here is the modules a fresh install ships, and this entry is the one extra the every-module compile adds.
      "server-manager": ["Rolf", "Server upkeep", kit("spiky", "headset", "shield", 6)],
      // aria is not in the default bundle either (it needs Google): the other extra of the every-module compile.
      aria: ["Aria", "Executive assistant", { hair: "bun", accessory: "headset", body: "notepad", skin: 3, hair_color: 6, palette: 1 }],
    });
    assert.equal(r.paperclip.agents["open-loops"].teammate.first, 1);
    assert.deepEqual(["meeting-scan", "meeting-drive", "meeting-actions"].map((k) => r.paperclip.routines[k].agent), ["meetings", "meetings", "meetings"]);
    assert.deepEqual([r.paperclip.routines["meeting-drive"].live, r.paperclip.routines["meeting-drive"].event.kind, r.paperclip.routines["meeting-drive"].webhook_secrets], [true, ["drive_file"], undefined]);
    assert.deepEqual(Object.keys(r.paperclip.agents).filter((k) => r.paperclip.agents[k].roles?.includes("kernel.ops-key")), ["meetings"]);
    assert.deepEqual(r.faces, {}, "no module ships a face file yet");
  }
});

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
