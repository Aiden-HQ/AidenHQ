// The compiler's host inputs, read once and only read: .env (process environment over it), product revision, the bundle this host last compiled (data/bundle-state.json) and the previous product's, front door URLs and the retired GitHub App id. scripts/compile.ts and the kernel (settings-change.ts) compile with exactly these, so both see the same modules and agents.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Obj } from "../modules.ts";

export function hostEnv(repo: string): (k: string) => string | undefined {
  const dotenv: Record<string, string> = {};
  if (existsSync(join(repo, ".env"))) {
    for (const line of readFileSync(join(repo, ".env"), "utf8").split("\n")) {
      const m = /^\s*([A-Z0-9_]+)=(.*)$/.exec(line);
      if (m) dotenv[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
    }
  }
  return (k) => process.env[k] ?? dotenv[k];
}

export function loadInputs(repo: string, env = hostEnv(repo)) {
  let revision: string | undefined;
  // ignore: no git checkout here: the revision reads as unknown
  try { revision = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch {}
  // Hosted: the kernel image has the product's files, not its history; the chart names the release commit.
  revision ||= env("AIDENHQ_PRODUCT_SHA") || undefined;
  // The instance checkout's commit: a local module's app deploys from it (a staged tree without git has none).
  let instanceRevision: string | undefined;
  const inst = env("AIDENHQ_INSTANCE_DIR");
  // ignore: no git checkout here: the revision reads as unknown
  try { if (inst) instanceRevision = execFileSync("git", ["-C", inst, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch {}
  // The bundle last compiled and what it added (modules.ts); the first compile after an upgrade learns the previous bundle from AIDENHQ_OLD_BUNDLE (a JSON list).
  // ignore: an unreadable or malformed file reads as none
  let bundleState: Obj | undefined; try { bundleState = JSON.parse(readFileSync(join(repo, "data", "bundle-state.json"), "utf8")); } catch {}
  // ignore: a body that isn't JSON reads as none
  let oldBundle: Obj | undefined; try { oldBundle = JSON.parse(env("AIDENHQ_OLD_BUNDLE") || "null") ?? undefined; } catch {}
  return { revision, instanceRevision, bundleState, oldBundle, door: { publicIp: env("AIDENHQ_PUBLIC_IP"), adminUrl: env("AIDENHQ_ADMIN_URL"), boardUrl: env("BOARD_LAN_URL"), appsHost: env("AIDENHQ_APPS_HOST") } };
}
