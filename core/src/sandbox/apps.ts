import { z } from "zod";
import { AppResponse, AppRun, type AppPort, type AppSpec, AppStatus, appRunId } from "../../launcher/protocol.ts";

// The launcher's implementation of the apps platform's deploy port, over its control API.
export function launcherApps(o: { url: string; key: string }): AppPort {
  const call = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    const r = await fetch(`${o.url}${path}`, { ...init, headers: { authorization: `Bearer ${o.key}`, "content-type": "application/json" }, signal: AbortSignal.timeout(15 * 60_000) });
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
    async run(name, gen, script, timeoutMs) {
      const r = await call(`/runs/${appRunId(name)}/exec`, { method: "POST", body: JSON.stringify({ gen, script, timeoutMs }) });
      if (r === undefined) throw new Error(`app ${name} has no run to exec in`);
      return AppRun.parse(r);
    },
    async request(name, gen, request) {
      const r = await call(`/runs/${appRunId(name)}/request`, { method: "POST", body: JSON.stringify({ gen, request }) });
      if (r === undefined) throw new Error(`app ${name} has no run to send to`);
      return AppResponse.parse(r);
    },
    async logs(name) {
      const r = await call(`/runs/${appRunId(name)}/logs`);
      return r === undefined ? "" : z.object({ log: z.string() }).parse(r).log;
    },
  };
}
