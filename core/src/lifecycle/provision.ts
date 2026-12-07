// `aidenhq provision [--gate] [<adapter service>...]`: the vault files a container mounts as single files must exist before Docker
// starts it (a missing source becomes a directory), so the updater runs this on the release image before every `up`. It only creates
// what is missing and never replaces a value: the adapters' bearers and the kernel's send key (the same code the kernel uses at first
// use), and the apps gate's secret and key.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { adapterKeys, fileVault } from "../modhost/index.ts";

type Env = Record<string, string | undefined>;

export function runProvision(env: Env, o: { gate: boolean; adapters: string[] }): string[] {
  const dir = env.AIDENHQ_SECRETS ?? "/var/lib/aidenhq/secrets";
  const vault = fileVault(dir);
  const made: string[] = [];
  const keys = adapterKeys(vault);
  for (const spec of o.adapters) {
    const [service = "", secrets = "", generated = ""] = spec.split(":");
    keys.keys(service);
    // The credentials the owner pastes later: a regular file must exist for the container's single-file mount (an empty one reads as unset).
    for (const name of secrets.split(",").filter(Boolean)) if (!existsSync(join(dir, name))) vault.put(name, "");
    for (const name of generated.split(",").filter(Boolean)) if (vault.get(name) === undefined) vault.put(name, randomBytes(32).toString("base64url"));
    made.push(`adapter ${service}`);
  }
  if (o.gate) {
    if (vault.get("gate/secret") === undefined) vault.put("gate/secret", randomBytes(32).toString("base64url"));
    if (vault.get("identity/gate.pem") === undefined) vault.put("identity/gate.pem", generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    made.push("gate");
  }
  return made;
}
