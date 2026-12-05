// Code review's engines per model provider: a combo the active provider can't run is named, and a saved recipe's misfits are swapped
// for the provider's default (never written back).
import { test } from "node:test";
import assert from "node:assert/strict";
import { combo, readConfig } from "../service/src/config.ts";

test("recipe invalid on target is listed", () => {
  const codegenie = { engine: "codegenie", model: "~deepseek/deepseek-flash-latest", effort: "high", mandatory: true };
  const bad = combo(codegenie, "chatgpt");
  assert.ok("error" in bad && /codegenie doesn't run on chatgpt/.test(bad.error), JSON.stringify(bad));
  assert.ok(!("error" in combo(codegenie, "openrouter")));

  const text = JSON.stringify({ repos: [{ repo: "acme/app", by_tier: { standard: { on_open: [codegenie] }, sensitive: { on_open: [{ engine: "claude-code", model: "anthropic/claude-sonnet-5.5", effort: "medium", mandatory: true }] } } }] });
  // OpenRouter: nothing swapped, today's recipe.
  assert.deepEqual(readConfig(text).swaps, []);
  // ChatGPT: the codegenie combo, the preset's OpenRouter models and Claude Code each swap to Codex on the plan's checker model.
  const c = readConfig(text, "chatgpt");
  assert.ok(c.swaps.some((s) => s.at === "acme/app standard on_open[0]" && /codegenie/.test(s.from) && s.to.startsWith("codex · role:checker")), JSON.stringify(c.swaps));
  assert.deepEqual(c.repos[0]!.tiers.standard.on_open.map((x) => [x.engine, x.model]), [["codex", "role:checker"]]);
  // Claude: no claude binary in a check box, so Claude Code and Codex review swap to Codex through the gateway.
  const cl = readConfig(text, "claude");
  assert.ok(cl.repos[0]!.tiers.sensitive.on_open.every((x) => x.engine === "codex"));
  assert.ok(cl.swaps.some((w) => /claude-code/.test(w.from)));
});

test("a saved model id is checked against the provider's own family", () => {
  const c = (model: string) => ({ engine: "codex", model, effort: "medium" });
  assert.ok("error" in combo(c("gpt-6-luna"), "claude"));
  assert.ok("error" in combo(c("sonnet"), "chatgpt"));
  assert.ok("error" in combo(c("gpt-6-luna"), "openrouter"));
  assert.ok(!("error" in combo(c("sonnet"), "claude")) && !("error" in combo(c("role:checker"), "chatgpt")));
});
