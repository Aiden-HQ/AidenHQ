import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest, type HostApi, type ScopeDecl, type SourceDecl } from "@aidenhq/core-sdk";
import { required } from "../../src/sources/index.ts";
import { decl as telegramDecl, telegram } from "../../modules/telegram/src/source.ts";
import { decl as whatsappDecl, whatsapp } from "../../modules/whatsapp/src/source.ts";

// With bulk ingest off, each stream of the owner's Telegram and WhatsApp accounts is stored only while a loaded module declares it in
// `feeds`: Intake the messages (with their reactions) and chats, Apps Platform the users alone (so it never stores a message body).

const feedsOf = (module: string): string[] => {
  const p = parseManifest(Bun.YAML.parse(readFileSync(new URL(`../../modules/${module}/manifest.yaml`, import.meta.url), "utf8")), "official");
  if (!p.ok) throw new Error(p.errors.join("; "));
  return p.manifest.feeds ?? [];
};
const none = undefined as unknown as HostApi;

for (const [connection, decl, source] of [
  ["telegram_account", telegramDecl, telegram()],
  ["whatsapp_account", whatsappDecl, whatsapp()],
] as [string, SourceDecl, { scopes(account: string, ctx: HostApi): Promise<ScopeDecl[]> }][]) {
  const written = async (modules: string[]) => {
    const fed = new Set(modules.flatMap(feedsOf).filter((f) => f.startsWith(`${connection}.`)).map((f) => f.slice(connection.length + 1)));
    const o = { bulk: false, features: new Set<string>(), appSource: false, fed };
    const scopes = (await source.scopes("a", none)).filter((s) => required(s.requiredBy, o, s.scope.split(":")[0])).map((s) => s.scope);
    return { tables: decl.tables.filter((t) => required(t.requiredBy, o, t.name)).map((t) => t.name).sort(), scopes };
  };
  test(`${connection}: no module declaring its streams stores nothing, Intake alone messages and chats, Apps Platform alone users`, async () => {
    expect(await written([])).toEqual({ tables: [], scopes: [] });
    expect(await written(["intake"])).toEqual({ tables: ["chat", "message", "reaction"], scopes: ["chats"] });
    expect(await written(["apps-platform"])).toEqual({ tables: ["users"], scopes: ["chats"] });
    expect(await written(["intake", "apps-platform"])).toEqual({ tables: ["chat", "message", "reaction", "users"], scopes: ["chats"] });
  });
}
