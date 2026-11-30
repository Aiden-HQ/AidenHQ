// A local module's app images (source: instance) build in a build box from the exact instance commit, never on the host's
// daemon: the kernel builds each one (POST /v1/builds/app, kernel/src/local-images.ts ensureContextImage) and answers its tag.
export type LocalAppBuild = { app: string; service: string; context: string; dockerfile: string; commit: string };

/** The kernel's build of one instance app service, with this module's own token; a build may take its box's 30 minutes. */
export function kernelBuilder(kernelUrl: string, key: string, fetchImpl: typeof fetch = fetch) {
  return async (b: LocalAppBuild): Promise<string> => {
    const res = await fetchImpl(`${kernelUrl}/v1/builds/app`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify(b), signal: AbortSignal.timeout(40 * 60_000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${b.app}: ${b.service} didn't build in the build box: ${text.slice(0, 300)}`);
    const image = (JSON.parse(text) as { image?: unknown }).image;
    if (typeof image !== "string" || !/^aidenhq-local\/[a-z0-9][a-z0-9-]*:[0-9a-f]{16}$/.test(image)) throw new Error(`${b.app}: the kernel answered no build-box image`);
    return image;
  };
}
