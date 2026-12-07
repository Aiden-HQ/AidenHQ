import { z } from "zod";
import { TaskId, type AttemptRef } from "../kinds/index.ts";
import type { Models } from "../models/index.ts";
import { PolicyRefused, type BilledOpts } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { AttemptCtx } from "../work/index.ts";
import type { Prompts } from "./prompts.ts";
import type { Facts } from "./render.ts";
import type { SkillIndex } from "./skills.ts";

import type { IsolatedRun } from "./pdf.ts";
// What every core tool's handler shares: its environment, its result and the task lookups by number.

export type BilledCall = <T>(ref: AttemptRef, step: string, o: BilledOpts<T>) => Promise<T>;
export type Status = "done" | "cancelled";
// Files the owner's own words as an in-app access request in the apps platform's store; throws when none is loaded.
export type AppRequestPort = (a: { id: string; app: string; email: string; text: string }) => Promise<{ id: string }>;
/** A module's setup steps as a person reads them here (the Board's setup page answer): the address its sign-in returns to, and each way's steps with their text. */
export type SetupGuide = { redirect?: { url: string; via: "callback" | "loopback" } | undefined; flows: { id: string; label: string; steps: { id: string; kind: string; title?: string | undefined; text?: string | undefined; secret?: string | undefined }[] }[] };
export type SetupGuidePort = (module: string) => Promise<SetupGuide | undefined>;
/** One GET of a public web page, refused for a private, local or metadata address (the module host's net policy); no redirect is followed. */
export type PageFetch = (url: URL, o: { timeoutMs: number; maxBytes: number }) => Promise<{ status: number; headers: Record<string, string>; body: Buffer }>;
export type ToolEnv = {
  a: AttemptCtx;
  store: Store;
  models: Models;
  prompts: Prompts;
  skills(): SkillIndex;
  billedCall: BilledCall;
  facts(): Facts;
  now(): Date;
  agentSkills: string[];
  chat: boolean;
  standing: boolean;
  scope: string[] | null;
  taskSince?: Date;
  isolated?: IsolatedRun;
  appRequest?: AppRequestPort;
  setupGuide?: SetupGuidePort;
  fetchPage?: PageFetch;
  // Rebuilt in the same order on every replay, so they count what the journal holds.
  counters: { created: number };
};
// `error` marks the core's own typed error, which is never fenced; anything else a fenced tool returns is.
// `images`: data URLs the model sees after this batch of calls (the Responses `input_image` part).
export type CoreResult = { text: string; error?: true; close?: Status; note?: string; images?: string[] };

export const error = (code: string, why: string): CoreResult => ({ text: `error: ${code}: ${why}`, error: true });
export const ok = (text: string): CoreResult => ({ text });

const TaskRef = z.object({ id: TaskId, number: z.coerce.number(), status: z.string(), parent_id: TaskId.nullable() });
export async function taskByNumber(tx: Tx, ws: string, n: number) {
  const { rows } = await tx.query("select id, number, status, parent_id from core.tasks where workspace_id = $1 and number = $2", [ws, n]);
  return rows[0] ? TaskRef.parse(rows[0]) : undefined;
}
export const refOf = (a: AttemptCtx): AttemptRef => ({ ws: a.ws, agent: a.agent, task: a.task, attempt: a.attempt, fence: a.fence, authority: a.authority });
// Thrown inside a local step when the attempt lost its task: the run ends as superseded, and nothing acts.
export const stale = () => new PolicyRefused("stale_authority", "this attempt no longer holds the task");
export const Num = z.number().int().positive();
