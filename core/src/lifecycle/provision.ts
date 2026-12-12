// `aidenhq provision [--gate] [<adapter service>...]`: the vault files a container mounts as single files must exist before Docker
// starts it (a missing source becomes a directory), so the updater runs this on the release image before every `up`. It makes the
// secrets that are missing, never replacing one (the kernel's own keys, the adapters' bearers and the kernel's send key with the
// same code the kernel uses at first use, the apps gate's secret and keys, module services' keys), and writes each mounted file
// from the vault (empty while a pasted one is unset).
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { adapterKeys, keyId, secretPath } from "../modhost/index.ts";
import { withVault } from "./links.ts";

type Env = Record<string, string | undefined>;

/** The secrets the kernel cannot start without besides `auth_secret` (the installer's, or a cutover's from the old install). */
const KERNEL_KEYS = ["agent_token_key", "receipt_secret"];

/** `prune`: every other file of the folder whose secret the vault holds goes (a copy the vault took in, the installer's or a cutover's);
 * never while the old encrypted vault is mounted there, so the updater asks for it only when it is not. */
export function runProvision(env: Env, o: { gate: boolean; adapters: string[]; generate?: string[]; empty?: string[]; shared?: string[]; identityKeys?: boolean; prune?: boolean }): Promise<string[]> {
  const dir = env.AIDENHQ_SECRETS ?? "/var/lib/aidenhq/secrets";
  return withVault(env, async (v) => {
    const made: string[] = [];
    const mounted = new Set<string>();
    const vault = { ...v, project: (name: string) => (mounted.add(name), v.project(name)) };
    const mint = async (name: string, make: () => string) => {
      if (vault.get(name) === undefined) await vault.put(name, make());
    };
    for (const name of KERNEL_KEYS) await mint(name, () => randomBytes(32).toString("base64url"));
    const keys = adapterKeys(vault);
    for (const spec of o.adapters) {
      const [service = "", secrets = "", generated = ""] = spec.split(":");
      keys.keys(service);
      for (const name of generated.split(",").filter(Boolean)) await mint(name, () => randomBytes(32).toString("base64url"));
      // The credentials the owner pastes later are files from the start (a single-file mount needs one), empty until then.
      for (const name of [`adapter_${service}_key`, "send_auth_key.pub", ...secrets.split(","), ...generated.split(",")].filter(Boolean)) await vault.project(name);
      made.push(`adapter ${service}`);
    }
    if (o.gate) {
      await mint("gate/secret", () => randomBytes(32).toString("base64url"));
      // The gate's own key (people) and the apps platform's (agents): the gate is the only signer of either.
      for (const key of ["identity/gate.pem", "identity/apps.pem"]) {
        await mint(key, () => generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString());
        await vault.project(key);
      }
      await vault.project("gate/secret");
      made.push("gate");
    }
    // A module service's keys the owner never types (a database's password, a connector's token), random hex like legacy's generated
    // secrets; and files a later step fills (a token minted after the cutover), empty until then.
    for (const name of o.generate ?? []) await mint(name, () => randomBytes(32).toString("hex"));
    for (const name of [...(o.generate ?? []), ...(o.empty ?? [])]) await vault.project(name);
    // A module service runs as its image's user, in the vault's group: each file it mounts is readable by that group, no other file is.
    for (const name of o.shared ?? []) {
      await vault.project(name);
      chmodSync(secretPath(dir, name), 0o640);
    }
    if (o.generate?.length || o.empty?.length || o.shared?.length) made.push("module services");
    // The gate's public key as a shared service verifies the identity it is handed (legacy's AIDENHQ_IDENTITY_KEYS shape), made again
    // from the private key every time, so a new gate key is never left behind.
    if (o.identityKeys) {
      const pem = vault.get("identity/gate.pem");
      if (pem === undefined) throw new Error("provision: the gate's key is not made yet (run with --gate first)");
      const jwk = createPublicKey(createPrivateKey(pem)).export({ format: "jwk" });
      const x = typeof jwk.x === "string" ? jwk.x : "";
      const kid = keyId(x);
      const keys = `${JSON.stringify({ keys: [{ iss: "aidenhq-gate", kid, kty: jwk.kty, crv: jwk.crv, x }] })}\n`;
      if (vault.get("identity/keys.json") !== keys.trim()) void vault.put("identity/keys.json", keys);
      await vault.project("identity/keys.json");
      chmodSync(secretPath(dir, "identity/keys.json"), 0o640);
      made.push("identity keys");
    }
    if (o.prune) for (const name of vault.list()) if (!mounted.has(name)) rmSync(secretPath(dir, name), { force: true, recursive: true });
    return made;
  });
}
