import { z } from "zod";
import { APP_REQUEST_MAX, AppRequestRefused, AppResponse, AppRun, type AppPort, type AppSpec, AppStats, AppStatus, appRunId } from "../../launcher/protocol.ts";

// The launcher's implementation of the apps platform's deploy port, over its control API.
// `key`: read on every call, so a launcher restarted with a new control key is reached without a kernel restart.
export function launcherApps(o: { url: string; key(): string }): AppPort {
  const base = o.url.replace(/\/$/, "");
  const call = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    const r = await fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${o.key()}`, "content-type": "application/json" }, signal: AbortSignal.timeout(15 * 60_000) });
    if (r.status === 404) return undefined;
    if (!r.ok) throw new Error(`the launcher refused ${init.method ?? "GET"} ${path} (${r.status}): ${(await r.text()).slice(0, 500)}`);
    return r.json();
  };
  const status = async (name: string) => {
    const s = await call(`/runs/${appRunId(name)}/app`);
    return s === undefined ? null : AppStatus.parse(s);
  };
  return {
    async start(name: string, gen: number, spec: AppSpec) {
      await call(`/runs/${appRunId(name)}`, { method: "PUT", body: JSON.stringify({ gen, spec: { kind: "app", ...spec } }) });
      const s = await status(name);
      if (!s) throw new Error(`app ${name} is gone right after its start`);
      if (s.gen !== gen) throw new Error(`app ${name} is at generation ${s.gen}, not ${gen}`);
      return s;
    },
    async stop(name, gen, { remove = false } = {}) {
      await call(`/runs/${appRunId(name)}?gen=${gen}${remove ? "&purge=1" : ""}`, { method: "DELETE" });
    },
    status,
    async pull(ref) {
      return z.object({ image: z.string() }).parse(await call("/app-pulls", { method: "POST", body: JSON.stringify({ ref }) })).image;
    },
    async run(name, gen, script, timeoutMs) {
      const r = await call(`/runs/${appRunId(name)}/exec`, { method: "POST", body: JSON.stringify({ gen, script, timeoutMs }) });
      if (r === undefined) throw new Error(`app ${name} has no run to exec in`);
      return AppRun.parse(r);
    },
    async request(name, gen, request, { timeoutMs = 5 * 60_000 } = {}) {
      const body = JSON.stringify({ gen, request, timeoutMs: Math.min(Math.ceil(timeoutMs), 10 * 60_000) });
      if (timeoutMs <= 0) throw new AppRequestRefused("the call's time ran out before it was sent");
      if (Buffer.byteLength(body) > APP_REQUEST_MAX) throw new AppRequestRefused(`the request is over ${APP_REQUEST_MAX} bytes`);
      // Ends with the caller's own call: the launcher sends nothing once this connection is gone.
      const r = await fetch(`${base}/runs/${appRunId(name)}/request`, { method: "POST", body, headers: { authorization: `Bearer ${o.key()}`, "content-type": "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
      // Refused before sending (no such run, another generation, a bad request): the app never saw it.
      if ([400, 404, 408, 409].includes(r.status)) throw new AppRequestRefused(`the launcher didn't send it (${r.status}): ${(await r.text()).slice(0, 500)}`);
      if (!r.ok) throw new Error(`the launcher's request to ${name} failed (${r.status}): ${(await r.text()).slice(0, 500)}`);
      return AppResponse.parse(await r.json());
    },
    async release(name, gen) {
      if (gen > 1) await call(`/runs/${appRunId(name)}?gen=${gen - 1}&remove=1`, { method: "DELETE" });
    },
    async restore(name, gen, from) {
      const s = await call(`/runs/${appRunId(name)}/restore`, { method: "POST", body: JSON.stringify({ gen, from }) });
      if (s === undefined) throw new Error(`app ${name} has no run to restore`);
      return AppStatus.parse(s);
    },
    async stats() {
      return z.record(z.string(), AppStats).parse((await call("/apps/stats")) ?? {});
    },
    async logs(name, { service, tail, since } = {}) {
      const q = new URLSearchParams({ ...(service ? { service } : {}), ...(tail ? { tail: String(tail) } : {}), ...(since ? { since: String(since) } : {}) }).toString();
      const r = await call(`/runs/${appRunId(name)}/logs${q ? `?${q}` : ""}`);
      return r === undefined ? "" : z.object({ log: z.string() }).parse(r).log;
    },
  };
}
