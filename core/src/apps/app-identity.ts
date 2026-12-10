import { generateKeyPairSync, sign } from "node:crypto";
import { AppRequestRefused, type AppPort } from "../../launcher/protocol.ts";

// The identity gate (ported from the apps platform's app_check): an app's own door must refuse a request with a forged identity or
// none. Plain HTTP from the deployer to one exact generation (`AppPort.request`), no browser, so it runs on every install. A deploy's
// route waits on it, and app_check reads it.

/** One request of the gate. `label`: what findings call the request when its path must not be quoted (a health url's path can carry a token). */
export type IdentityProbe = { method: "GET" | "HEAD"; path: string; forged: boolean; label?: string };
type IdentityFinding = { hard: boolean; what: string; verdict?: "open" | "errored" | "unconfirmed" };
/** `open`: it served a request without a valid identity, so its image is never routed again. */
type IdentityResult = { ok: boolean; path: string; findings: IdentityFinding[]; open: boolean };

/** The gate's finding, word for word in app_check's result. */
export const NO_SIGN_IN = "the app answers without the platform's sign-in: keep the starter's identity check (aidenhq-identity protect) in server.mjs";
// What the identity middleware answers when it refuses. 503 is absent: it answers that when it can't read its keys, which proves
// nothing about whether the app checks identity at all.
const REFUSED = new Set([401, 403]);
const UNCONFIRMED = "couldn't confirm the app refuses requests without the platform's sign-in";
const PROBE_MS = 5_000;

/**
 * The gate's requests: `/`, every declared agent API prefix and HEAD on its health path (the one path every HTTP app serves without an
 * identity on GET), each with a forged identity and with none. None for an app that serves no HTTP people or agents reach.
 */
export function identityProbes(o: { expose: boolean; api_paths: string[]; health_path: string | null }): IdentityProbe[] {
  if (!o.expose && !o.health_path && !o.api_paths.length) return [];
  const reqs: { method: "GET" | "HEAD"; path: string; label?: string }[] = [{ method: "GET", path: "/" }];
  for (const api of o.api_paths) reqs.push({ method: "GET", path: api });
  if (o.health_path) reqs.push({ method: "HEAD", path: o.health_path.split("?")[0] ?? o.health_path, label: "the health path" });
  const unique = reqs.filter((r, i) => !(r.method === "GET" && r.path === o.health_path) && reqs.findIndex((x) => x.method === r.method && x.path === r.path) === i);
  return unique.flatMap((r) => [{ ...r, forged: true }, { ...r, forged: false }]);
}

/**
 * The answers (status 0: none) → the gate's result. An answer under 400 served the request without a valid identity; a request with
 * no answer is inconclusive; and at least one request must have been refused by the middleware, else nothing shows the app checks
 * identity at all.
 */
export function judgeIdentity(answers: { probe: IdentityProbe; status: number }[]): IdentityResult {
  const shown = (p: IdentityProbe) => p.label ?? p.path;
  const path = [...new Set(answers.map((a) => shown(a.probe)))].join(" ") || "*";
  const say = (a: { probe: IdentityProbe; status: number }) => `${a.probe.method} ${shown(a.probe)} with ${a.probe.forged ? "a forged identity" : "no identity"} answered ${a.status}`;
  const result = (f: IdentityFinding | undefined): IdentityResult => ({ ok: !f, path, findings: f ? [f] : [], open: f?.verdict === "open" });
  if (!answers.length) return { ok: true, path: "*", open: false, findings: [{ hard: false, what: "not probed: the app isn't exposed and has no health path or agent API, so it serves no HTTP" }] };
  const served = answers.filter((a) => a.status > 0 && a.status < 400);
  if (served.length) return result({ hard: true, verdict: "open", what: `${NO_SIGN_IN} (${served.slice(0, 2).map(say).join("; ")})` });
  const silent = answers.find((a) => !a.status);
  if (silent) return result({ hard: true, verdict: "unconfirmed", what: `${UNCONFIRMED}: ${silent.probe.method} ${shown(silent.probe)} got no answer` });
  if (!answers.some((a) => REFUSED.has(a.status))) return result({ hard: true, verdict: "errored", what: `${UNCONFIRMED}: every request without a valid identity errored (${answers.slice(0, 2).map(say).join("; ")})` });
  return result(undefined);
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const kidOf = (token: string) => {
  try {
    const head: unknown = JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString());
    return typeof head === "object" && head !== null && "kid" in head && typeof head.kid === "string" ? head.kid : "aidenhq-forged-probe";
  } catch {
    // ignore: without a real token's header the forgery names a kid of its own
    return "aidenhq-forged-probe";
  }
};
/** A token for the app that is well formed in every way (the platform's own kid, fresh times, an agent subject) but signed by a
 * throwaway key: only a signature check refuses it. */
export function forgedIdentity(app: string, real: string): string {
  const iat = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "EdDSA", kid: kidOf(real), typ: "JWT" })}.${b64({ iss: "aidenhq-apps", aud: app, sub: "agent:deploy-check", kind: "agent", email: "", name: "deploy-check", role: "admin", idp: "aidenhq-apps", iat, exp: iat + 300 })}`;
  return `${body}.${sign(null, Buffer.from(body), generateKeyPairSync("ed25519").privateKey).toString("base64url")}`;
}

/** The gate on generation `gen` of `name`, each request bounded, all of them by `until` (ms since epoch). */
export async function probeIdentity(o: { port: Pick<AppPort, "request">; name: string; gen: number; probes: IdentityProbe[]; forged: string; until: number }): Promise<IdentityResult> {
  const answers: { probe: IdentityProbe; status: number }[] = [];
  for (const probe of o.probes) {
    const left = Math.min(PROBE_MS, o.until - Date.now());
    let status = 0;
    if (left > 0) {
      try {
        status = (await o.port.request(o.name, o.gen, { method: probe.method, path: probe.path, headers: probe.forged ? { "x-aidenhq-identity": o.forged } : {} }, { timeoutMs: left })).status;
      } catch (e) {
        // ignore: no answer (the generation is gone, or it didn't answer in time) is an inconclusive probe, judged below
        if (!(e instanceof AppRequestRefused) && !(e instanceof Error)) throw e;
      }
    }
    answers.push({ probe, status });
  }
  return judgeIdentity(answers);
}
