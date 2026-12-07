import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest, toolsOf } from "@aidenhq/core-sdk";
import { parse } from "yaml";

// Legacy read every irreversible send (an email, a Slack message or DM as the owner, a Telegram or WhatsApp message) at Tier 1, the AI
// reviewer's, with no owner card; only a label or a read mark went unreviewed. The declarations keep that: each send is destructive
// and its review is `ai` (a `${settings.*}` review resolves to ai or the owner's switch, never to none).
const SENDS: Record<string, string[]> = {
  google: ["gmail_send"],
  slack: ["slack_send_message", "slack_schedule_message"],
  telegram: ["telegram_send", "telegram_reply"],
  whatsapp: ["whatsapp_send", "whatsapp_reply"],
  microsoft: ["outlook_send"],
};

test("every irreversible send is the AI reviewer's, none unreviewed", () => {
  for (const [module, sends] of Object.entries(SENDS)) {
    const m = parseManifest(parse(readFileSync(new URL(`../../modules/${module}/manifest.yaml`, import.meta.url), "utf8")), "official");
    if (!m.ok) throw new Error(`${module}: ${m.errors.join("; ")}`);
    const tools = Object.values(m.manifest.connections ?? {}).flatMap((c) => toolsOf(c));
    for (const send of sends) {
      const t = tools.find((x) => x.tool === send);
      expect([module, send, t?.access]).toEqual([module, send, "destructive"]);
      expect([module, send, t?.review === "none"]).toEqual([module, send, false]);
    }
  }
});

// Legacy ran a label change, a read mark or a reversible restore at once (`tools.unreviewed`); every other Google write is reviewed.
test("only a label, a read mark, a reversible restore and the module's own summary store run with no review among Google's writes", () => {
  const m = parseManifest(parse(readFileSync(new URL("../../modules/google/manifest.yaml", import.meta.url), "utf8")), "official");
  if (!m.ok) throw new Error(m.errors.join("; "));
  const writes = Object.values(m.manifest.connections ?? {}).flatMap((c) => toolsOf(c)).filter((t) => t.access !== "read");
  expect(writes.filter((t) => t.review === "none" || t.access === "write").map((t) => t.tool).sort()).toEqual(["doc_summary_save", "gmail_label", "gmail_mark_read", "gmail_restore_to_inbox", "gmail_untrash"]);
  expect(writes.length).toBeGreaterThan(10);
});
