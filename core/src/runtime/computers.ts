// The agent computers in the release kernel: the launcher's control address and key, the code host the install has (GitHub through the
// App's vault files, plus the local bare repos), and the model price and key the box gateway uses. Absent a computer image in the
// release, none of it is wired and `code_session` refuses `not_wired`.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codeHostFor, githubCodeHost, localCodeHost } from "../sandbox/index.ts";
import { fileVault } from "../modhost/index.ts";
import type { Models } from "../models/index.ts";
import type { startCore } from "./index.ts";

type Env = Record<string, string | undefined>;
export type Sandbox = NonNullable<Parameters<typeof startCore>[1]["sandbox"]>;

export function computersOpts(env: Env, o: { vault: ReturnType<typeof fileVault>; models: Models; dataDir: string; agentsOrgs(): string[] }): Sandbox | undefined {
  const image = env.AIDENHQ_COMPUTER_IMAGE;
  const url = env.AIDENHQ_LAUNCHER_URL;
  const boxUrl = env.AIDENHQ_LAUNCHER_BOX_URL;
  const keyFile = env.AIDENHQ_LAUNCHER_KEY_FILE;
  if (!image || !url || !boxUrl || !keyFile) return undefined;
  return {
    launcher: { url, boxUrl, key: () => readFileSync(keyFile, "utf8").trim() },
    codeHost: codeHostFor({ local: localCodeHost(join(o.dataDir, "codehost-local")), github: githubCodeHost((name) => o.vault.get(name)) }),
    dataDir: o.dataDir,
    scope: { listed: (repo) => repo.startsWith("local/") || o.agentsOrgs().some((org) => repo.startsWith(`${org}/`)), agentsOrgs: o.agentsOrgs },
    price: (model) => {
      const c = o.models.catalog();
      return c === "cold" ? "cold" : (c.models.find((m) => m.id === model) ?? "unlisted");
    },
    // The publish rules' facts (a pushed branch is judged against them). Until the core has settings for these, the release says them in its
    // environment; a host that names none has no instance or product repo to protect, and no platform role.
    publish: { instanceRepo: () => env.AIDENHQ_INSTANCE_REPO || undefined, productRepo: () => env.AIDENHQ_PRODUCT_REPO || undefined, platform: () => false, securityPrs: () => undefined },
    openrouterKey: () => o.vault.get("openrouter_key"),
    image: () => image,
  };
}
