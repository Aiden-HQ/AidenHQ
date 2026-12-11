// The updater's durable state on Kubernetes: one ConfigMap (`aidenhq-updater`) instead of state.json, alerts.json and retries.json,
// plus what only the host keeps (holds, `offboarded`, the last settings push, the apply generation). One host replica with
// `Recreate` is the single writer (it stands in for flock); every write carries the ConfigMap's resourceVersion, so a write that
// raced another (an older pod still terminating) fails instead of overwriting it.
import { z } from "zod";
import { NIGHT_RETRIES, RETRY_BACKOFF_MS, Retries, UpdaterState, Refused, Alert, type Incident, type StateStore, Config, type ConfigResult } from "../updater/index.ts";
import { Conflict, type KubeClient, type Obj } from "./client.ts";
import { OWNER, OWNER_LABEL, STATE_CONFIGMAP } from "./names.ts";

/** The format of this ConfigMap's keys. A host image that reads a higher one is older than the state: it stops, acting on nothing. */
export const STORE_FORMAT = 1;

const Hold = z.object({ rev: z.number().int(), reason: z.string(), at: z.string() });
export const Holds = z.object({ operator: Hold.optional(), upgrade: Hold.optional() });
export type Holds = z.infer<typeof Holds>;
type HoldOwner = keyof Holds;

/** What the host alone keeps: the next hold revision, offboarding, the owner's last settings push and its result, the apply generation. */
const HostRecord = z.object({
  rev: z.number().int().default(0),
  offboarded: z.string().nullable().default(null),
  config: Config.nullable().default(null),
  lastConfig: z.object({ revision: z.string(), state: z.enum(["applied", "failed"]), detail: z.string().optional() }).nullable().default(null),
  gen: z.number().int().default(0),
  /** The generation the last apply reached and whether every object rolled out: `/release` reads it. */
  applied: z.object({ gen: z.number().int(), release: z.string(), ok: z.boolean(), why: z.string().optional() }).nullable().default(null),
  /** What a pause stopped, so resume starts the same set again. */
  paused: z.array(z.string()).default([]),
  /** The platform's settings were seeded (once: an owner's later edit is never seeded over). */
  seeded: z.boolean().default(false),
  /** The install's workspace id, once Postgres has it (an adapter's container names it). */
  workspace: z.string().nullable().default(null),
  /** A user name's `uid:gid` in an app image, by `<digest>/<user>`: the lookup pod runs once per image. */
  ids: z.record(z.string(), z.string()).default({}),
});
type HostRecord = z.infer<typeof HostRecord>;

const KEYS = { state: "state.json", alerts: "alerts.json", retries: "retries.json", holds: "holds.json", host: "host.json", format: "format" } as const;

export type KubeStore = StateStore & {
  holds(): Promise<Holds>;
  /** Sets `owner`'s hold (or keeps the one set) and returns its revision. */
  hold(owner: HoldOwner, reason: string): Promise<number>;
  /** Clears `owner`'s hold only when `revision` is the one it holds: a stale clear is Refused. */
  unhold(owner: HoldOwner, revision: number): Promise<void>;
  host(): Promise<HostRecord>;
  setHost(fn: (h: HostRecord) => HostRecord): Promise<HostRecord>;
};

export function configMapStore(k: KubeClient, now: () => Date = () => new Date()): KubeStore {
  const read = async (): Promise<Obj | null> => {
    const cm = await k.get("configmaps", STATE_CONFIGMAP);
    const format = cm?.data?.[KEYS.format];
    if (format !== undefined && Number(format) !== STORE_FORMAT) throw new Error(`the updater state is format ${format}, this host reads ${STORE_FORMAT}: a newer host wrote it, so this one acts on nothing`);
    return cm;
  };
  const field = <T>(cm: Obj | null, name: string, schema: z.ZodType<T>, empty: T): T => {
    const text = cm?.data?.[name];
    if (text === undefined) return empty;
    const p = schema.safeParse(JSON.parse(text));
    if (!p.success) throw new Error(`${STATE_CONFIGMAP}/${name} is not valid: ${p.error.issues[0]?.message ?? "unknown shape"}`);
    return p.data;
  };
  // One write at a time from this process; a resourceVersion conflict (another writer) re-reads and tries again.
  let chain: Promise<unknown> = Promise.resolve();
  const mutate = <T>(fn: (data: Record<string, string>) => T): Promise<T> => {
    const run = async () => {
      for (let i = 0; ; i++) {
        const cm = await read();
        const data = { ...(cm?.data ?? {}) };
        const out = fn(data);
        data[KEYS.format] = String(STORE_FORMAT);
        try {
          if (cm) await k.replace("configmaps", { ...cm, data });
          else await k.create("configmaps", { apiVersion: "v1", kind: "ConfigMap", metadata: { name: STATE_CONFIGMAP, labels: { [OWNER_LABEL]: OWNER } }, data });
          return out;
        } catch (e) {
          if (!(e instanceof Conflict) || i >= 4) throw e;
        }
      }
    };
    const p = chain.then(run, run);
    chain = p.then(() => undefined, () => undefined);
    return p;
  };
  const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
  const parsed = (d: Record<string, string>, name: string, empty: unknown) => {
    const text = d[name];
    return text === undefined ? empty : JSON.parse(text);
  };
  const alertsOf = (d: Record<string, string>) => z.array(Alert).parse(parsed(d, KEYS.alerts, []));
  const retriesOf = (d: Record<string, string>) => Retries.parse(parsed(d, KEYS.retries, {}));
  const hostOf = (d: Record<string, string>) => HostRecord.parse(parsed(d, KEYS.host, {}));
  const holdsOf = (d: Record<string, string>) => Holds.parse(parsed(d, KEYS.holds, {}));

  return {
    read: async () => field<UpdaterState | null>(await read(), KEYS.state, UpdaterState, null),
    write: (s) => mutate((d) => void (d[KEYS.state] = json(s))),
    alerts: async () => field(await read(), KEYS.alerts, z.array(Alert), []),
    alert: (id, text, kind, incident?: Incident) =>
      mutate((d) => {
        const list = alertsOf(d);
        if (list.some((a) => a.id === id)) return;
        list.push({ id, text, at: now().toISOString(), ...(kind === "info" || kind === "resolved" ? { kind } : {}), ...(incident ? { cause: incident.cause, episode: incident.episode, ...(incident.severity ? { severity: incident.severity } : {}) } : {}) });
        d[KEYS.alerts] = json(list);
      }),
    ack: (ids) => mutate((d) => void (d[KEYS.alerts] = json(alertsOf(d).map((a) => (ids.includes(a.id) ? { ...a, acked: true } : a))))),
    retries: async () => field(await read(), KEYS.retries, Retries, {}),
    retryFailed: (release, at) =>
      mutate((d) => {
        const all = retriesOf(d);
        if (all[release]?.at === at.toISOString()) return;
        const attempts = Math.min((all[release]?.attempts ?? -1) + 1, NIGHT_RETRIES);
        all[release] = { attempts, at: at.toISOString(), after: new Date(at.getTime() + RETRY_BACKOFF_MS).toISOString() };
        d[KEYS.retries] = json(all);
      }),
    retryDefer: (release, at) =>
      mutate((d) => {
        const all = retriesOf(d);
        const seen = all[release];
        if (!seen || seen.at === at.toISOString()) return;
        all[release] = { ...seen, at: at.toISOString(), after: new Date(at.getTime() + RETRY_BACKOFF_MS).toISOString() };
        d[KEYS.retries] = json(all);
      }),
    retryClear: (release) =>
      mutate((d) => {
        const all = retriesOf(d);
        delete all[release];
        d[KEYS.retries] = json(all);
      }),
    holds: async () => field(await read(), KEYS.holds, Holds, {}),
    hold: (owner, reason) =>
      mutate((d) => {
        const holds = holdsOf(d);
        const had = holds[owner];
        if (had) return had.rev;
        const h = hostOf(d);
        const rev = h.rev + 1;
        holds[owner] = { rev, reason, at: now().toISOString() };
        d[KEYS.holds] = json(holds);
        d[KEYS.host] = json({ ...h, rev });
        return rev;
      }),
    unhold: async (owner, revision) => {
      const stale = await mutate((d) => {
        const holds = holdsOf(d);
        const had = holds[owner];
        if (!had) return null;
        if (had.rev !== revision) return `the ${owner} hold is revision ${had.rev}, not ${revision}`;
        delete holds[owner];
        d[KEYS.holds] = json(holds);
        return null;
      });
      if (stale) throw new Refused(stale);
    },
    host: async () => field(await read(), KEYS.host, HostRecord, HostRecord.parse({})),
    setHost: (fn) =>
      mutate((d) => {
        const next = HostRecord.parse(fn(hostOf(d)));
        d[KEYS.host] = json(next);
        return next;
      }),
  };
}

/** The last settings push and its result, kept across a host restart (createApi's `lastConfig`). */
export const configMemory = (s: KubeStore) => ({
  read: async (): Promise<ConfigResult | null> => {
    const r = (await s.host()).lastConfig;
    return r ? { revision: r.revision, state: r.state, ...(r.detail !== undefined ? { detail: r.detail } : {}) } : null;
  },
  write: async (r: ConfigResult) => void (await s.setHost((h) => ({ ...h, lastConfig: r }))),
});
