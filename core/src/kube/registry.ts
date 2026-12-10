// An image tag resolved to its registry digest without pulling it (the host has no image store): the registry's own answer to a
// manifest HEAD (Distribution API v2), signing in anonymously when the registry asks for a token. A compose app's pulled service
// then runs exactly that digest, as on a server.
import { z } from "zod";
import { RuntimeFailed } from "../../launcher/runtime.ts";

const ACCEPT = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json", "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"].join(", ");
const Token = z.object({ token: z.string().optional(), access_token: z.string().optional() });

/** `ref` as `registry/repository` and its tag (Docker's defaults: docker.io, `library/` for a bare name, `latest`). */
export function parseRef(ref: string): { name: string; api: string; repo: string; tag: string } {
  const slash = ref.lastIndexOf("/");
  const colon = ref.lastIndexOf(":");
  const [path, tag] = colon > slash ? [ref.slice(0, colon), ref.slice(colon + 1)] : [ref, "latest"];
  const first = path.split("/")[0] ?? "";
  const hosted = path.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost");
  const registry = hosted ? first : "docker.io";
  const rest = hosted ? path.slice(first.length + 1) : path;
  const repo = registry === "docker.io" && !rest.includes("/") ? `library/${rest}` : rest;
  return { name: `${registry}/${repo}`, api: registry === "docker.io" ? "registry-1.docker.io" : registry, repo, tag };
}

export async function registryDigest(ref: string, f: typeof fetch = fetch): Promise<string> {
  if (ref.includes("@sha256:")) return ref;
  const r = parseRef(ref);
  const url = `https://${r.api}/v2/${r.repo}/manifests/${encodeURIComponent(r.tag)}`;
  const head = (auth?: string) => f(url, { method: "HEAD", headers: { accept: ACCEPT, ...(auth ? { authorization: auth } : {}) }, signal: AbortSignal.timeout(30_000) });
  let res = await head();
  if (res.status === 401) {
    // Bearer realm="…",service="…",scope="…": an anonymous token for a public image.
    const challenge = res.headers.get("www-authenticate") ?? "";
    const p = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    if (!/^bearer/i.test(challenge) || !p.realm) throw new RuntimeFailed(`${ref}: the registry asks for a sign-in this host does not have`);
    const q = new URLSearchParams({ ...(p.service ? { service: p.service } : {}), ...(p.scope ? { scope: p.scope } : { scope: `repository:${r.repo}:pull` }) });
    const t = await f(`${p.realm}?${q}`, { signal: AbortSignal.timeout(30_000) });
    if (!t.ok) throw new RuntimeFailed(`${ref}: the registry refused an anonymous token (${t.status})`);
    const tok = Token.parse(await t.json());
    res = await head(`Bearer ${tok.token ?? tok.access_token ?? ""}`);
  }
  const digest = res.headers.get("docker-content-digest") ?? "";
  if (!res.ok || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new RuntimeFailed(`${ref}: the registry answered ${res.status}${res.ok ? " with no digest" : ""}`);
  return `${r.name}@${digest}`;
}
