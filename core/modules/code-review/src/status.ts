// Keeps the `aidenhq/review` commit status of each head in step with its verdict. A state change (a review recorded, posted or
// failed, a finding answered, a push) announces the head with a module event; this subscriber turns each announced head into
// one `github_commit_status` call effect, only when the verdict's status differs from the last one asked for.
import type { HostApi } from "@aidenhq/core-sdk";
import { gatesAny, readConfig, type Entry } from "./config.ts";
import { statusOf, verdict } from "./rubric.ts";
import { readSetting } from "./settings.ts";
import { factsFor, type Ref, type Tx } from "./state.ts";

const HEAD_CHANGED = "code_review.head_changed";
const CONTEXT = "aidenhq/review";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

export type CallEffect = { position: string; kind: "call"; connection: "github"; tool: "github_commit_status"; args: { repo: string; sha: string; context: string; state: string; description: string } };

/** Tells the status subscriber a head's verdict may have changed; `change` names what changed so each change is one event. */
export async function announce(ctx: HostApi, at: Ref & { head: string }, change: string): Promise<void> {
  await ctx.events.append({ kind: HEAD_CHANGED, sourceId: `${at.repo}#${at.number}@${at.head}:${change}`, body: { resource: at.repo, data: { repo: at.repo, number: at.number, head: at.head } } });
}

/** The PR's current head (the one a finding's answer changes the verdict of). */
export async function headOf(tx: Tx, at: Ref): Promise<string | undefined> {
  const h = (await tx.query("select head from prs where repo = $1 and number = $2", [at.repo, at.number])).rows[0]?.head;
  return typeof h === "string" ? h : undefined;
}

/** The one status call a head's verdict owes now: none when the repo is not gated, nothing is known, or it was already asked for. */
export async function statusCall(tx: Tx, entry: Entry | undefined, at: Ref & { head: string }, position: string): Promise<CallEffect[]> {
  const status = entry && gatesAny(entry) ? statusOf(verdict(await factsFor(tx, entry, at, at.head))) : undefined;
  if (!status) return [];
  const last = (await tx.query("select state, description from statuses where repo = $1 and head = $2", [at.repo, at.head])).rows[0];
  if (last?.state === status.state && last.description === status.description) return [];
  await tx.query("insert into statuses (repo, head, state, description) values ($1, $2, $3, $4) on conflict (repo, head) do update set state = excluded.state, description = excluded.description", [at.repo, at.head, status.state, status.description]);
  return [{ position, kind: "call", connection: "github", tool: "github_commit_status", args: { repo: at.repo, sha: at.head, context: CONTEXT, state: status.state, description: status.description } }];
}

export async function onHeadChanged(input: unknown, ctx: HostApi): Promise<CallEffect[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events : [];
  const cfg = readConfig(await readSetting(ctx, "code_review"));
  return ctx.db.tx(async (tx) => {
    const out: CallEffect[] = [];
    for (const e of events) {
      const position = isMap(e) ? text(e.position) : "";
      const d = isMap(e) && isMap(e.body) && isMap(e.body.data) ? e.body.data : undefined;
      if (!position || !d || typeof d.number !== "number") continue;
      const at = { repo: text(d.repo).toLowerCase(), number: d.number, head: text(d.head) };
      const prior = (await tx.query("select effects from deliveries where position = $1", [position])).rows[0];
      const mine = prior ? [] : await statusCall(tx, cfg.repos.find((r) => r.repo === at.repo), at, position);
      if (prior) out.push(...(Array.isArray(prior.effects) ? prior.effects.filter(isCall) : []));
      else await tx.query("insert into deliveries (position, effects) values ($1, $2)", [position, JSON.stringify(mine)]);
      out.push(...mine);
    }
    return out;
  });
}

export const isCall = (x: unknown): x is CallEffect => isMap(x) && x.kind === "call" && x.tool === "github_commit_status";
