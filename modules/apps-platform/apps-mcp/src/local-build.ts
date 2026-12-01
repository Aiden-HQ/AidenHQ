// A local module's app images (source: instance) build in a build box from the exact instance commit, never on the host's
// daemon: the kernel builds each one (POST /v1/builds/app, kernel/src/local-images.ts ensureContextImage) and answers its tag.
import { spawn } from "node:child_process";
import http from "node:http";

export type LocalAppBuild = { app: string; service: string; context: string; dockerfile: string; commit: string };
type Post = (url: string, key: string, body: string) => Promise<{ status: number; text: string }>;

/**
 * One POST that waits as long as a build may (a queued box, then its 30 minutes): node:http with only this deadline, since
 * fetch's own five-minute wait for response headers would give up on a build the kernel is still running.
 */
const post: Post = (url, key, body) => send("POST", url, key, "application/json", body);
const send = (method: string, url: string, key: string, type: string, body: string | Buffer | NodeJS.ReadableStream) => new Promise<{ status: number; text: string }>((done, failed) => {
  const req = http.request(url, { method, headers: { "content-type": type, authorization: `Bearer ${key}`, ...(typeof body === "string" || Buffer.isBuffer(body) ? { "content-length": Buffer.byteLength(body) } : {}) }, timeout: 95 * 60_000 }, (res) => {
    let text = "";
    res.setEncoding("utf8").on("data", (c) => (text += c)).on("end", () => done({ status: res.statusCode ?? 0, text })).on("error", failed);
  });
  req.on("timeout", () => req.destroy(new Error("the kernel's build didn't answer in 95 minutes")));
  req.on("error", failed);
  if (typeof body === "string" || Buffer.isBuffer(body)) req.end(body);
  else body.on("error", (e) => req.destroy(e as Error)).pipe(req);
});

/** The kernel's build of one instance app service, with this module's own token. */
export function kernelBuilder(kernelUrl: string, key: string, send: Post = post) {
  return async (b: LocalAppBuild): Promise<string> => {
    const r = await send(`${kernelUrl}/v1/builds/app`, key, JSON.stringify(b));
    // 400 and 422 are this commit's (not its app's build, or its build failed); anything else is the host's: tried again.
    if (r.status === 400 || r.status === 422) throw Object.assign(new Error(`${b.app}: ${b.service} didn't build in the build box: ${r.text.slice(0, 300)}`), { commit: true });
    if (r.status < 200 || r.status >= 300) throw new Error(`${b.app}: ${b.service} couldn't be built now (the kernel answered ${r.status}): ${r.text.slice(0, 300)}`);
    const image = (JSON.parse(r.text) as { image?: unknown }).image;
    if (typeof image !== "string" || !/^aidenhq-local\/[a-z0-9][a-z0-9-]*:[0-9a-f]{16}$/.test(image)) throw new Error(`${b.app}: the kernel answered no build-box image`);
    return image;
  };
}

/**
 * Hosted (AIDENHQ_RUNTIME=kubernetes): every app's built service, sent to the kernel as its context folder (a gzip tar of the
 * checkout's folder, which the platform owns) and built by Cloud Build (PUT /v1/builds/context); answers `<repo>@sha256:…`.
 */
export function contextBuilder(kernelUrl: string, key: string) {
  return async (b: { app: string; service: string; dir: string }): Promise<string> => {
    const tar = spawn("tar", ["-czf", "-", "-C", b.dir, "."], { stdio: ["ignore", "pipe", "ignore"] });
    const r = await send("PUT", `${kernelUrl}/v1/builds/context?${new URLSearchParams({ app: b.app, service: b.service })}`, key, "application/gzip", tar.stdout!);
    if (r.status === 400 || r.status === 413 || r.status === 422) throw Object.assign(new Error(`${b.app}: ${b.service} didn't build: ${r.text.slice(0, 300)}`), { commit: true });
    if (r.status < 200 || r.status >= 300) throw new Error(`${b.app}: ${b.service} couldn't be built now (the kernel answered ${r.status}): ${r.text.slice(0, 300)}`);
    const image = (JSON.parse(r.text) as { image?: unknown }).image;
    if (typeof image !== "string" || !/^[a-z0-9.-]+(:\d+)?\/[^@\s]+@sha256:[0-9a-f]{64}$/.test(image)) throw new Error(`${b.app}: the kernel answered no image by digest`);
    return image;
  };
}
