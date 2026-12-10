// The app hostnames on Kubernetes: one stable HTTPRoute per hostname the gate serves (gateTable(): each exposed app's door, the
// hosts apps are shared at, the module door, and My apps), each to the gate's visitor door (gate:3130). A generation change moves the
// gate's own table, never a route. Only a name one label under the instance's app domain is routed (the platform's per-instance
// wildcard certificate covers exactly those), each label at most 63 characters; any other is refused with a reason the owner sees.
// PR previews are not routed here.
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { KubeClient, Obj } from "./client.ts";
import { GATE_PORTS, OWNER, OWNER_LABEL, PART_LABEL, dnsLabel } from "./names.ts";
import { apply } from "./client.ts";
import { owned } from "./pods.ts";

const ROUTES = { [OWNER_LABEL]: OWNER, [PART_LABEL]: "route" };
const HOST_ANNOTATION = "aidenhq.ai/host";
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Why `host` is not routed under `appDomain` (`<handle>.<domain>`), or null. */
export function hostProblem(host: string, appDomain: string): string | null {
  const long = host.split(".").find((l) => l.length > 63);
  if (long !== undefined) return `${host}: the DNS label ${long.slice(0, 20)}… is ${long.length} characters, over the 63 a name allows`;
  if (!host.endsWith(`.${appDomain}`)) return `${host} is outside this instance (apps are served at <name>.${appDomain})`;
  const first = host.slice(0, -appDomain.length - 1);
  if (!LABEL.test(first)) return `${host} is not one name under ${appDomain} (the instance's certificate covers only <name>.${appDomain})`;
  return null;
}

const Routes = z.object({ hosts: z.record(z.string(), z.object({ parent: z.string().optional() }).loose()), my_apps: z.object({ host: z.string() }).loose().optional() }).loose();

/** The gate's hostnames, read from the kernel as the gate reads them (its secret); a preview's host is left out. */
export function gateHosts(o: { kernelUrl: string; secretFile: string; fetch?: typeof fetch }): () => Promise<string[]> {
  return async () => {
    const r = await (o.fetch ?? fetch)(`${o.kernelUrl}/v1/gate/routes`, { headers: { "x-aidenhq-gate": readFileSync(o.secretFile, "utf8").trim() }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`the kernel's gate routes answered ${r.status}`);
    const t = Routes.parse(await r.json());
    return [...Object.entries(t.hosts).flatMap(([h, x]) => (x.parent ? [] : [h.toLowerCase()])), ...(t.my_apps ? [t.my_apps.host.toLowerCase()] : [])];
  };
}

const routeName = (host: string) => dnsLabel(`app-host-${host.split(".")[0] ?? host}`);

/** Every routable hostname gets its route; a route whose hostname is gone is removed. Answers what was refused, and why. */
export async function syncRoutes(k: KubeClient, o: { appDomain: string; parents: unknown[]; hosts: string[]; alert?: (id: string, text: string) => Promise<void> }): Promise<{ routed: string[]; refused: { host: string; why: string }[] }> {
  const refused: { host: string; why: string }[] = [];
  const routed: string[] = [];
  for (const host of [...new Set(o.hosts)].sort()) {
    const why = hostProblem(host, o.appDomain);
    if (why) {
      refused.push({ host, why });
      await o.alert?.(`app-host:${host}`, `The app address ${why}; it is not served.`);
      continue;
    }
    const name = routeName(host);
    const route: Obj = {
      apiVersion: "gateway.networking.k8s.io/v1",
      kind: "HTTPRoute",
      metadata: { name, labels: owned(name, "route", 0), annotations: { [HOST_ANNOTATION]: host } },
      spec: { parentRefs: o.parents, hostnames: [host], rules: [{ backendRefs: [{ name: "gate", port: GATE_PORTS.visitor }] }] },
    };
    const live = await k.get("httproutes", name);
    // Written only when it differs: a stable route is never touched.
    if (!live || JSON.stringify(live.spec) !== JSON.stringify(route.spec)) await apply(k, "httproutes", route);
    routed.push(host);
  }
  for (const r of await k.list("httproutes", ROUTES)) if (!routed.includes(r.metadata.annotations?.[HOST_ANNOTATION] ?? "")) await k.delete("httproutes", r.metadata.name);
  return { routed, refused };
}
