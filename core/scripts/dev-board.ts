// `bun run dev:board [--state fresh|empty|full] [--slow <ms>]`: the Board web on a real kernel, for working on the UI.
// It starts the core with the Board on its one listener over a fresh database (Postgres at DATABASE_URL, else `bun run db`'s),
// seeds neutral fixtures (scripts/seed-board.ts), signs the owner in, and starts Vite on :5173, or BOARD_PORT (the printed URL), which proxies
// the kernel's paths with that session. Agents run scripted bodies, so nothing calls a model. Ctrl-C stops everything and drops
// the database.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { appsPart } from "../src/apps/index.ts";
import { boardPart } from "../src/board/index.ts";
import { cutoverPart } from "../src/cutover/index.ts";
import { codePart } from "../src/code/index.ts";
import { hostWorld } from "../test/modhost-world.ts";
import { APPS_LOCAL, devApps } from "./dev-apps.ts";
import { devModulesDir } from "./dev-modules.ts";
import { seedBoard, STATES } from "./seed-board.ts";

const web = fileURLToPath(new URL("../web/", import.meta.url));
const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1]; };
const state = STATES.find((s) => s === (flag("state") ?? "full")) ?? (console.error("--state is fresh, empty or full"), process.exit(2));
const slow = flag("slow");
const kernelPort = Number(process.env.KERNEL_PORT ?? 3128);
const vitePort = Number(process.env.BOARD_PORT ?? 5173);
const VITE = `http://localhost:${vitePort}`;
const randomPassword = () => randomBytes(24).toString("base64url");
if (slow !== undefined && !/^\d+$/.test(slow)) { console.error("--slow is a number of milliseconds"); process.exit(2); }

if (!process.env.DATABASE_URL && spawnSync("docker", ["compose", "-f", "compose.dev.yaml", "up", "-d", "--wait"], { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: "inherit" }).status !== 0) process.exit(1);
if (!existsSync(`${web}node_modules`) && spawnSync("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], { cwd: web, stdio: "inherit" }).status !== 0) process.exit(1);

// The board's public origin is Vite's, so the kernel's same-origin check accepts the proxied writes.
// The real module host over the official modules (core/modules, scripts/dev-modules.ts), so Agents, Connections and Hire show what an install shows.
// Nothing connects: credentials resolve to none, so every connection stays not connected unless the seed marks it.
const dev = devApps();
const scratch = mkdtempSync(join(tmpdir(), "ahq-dev-library-"));
// The Library and the module host share one root and cache, as the kernel gives them.
const library = { root: join(scratch, "modules"), fetch: { cacheDir: join(scratch, "cache") } };
// The dev Board composes what the kernel does.
const w = await hostWorld({ parts: { board: boardPart, apps: appsPart, cutover: cutoverPart, code: codePart }, withBoard: { listen: { port: kernelPort, hostname: "127.0.0.1" }, origin: VITE, library }, pins: library, dirs: { official: devModulesDir(), local: APPS_LOCAL }, apps: dev.apps });
// From here every exit, a failed start or Ctrl-C mid-seed included, closes the world and drops its database.
const children: ChildProcess[] = [];
let stopping = false;
const scripted = new AbortController(); // ends the seeded scripted bodies so closing the world can drain
const hang = () => new Promise<never>(() => undefined);
const stop = async (code = 0): Promise<never> => {
  if (stopping) return hang(); // already exiting
  stopping = true;
  for (const c of children) c.kill("SIGTERM");
  scripted.abort();
  await w.close().catch(() => undefined);
  return process.exit(code);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());

async function start() {
  const http = w.core.http;
  if (!http) throw new Error("the board option starts the listener");
  // The fixture's owner has no password: Alex signs up and signs in for real.
  await w.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [w.ownerId]));
  if (typeof (await w.core.identity.signUp(w.ws, owner, "owner")) !== "string") throw new Error("sign-up failed");
  const enrolled = await w.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const signed = await fetch(`${http.url}/api/sign-in`, { method: "POST", headers: { "content-type": "application/json", origin: VITE }, body: JSON.stringify({ ...owner, totp }) });
  if (!signed.ok) throw new Error(`sign-in answered ${signed.status}: ${await signed.text()}`);
  const cookie = signed.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${http.url}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: VITE, cookie }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`${path} answered ${r.status}: ${await r.text()}`);
    return r.json();
  };
  await seedBoard(w, state, post, scripted.signal);
  if (state !== "empty") await dev.deployDash(w, post);
  return { url: http.url, cookie };
}
// A fresh password each run: the fixture owner is local, but a credential in source is still a credential.
const owner = { email: "alex@example.com", name: "Alex", password: randomPassword() };
const { url, cookie } = await start().catch((e: unknown) => (console.error(e), stop(1)));
if (stopping) await hang();

const vite = spawn("bun", ["run", "dev"], { cwd: web, stdio: "inherit", env: { ...process.env, BOARD_PORT: String(vitePort), KERNEL_URL: url, BOARD_COOKIE: cookie, ...(slow ? { BOARD_SLOW_MS: slow } : {}) } });
children.push(vite);
vite.on("exit", (code) => void stop(code ?? 1));
console.log(`board dev (${state}${slow ? `, ${slow} ms` : ""}): ${VITE} (kernel ${url}, signed in as ${owner.email})`);
