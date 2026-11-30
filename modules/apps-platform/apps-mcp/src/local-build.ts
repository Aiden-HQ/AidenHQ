// A local module's app images (source: instance) build in the build box from the exact instance commit, never on the host's
// daemon (instance code never builds on the host). The box and its loader are the kernel's (the contained-builds change:
// kernel/src/local-images.ts); until it reaches this service, an instance app with a build is refused here, never built on the host.
export type LocalAppBuild = { app: string; service: string; context: string; dockerfile: string; commit: string };

/** The image tag the box built and loaded for one service of an instance app. Not yet available: refuses. */
export async function buildLocalImage(b: LocalAppBuild): Promise<string> {
  throw new Error(`${b.app}: ${b.service} builds from the instance repo, which runs only in the build box, and this host can't build there yet: use a pinned image (image@sha256:…) for now`);
}
