// `aidenhq provision [--gate] [<adapter service>...]`: the vault files a container mounts as single files must exist before Docker
// starts it (a missing source becomes a directory), so the updater runs this on the release image before every `up`. It only creates
// what is missing and never replaces a value: the adapters' bearers and the kernel's send key (the same code the kernel uses at first
// use), and the apps gate's secret and key.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { adapterKeys, fileVault } from "../modhost/index.ts";

type Env = Record<string, string | undefined>;

export function runProvision(env: Env, o: { gate: boolean; adapters: string[] }): string[] {
  const vault = fileVault(env.AIDENHQ_SECRETS ?? "/var/lib/aidenhq/secrets");
  const made: string[] = [];
  const keys = adapterKeys(vault);
  for (const service of o.adapters) {
    keys.keys(service);
    made.push(`adapter ${service}`);
  }
  if (o.gate) {
    if (vault.get("gate/secret") === undefined) vault.put("gate/secret", randomBytes(32).toString("base64url"));
    if (vault.get("identity/gate.pem") === undefined) vault.put("identity/gate.pem", generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    made.push("gate");
  }
  return made;
}
