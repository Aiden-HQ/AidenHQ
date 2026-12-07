import type { Manifest } from "@aidenhq/core-sdk";
import { z } from "zod";
import { urlProblem } from "../settings/index.ts";
import { CONNECTOR, GOOGLE, oauthConnectionOf, SLACK, vaultSettingKeys } from "./credentials.ts";

// What the cutover carries of each connection, as one line per connection for the dry run: from the names of the files legacy's vault
// holds (and the address each token was signed in at, a public URL) and the release's own manifests. The tail step (`credentials.ts`)
// does the carrying and re-checks everything against the files themselves; this is its preview, never a second implementation of what
// a sign-in needs. Adapters (Telegram, WhatsApp) are planned by the updater (`adapters-plan.ts`: their sessions are volumes).

/** What the host tells of legacy's vault (`ConnectionHostFacts` in the updater): file paths, and where each OAuth token file was signed in. */
const ConnectionHost = z.object({ files: z.array(z.string()).default([]), endpoints: z.record(z.string(), z.string()).default({}) });
type ConnectionHost = z.infer<typeof ConnectionHost>;
export const CONNECTION_HOST_ENV = "AIDENHQ_LEGACY_CONNECTIONS";
export const connectionHostOf = (env: Record<string, string | undefined>): ConnectionHost => ConnectionHost.parse(env[CONNECTION_HOST_ENV] ? JSON.parse(env[CONNECTION_HOST_ENV]) : {});

type ConnectionPlan = { connection: string; carried: boolean; line: string };

const SINGLE_SETTING = /^\$\{settings\.([A-Za-z0-9_.-]+)\}$/;

export function connectionsPlan(manifests: Map<string, Manifest>, facts: ConnectionHost): ConnectionPlan[] {
  const has = (f: string) => facts.files.includes(f);
  const out: ConnectionPlan[] = [];
  for (const [module, m] of [...manifests].sort(([a], [b]) => a.localeCompare(b))) {
    for (const [name, c] of Object.entries(m.connections ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      const t = c.transport;
      if (t.kind !== "mcp" && t.kind !== "http") continue;
      const auth = typeof t.auth === "object" ? t.auth : undefined;
      // The legacy files that held this connection's sign-in: the connector's own, else its module's (when it is that module's one OAuth connection), else a key.
      const token = [`${CONNECTOR}/${name}/token.json`, ...(oauthConnectionOf(m) === name ? [`modules/${module}/token.json`] : [])].find(has);
      const shared = name === "slack" && has(SLACK) ? SLACK : name === "google_workspace" && has(GOOGLE) ? GOOGLE : undefined;
      const key = auth && "path_token" in auth ? auth.path_token : auth && "header" in auth && "secret" in auth ? auth.secret : undefined;
      const sign = token ?? shared ?? (key && has(key) ? key : undefined);
      const urlText = t.kind === "mcp" ? t.url : t.base;
      const setting = SINGLE_SETTING.exec(urlText)?.[1];
      const decl = setting ? m.settings?.[setting] : undefined;
      // The address legacy signed in at; one the setting's own rules refuse stays unsaved and the sign-in is connected again.
      const was = token ? facts.endpoints[token] : undefined;
      const carriesAddress = setting && was && was !== decl?.default;
      const refused = carriesAddress ? urlProblem(was, decl?.host) : null;
      const typed = setting && vaultSettingKeys(m).includes(setting) && has(setting);
      // Other address settings legacy kept in its vault (Jira's site) are saved the same way, whatever the sign-in.
      const also = vaultSettingKeys(m).filter((k) => k !== setting && has(k));
      const alsoLine = also.length ? `; saves ${also.map((k) => `setting ${k}`).join(", ")} from legacy's vault` : "";
      if (!sign && !typed) continue;
      if (!sign) {
        out.push({ connection: name, carried: false, line: `${name} (module ${module}): carries its address (setting ${setting})${alsoLine}; legacy kept no sign-in for it, so connect it on the board` });
        continue;
      }
      if (refused) {
        out.push({ connection: name, carried: false, line: `${name} (module ${module}): not carried: its sign-in is for ${was}, which setting ${setting} refuses (${refused}); connect it again` });
        continue;
      }
      const address = carriesAddress ? `; its address ${was} is saved as setting ${setting}` : typed ? `; its address is saved as setting ${setting}` : "";
      out.push({ connection: name, carried: true, line: `${name} (module ${module}): carries its ${key && sign === key ? "key" : "sign-in"}${address}${alsoLine}` });
    }
  }
  return out;
}
