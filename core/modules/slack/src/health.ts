import type { HostApi } from "@aidenhq/core-sdk";

// The module's one `module.health` row (the fleet's settler reads it as `degraded_modules`). Two kinds of trouble feed it: an agent's own
// app that stopped connecting (src/agents.ts) and a Slack delivery that was not stored, per link, until a later delivery of that link
// commits. In memory: a restarted worker starts clean and says `ok` once.
//
// The kernel closes the module's health incident only on an ok that carries evidence: this process published the trouble itself and
// saw every part of it work again (each stuck app connected, each failed link commit a delivery).
let apps: string[] = [];
let appProblems = new Map<string, string>();
// The apps told stuck and not yet seen connected again, kept across listens (a claim handoff): recovery evidence needs each back.
const owed = new Set<string>();
let outage = false;
// A part of this outage ended without being seen to work again (a link or owed app retired): its ok is bare.
let unproven = false;
const deliveries = new Map<string, string>();

const RECONNECT = /^(waiting for the app's two tokens|Slack didn't accept the bot token \((?:invalid_auth|not_authed|token_revoked|token_expired|account_inactive)\)|Slack didn't name the bot's app \(slack bots\.info: (?:invalid_auth|not_authed|token_revoked|token_expired|account_inactive)\)|slack: apps\.connections\.open: (?:invalid_auth|not_authed|account_inactive|token_revoked|token_expired)|the bot token and the app-level token are from different apps:.*|that app is installed in another Slack workspace.*|that bot is the instance's own bot|that is the instance's own Slack app:.*|that app is already .*'s)$/;
const REINSTALL = /^can't tell whether the two tokens are one app: update and reinstall your Slack app/;

const ownerAction = (): { connection: "slack_app"; action: "reconnect" | "reinstall" } | undefined => {
  const known = apps.map((agent) => appProblems.get(agent) ?? "");
  if (known.some((problem) => RECONNECT.test(problem))) return { connection: "slack_app", action: "reconnect" };
  if (known.some((problem) => REINSTALL.test(problem))) return { connection: "slack_app", action: "reinstall" };
  return undefined;
};

const detail = (): string | undefined => {
  const appDetail = apps.length === 0 ? undefined : apps.length === 1
    ? `the own Slack app of ${apps[0]} stopped connecting${appProblems.get(apps[0] ?? "") ? `: ${appProblems.get(apps[0] ?? "")}` : ""}`
    : `the own Slack apps of ${apps.join(", ")} stopped connecting${apps.some((agent) => appProblems.get(agent)) ? ` (${apps.flatMap((agent) => appProblems.get(agent) ? [`${agent}: ${appProblems.get(agent)}`] : []).join("; ")})` : ""}`;
  const parts = [
    ...(appDetail ? [appDetail] : []),
    ...[...deliveries].map(([link, why]) => `${link}: a Slack delivery was not stored (${why})`),
  ];
  return parts.length ? parts.join("; ").slice(0, 300) : undefined;
};

// Whether the row the fleet sees may differ from the state here (a publish failed): the next change or pass says it again.
let dirty = false;
export const unpublished = (): boolean => dirty;
/** Whether a delivery failure is outstanding: said again each pass, since any listener ending clears the module-wide row. */
export const outstanding = (): boolean => deliveries.size > 0;

// Publications are serialized and each says the state as it is when it is sent, so an older write can never land after a newer one.
let queue: Promise<unknown> = Promise.resolve();
export function publish(ctx: Pick<HostApi, "host">): Promise<void> {
  const run = queue.then(async () => {
    const d = detail();
    const evidence = !d && outage && !owed.size && !unproven;
    const action = d ? ownerAction() : undefined;
    try {
      await ctx.host("module.health", d ? { state: "degraded", detail: d, ...(action ? { owner_action: action } : {}) } : evidence ? { state: "ok", evidence: "every Slack app and delivery that failed works again" } : { state: "ok" });
      dirty = false;
      // An ok still waiting on an owed app keeps the outage open for the ok that follows once the app is back.
      if (d) outage = true;
      else if (!owed.size) [outage, unproven] = [false, false];
    } catch (err) {
      dirty = true;
      throw err;
    }
  });
  queue = run.catch(() => undefined);
  return run;
}

/** The agent apps stuck now and their last recorded proof failures: each stays owed until `appsConnected` sees it back. */
export const setApps = (stuck: string[], problems = new Map<string, string>()): void => {
  apps = stuck;
  appProblems = new Map(stuck.flatMap((agent) => {
    const why = problems.get(agent);
    return why === undefined ? [] : [[agent, why] as const];
  }));
  for (const a of stuck) owed.add(a);
};
export const appsConnected = (agents: string[]): void => void agents.forEach((a) => owed.delete(a));
/** An app taken off the list: no longer owed, and never seen back, so this outage's ok is bare. */
export const appRetired = (agent: string): void => void (owed.delete(agent) && (unproven = true));
/** Whether an app told stuck is still not seen connected again. */
export const appsOwed = (): boolean => owed.size > 0;

/** A delivery of `link` was not stored: the module is degraded with the reason until a delivery of that link commits. */
export async function deliveryFailed(ctx: Pick<HostApi, "host">, link: string, why: string): Promise<void> {
  if (deliveries.get(link) === why && !dirty) return;
  deliveries.set(link, why.slice(0, 120));
  await publish(ctx);
}

/** A delivery of `link` committed: its failure no longer counts. */
export async function deliveryStored(ctx: Pick<HostApi, "host">, link: string): Promise<void> {
  if (deliveries.delete(link) || dirty) await publish(ctx);
}

/** The link is retired (an app taken off the list, sockets no longer wanted): its failure no longer counts, and never proved a recovery. */
export async function deliveryRetired(ctx: Pick<HostApi, "host">, link: string): Promise<void> {
  if (deliveries.delete(link)) unproven = true;
  else if (!dirty) return;
  await publish(ctx);
}

/** Forgets everything (a test's fresh worker). */
export const resetHealth = (): void => {
  deliveries.clear();
  owed.clear();
  appProblems.clear();
  [apps, outage, unproven, dirty] = [[], false, false, false];
};
