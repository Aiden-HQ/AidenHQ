// The official modules' setup steps tell the person what to do: the text lives once in each manifest, and the markers a step
// uses are the ones the Board fills (`{redirect_url}`, `{callback_note}`, `{scopes}`), never an unknown placeholder.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";

const flowsOf = (module: string) => {
  const r = parseManifest(parse(readFileSync(join(import.meta.dir, "..", "..", "modules", module, "manifest.yaml"), "utf8")), "official");
  if (!r.ok) throw new Error(r.errors.join("; "));
  return r.manifest.setup_flows ?? [];
};
const textOf = (module: string, flow: string) => flowsOf(module).find((f) => f.id === flow)?.steps.map((s) => s.text ?? "").join("\n") ?? "";

test("Google's ways say how to make a Web application client that returns to the board, and pick the audience", () => {
  expect(flowsOf("google").map((f) => f.id)).toEqual(["colleague", "create", "personal"]);
  for (const way of ["colleague", "create", "personal"]) {
    const text = textOf("google", way);
    expect(text).toContain("Web application");
    expect(text).toContain("`{redirect_url}`");
  }
  expect(textOf("google", "create")).toContain("{scopes}");
  expect(textOf("google", "create")).toContain("**Internal** for a Google Workspace organisation");
  expect(textOf("google", "personal")).toContain("**Publish app**");
  // Every way ends at Connect, and what to do when Google shows an error.
  for (const f of flowsOf("google")) expect(f.steps.at(-1)).toMatchObject({ kind: "wait", text: expect.stringContaining("{callback_note}") });
});

test("Slack's token step is three numbered steps with the exact link, and Microsoft's carries its own-app steps", () => {
  const slack = flowsOf("slack").find((f) => f.id === "slack")?.steps[0]?.text ?? "";
  expect(slack).toContain("(https://api.slack.com/apps)");
  expect(slack).toContain("Scroll past your list of apps to **Your App Configuration Tokens**");
  expect(slack).toMatch(/^1\. .*\n2\. .*\n3\. /);
  const microsoft = textOf("microsoft", "microsoft");
  expect(microsoft).toContain("`{redirect_url}`");
  expect(microsoft).toContain("**Public client/native (mobile & desktop)**");
  expect(microsoft).toContain("{callback_note}");
});

test("only the markers the Board fills appear in a step's text", () => {
  for (const module of ["google", "slack", "microsoft", "hubspot", "telegram", "whatsapp", "channel-telegram", "channel-push"])
    for (const f of flowsOf(module)) for (const s of f.steps) for (const m of (s.text ?? "").matchAll(/\{([^}]*)\}/g)) expect(m[1]).toMatch(/^(redirect_url|callback_note|scopes|#[a-z][a-z0-9_]*)$/);
});
