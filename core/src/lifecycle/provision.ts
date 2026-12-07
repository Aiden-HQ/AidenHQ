// `aidenhq provision [--gate] [<adapter service>...]`: the vault files a container mounts as single files must exist before Docker
// starts it (a missing source becomes a directory), so the updater runs this on the release image before every `up`. It only creates
// what is missing and never replaces a value: the adapters' bearers and the kernel's send key (the same code the kernel uses at first
// use), and the apps gate's secret and key.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { adapterKeys, fileVault } from "../modhost/index.ts";

type Env = Record<string, string | undefined>;

export function runProvision(env: Env, o: { gate: boolean; adapters: string[]; generate?: string[]; empty?: string[]; shared?: string[]; identityKeys?: boolean }): string[] {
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
  // A module service's keys the owner never types (a database's password, a connector's token), random hex like legacy's generated
  // secrets; and files a later step fills (a token minted after the cutover), made empty so the single-file mount exists.
  for (const name of o.generate ?? []) if (vault.get(name) === undefined) vault.put(name, randomBytes(32).toString("hex"));
  for (const name of o.empty ?? []) if (!existsSync(join(dir, name))) vault.put(name, "");
  // A module service runs as its image's user, in the vault's group: each file it mounts is readable by that group, no other file is.
  for (const name of o.shared ?? []) if (existsSync(join(dir, name))) chmodSync(join(dir, name), 0o640);
  if (o.generate?.length || o.empty?.length || o.shared?.length) made.push("module services");
  // The gate's public key as a shared service verifies the identity it is handed (legacy's AIDENHQ_IDENTITY_KEYS shape), made again
  // from the private key every time, so a new gate key is never left behind.
  if (o.identityKeys) {
    const pem = vault.get("identity/gate.pem");
    if (pem === undefined) throw new Error("provision: the gate's key is not made yet (run with --gate first)");
    const jwk = createPublicKey(createPrivateKey(pem)).export({ format: "jwk" });
    const x = typeof jwk.x === "string" ? jwk.x : "";
    const kid = createHash("sha256").update(Buffer.from(x, "base64url")).digest("base64url").slice(0, 16);
    const keys = `${JSON.stringify({ keys: [{ iss: "aidenhq-gate", kid, kty: jwk.kty, crv: jwk.crv, x }] })}\n`;
    if (vault.get("identity/keys.json") !== keys.trim()) vault.put("identity/keys.json", keys);
    chmodSync(join(dir, "identity/keys.json"), 0o640);
    made.push("identity keys");
  }
  return made;
}
