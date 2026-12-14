import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest, signatureAs, type SignAs } from "@aidenhq/core-sdk";
import { DEFAULT_SIGNATURE, echoSigned } from "../../src/writes/index.ts";

const footer = (as: SignAs) => signatureAs(DEFAULT_SIGNATURE.replace("{agent}", "Dara"), as);

// Each channel's footer renders as a link in that channel's own text format: the tool declares the format its signed field is
// written in (`sends.<tool>.sign_as`), and the kernel signs in it, so the text the vendor receives is the text that was signed.
const manifest = (m: string) => {
  const parsed = parseManifest(Bun.YAML.parse(readFileSync(new URL(`../../modules/${m}/manifest.yaml`, import.meta.url), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.manifest;
};
const formats = (m: string) => Object.entries(manifest(m).connections ?? {}).flatMap(([c, conn]) => Object.entries(conn.sends).flatMap(([t, s]) => (s.signs ? [[`${c}.${t}`, s.sign_as ?? "markdown"] as const] : [])));

test("every Slack send signs in mrkdwn, a plain-text mail in plain text, and Markdown channels as written", () => {
  const slack = formats("slack");
  expect(slack.length).toBeGreaterThan(5);
  expect(new Set(slack.map(([, as]) => as))).toEqual(new Set(["mrkdwn"]));
  const google = Object.fromEntries(formats("google"));
  expect(google["google_workspace.gmail_send"]).toBe("plain");
  expect(google["google_workspace.gmail_summon_reply"]).toBe("plain");
  expect(Object.fromEntries(formats("microsoft"))["microsoft_365.outlook_send"]).toBe("plain");
  // The Telegram and WhatsApp adapters render the Markdown footer in their own markup; GitHub reads Markdown.
  for (const m of ["telegram", "whatsapp", "github"]) expect(new Set(formats(m).map(([, as]) => as))).toEqual(new Set(["markdown"]));
});

test("the default footer reads as a link in each format", () => {
  expect(footer("mrkdwn")).toBe("Sent by Dara from <https://aidenhq.ai|AidenHQ>");
  expect(footer("plain")).toBe("Sent by Dara from AidenHQ (https://aidenhq.ai)");
  expect(footer("markdown")).toBe("Sent by Dara from [AidenHQ](https://aidenhq.ai)");
});

test("an agent's own message comes back recognised in the form its channel returns", () => {
  const echo = (text: string) => echoSigned(DEFAULT_SIGNATURE, text, ["Dara"]);
  // Slack keeps <url|label> as sent; a message sent before this format came back as Slack's rewrite of the Markdown.
  expect(echo(`Shipped.\n\n${footer("mrkdwn")}`)).toBe(true);
  expect(echo("Shipped.\n\nSent by Dara from [AidenHQ](<https://aidenhq.ai>)")).toBe(true);
  expect(echo(`Shipped.\n\n${footer("plain")}`)).toBe(true);
  expect(echo("Shipped.\n\nSent by Dara from [AidenHQ](https://aidenhq.ai)")).toBe(true);
  expect(echo("Shipped.\n\nSent by Someone from <https://aidenhq.ai|AidenHQ>")).toBe(false);
  expect(echo("> Sent by Dara from <https://aidenhq.ai|AidenHQ>")).toBe(false);
});
