import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { organisationPoints, type OrganisationPoint } from "./organisations.js";
import { setupFlowPoints, type SetupFlowPoint } from "./setup-flows.js";
import { WEEKDAYS, type Weekday } from "./dates.js";
import type { Redirect } from "./signin-route.js";

const SystemSchema = z.object({
  timezone: z.string().default("UTC"),
  /** The days Tomorrow rolls into Today. */
  workdays: z.array(z.enum(WEEKDAYS)).min(1).default(["monday", "tuesday", "wednesday", "thursday", "friday"]),
  paperclip: z.object({ company_id: z.string().uuid() }),
  /** Slack hosts → the ID the desktop app opens them with, so the board's Slack links open the app. */
  slack: z.object({ teams: z.record(z.string().regex(/^[a-z0-9.-]+\.slack\.com$/), z.string().regex(/^[TE][A-Z0-9]+$/)).default({}) }).default({ teams: {} }),
});

export interface Config {
  companyId: string;
  /** The model gateway (kernel/src/gateway): its billed ledger is pulled from `url`; `token` (gateway_board_key) both ways (the kernel's records). */
  gateway?: { url: string; token: string };
  timezone: string;
  workdays: Weekday[];
  /** Slack host → workspace or organization ID (E… on Enterprise Grid), for slack:// links. */
  slackTeams: Record<string, string>;
  dbPath: string;
  staticDir: string;
  logLevel: string;
  /**
   * The board's listener (3121): its https address behind the front door, and phones on the home network, under these host
   * names; signed-in admins only. `url`: the board's https address (BOARD_LAN_URL).
   */
  lan: { port: number; hosts: string[]; url: string };
  /**
   * The listener for the tasks bridge and the runner, with a bearer token: off unless the
   * token file exists.
   */
  internal?: { port: number; hosts: string[]; token: string };
  /**
   * The kernel's backplane (AIDENHQ_KERNEL_URL) and the board's key there (gateway_board_key): every module sign-in, pairing
   * and module board API goes through it; the board holds no module's key and has no network to their services.
   */
  kernel?: { url: string; token: string };
  /** Google's sign-in (its setup flow's connect_url and status_url), through the kernel: off without the kernel or the flow. */
  google?: { url: string; token: string };
  /** The modules' board.signins (config/points/board.json), each through the kernel's /v1/signin/<id>: none without the kernel. */
  signIns: SignInPoint[];
  setupFlows: { flows: (SetupFlowPoint & { token?: string })[] };
  /** Organisations that run internal apps (modules/marketplace.json, compiled with each client's module secret). */
  organisations: OrganisationPoint[];
  /** Where Paperclip keeps its Codex session logs (read-only mount), and the computer launcher for agents in their own computers. */
  sessions?: { dir?: string; launcher?: { url: string; token: string } };
  /** The kernel's admin listener at its front door (AIDENHQ_ADMIN_URL): sign-in, the handoff to the board, admin links. */
  accounts: { adminUrl: string };
}

/** A key file's value, at least 32 characters, else undefined (not configured). */
function keyFile(f: string): string | undefined {
  const k = existsSync(f) ? readFileSync(f, "utf8").trim() : "";
  return k.length >= 32 ? k : undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const system = SystemSchema.parse(parseYaml(readFileSync(env.BOARD_SYSTEM_CONFIG ?? "/config/system.yaml", "utf8")));
  const boardKey = keyFile(env.GATEWAY_BOARD_KEY_FILE ?? "/run/secrets/gateway_board_key");
  const kernel = boardKey ? { url: (env.AIDENHQ_KERNEL_URL ?? "http://10.231.0.1:3130").replace(/\/+$/, ""), token: boardKey } : undefined;
  const points = env.BOARD_POINTS_FILE ?? "/config/points/board.json";
  const flows = setupFlowPoints(points, kernel);
  return {
    companyId: system.paperclip.company_id,
    timezone: system.timezone,
    workdays: system.workdays,
    slackTeams: system.slack.teams,
    dbPath: env.BOARD_DB ?? "/data/board/board.sqlite",
    staticDir: env.BOARD_STATIC_DIR ?? new URL("../web", import.meta.url).pathname,
    logLevel: env.LOG_LEVEL ?? "info",
    lan: lanConfig(env),
    internal: internalConfig(env),
    kernel,
    google: kernel && flows.some((f) => f.module === "google" && f.connect_url === "/google/connect" && f.status_url) ? { url: `${kernel.url}/v1/signin/google`, token: kernel.token } : undefined,
    signIns: signInPoints(points, kernel),
    organisations: organisationPoints(points),
    setupFlows: { flows },
    sessions: sessionsConfig(env),
    gateway: env.AIDENHQ_GATEWAY_URL && boardKey ? { url: env.AIDENHQ_GATEWAY_URL.replace(/\/+$/, ""), token: boardKey } : undefined,
    accounts: accountsConfig(env),
  };
}

function accountsConfig(env: NodeJS.ProcessEnv): Config["accounts"] {
  return { adminUrl: (env.AIDENHQ_ADMIN_URL || "http://localhost:3120").replace(/\/+$/, "") };
}

function sessionsConfig(env: NodeJS.ProcessEnv): Config["sessions"] {
  const dir = env.PAPERCLIP_COMPANIES_DIR && existsSync(env.PAPERCLIP_COMPANIES_DIR) ? env.PAPERCLIP_COMPANIES_DIR : undefined;
  const file = env.COMPUTER_PROGRESS_TOKEN_FILE ?? "/run/secrets/computer_progress_token";
  const launcher = env.AIDENHQ_LAUNCHER_URL && existsSync(file) ? { url: env.AIDENHQ_LAUNCHER_URL.replace(/\/+$/, ""), token: readFileSync(file, "utf8").trim() } : undefined;
  return dir || launcher ? { dir, launcher } : undefined;
}

/**
 * A paste field (a module secret's `setup:`): the board shows the label and help and checks the pattern; the kernel checks again.
 * `address`: a per-company address Connect may show again; `suggest`: that address with `{company}`, prefilled (suggest.ts).
 */
export interface SetupField { secret: string; label: string; pattern: string; help?: string; address?: true; suggest?: string }

/**
 * A board.signins contribution (modules/board/schemas/signins.json), with its base URL (the kernel's /v1/signin/<id>) and the
 * board's key there. `fields`: the per-install values its Connect asks for first.
 */
export interface SignInPoint { id: string; label: string; connect: string; callback: string; mode: "redirect" | "device" | "qr"; disconnect: boolean; phone: boolean; redirect: Redirect; namedHost: boolean; alsoLoopback: boolean; missing: string; stopped: string; fields: SetupField[]; url: string; token: string }

/** The compiled board.signins, each signed in through the kernel's /v1/signin/<id> (which holds the module's key); none without the kernel. */
export function signInPoints(file: string, kernel: { url: string; token: string } | undefined): SignInPoint[] {
  const list: { id: string; module: string; label: string; connect_url: string; callback: string; mode?: "redirect" | "device" | "qr"; disconnect?: boolean; phone?: boolean; redirect?: Redirect; named_host?: boolean; also_loopback?: boolean; missing: string; stopped: string; fields?: SetupField[] }[] = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).signins ?? []) : [];
  return list.flatMap((s) => {
    // Only its own sign-in (the kernel's /v1/signin/<id>) and paths: /<id>/connect, /<id>/callback or one bare /callback.
    if (s.id !== s.module) throw new Error(`board.signins ${s.id}: contributed by ${s.module}; a module's sign-in id is its own name`);
    if (s.id === "google" || s.connect_url !== `/${s.id}/connect` || ![`/${s.id}/callback`, "/callback"].includes(s.callback) || list.filter((x) => x.callback === s.callback).length > 1) throw new Error(`board.signins ${s.id}: its paths must be /${s.id}/connect and /${s.id}/callback (or one module's /callback)`);
    return kernel ? [{ id: s.id, label: s.label, connect: s.connect_url, callback: s.callback, mode: s.mode ?? "redirect", disconnect: Boolean(s.disconnect), phone: s.mode === "qr" && Boolean(s.phone), redirect: s.redirect ?? "loopback", namedHost: Boolean(s.named_host), alsoLoopback: Boolean(s.also_loopback), missing: s.missing, stopped: s.stopped, fields: s.fields ?? [], url: `${kernel.url}/v1/signin/${s.id}`, token: kernel.token }] : [];
  });
}

const hostList = (s: string) => s.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);

function internalConfig(env: NodeJS.ProcessEnv): Config["internal"] {
  const file = env.BOARD_INTERNAL_TOKEN_FILE ?? "/run/secrets/board_internal_token";
  if (!existsSync(file)) return undefined;
  const token = readFileSync(file, "utf8").trim();
  if (token.length < 32) throw new Error(`${file}: token too short`);
  const port = Number(env.BOARD_INTERNAL_PORT ?? 3122);
  const hosts = hostList(env.BOARD_INTERNAL_HOSTS ?? `board:${port},localhost:${port},127.0.0.1:${port}`);
  return { port, hosts, token };
}

export function lanConfig(env: NodeJS.ProcessEnv): Config["lan"] {
  const hosts = hostList(env.BOARD_LAN_HOSTS ?? "aidenhq.local");
  return { port: Number(env.BOARD_LAN_PORT ?? 3121), hosts, url: (env.BOARD_LAN_URL || `http://${hosts[0]}`).replace(/\/+$/, "") };
}
