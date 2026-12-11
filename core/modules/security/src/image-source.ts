// Where an `image:` finding's fix goes. The scan names the image a container runs; what fixes it depends on how this release gets
// the image, so the answer is code, not a handbook paragraph an engineer rediscovers after merging the wrong file:
//   built    release-core.yml builds it from a Dockerfile in core/ at every release: edit that file, nothing else.
//   pinned   the release names a published digest (core/release-pins.json `images`): the fix is a digest bump there (and where a
//            module's manifest repeats it); `source` says which file builds that image when it is one of ours.
//   retired  nothing this release deploys: no work to file.
//   unknown  not recognised: find what builds it before editing a file.
// test/image-source.test.ts keeps the table whole against core/release-pins.json.
import { imageRepository } from "./settle.ts";

type ImageFix =
  | { kind: "built"; image: string; dockerfile: string; change: string }
  | { kind: "pinned"; image: string; pin: string; source?: string; change: string }
  | { kind: "retired"; why: string }
  | { kind: "unknown"; change: string };

const REGISTRY = /^(?:ghcr\.io\/aiden-hq|docker\.io\/library|docker\.io)\//;
const built = (image: string, dockerfile: string): ImageFix => ({ kind: "built", image, dockerfile, change: `edit ${dockerfile}; the next release rebuilds ${image} from it, so there is no pin to bump` });
// An upstream base image that a Dockerfile of ours derives a release image from: the finding is in
// the published base, so the fix is a base-digest bump. The derived image is rebuilt from it at the next release and its digest
// is injected there; it is never pinned in `images`, where the base pin lives.
const pinnedBase = (image: string, dockerfile: string): ImageFix => ({
  kind: "pinned",
  image,
  pin: `core/release-pins.json images.${image}`,
  change: `bump the digest in core/release-pins.json images.${image} to a published base image that carries the fix; ${dockerfile} derives the release image from that base at the next cut, so there is no derived digest to pin in images.${image}`,
});
const pinned = (image: string, source?: string): ImageFix => ({
  kind: "pinned",
  image,
  pin: `core/release-pins.json images.${image}`,
  ...(source ? { source } : {}),
  change: source
    ? `edit ${source}, publish the rebuilt image, then pin its digest in core/release-pins.json images.${image} (and the module manifest that repeats it); a Dockerfile edit alone changes nothing the host runs`
    : `bump the digest in core/release-pins.json images.${image} to a published image that carries the fix; there is no Dockerfile of ours to edit`,
});

// Repository (registry prefix and tag or digest removed) -> its fix. A repository may be listed under the name the host holds it by.
const KNOWN: [RegExp, (m: RegExpExecArray) => ImageFix][] = [
  [/^aidenhq$/, () => built("aidenhq", "core/Dockerfile")],
  [/^aidenhq-(telegram|whatsapp)-adapter$/, (m) => built(`${m[1]}-adapter`, `core/modules/${m[1]}/adapter/Dockerfile`)],
  [/^aidenhq-gate$/, () => built("gate", "core/modules/apps-platform/gate/Dockerfile")],
  [/^(?:aidenhq-computer|aidenhq\/computer)$/, () => built("computer", "core/image/Dockerfile")],
  [/^monitoring-(prometheus|alertmanager|grafana)$/, (m) => built(`monitoring-${m[1]}`, `core/modules/monitoring/${m[1]}/Dockerfile`)],
  [/^server-manager-ssh$/, () => built("server-manager-ssh", "core/modules/server-manager/service/Dockerfile")],
  [/^primer-server$/, () => built("primer-server", "core/modules/primer/server/Dockerfile")],
  [/^ci-runner$/, () => built("ci-runner", "core/modules/ci/runner/Dockerfile")],
  [/^voice-whisper$/, () => built("voice-whisper", "core/modules/voice/whisper/Dockerfile")],
  [/^primer-db$/, () => built("primer-db", "core/modules/primer/db/Dockerfile")],
  [/^monitoring-(node-exporter|cadvisor|mcp-grafana)$/, (m) => pinned(`monitoring-${m[1]}`, `core/modules/monitoring/${m[1]}/Dockerfile`)],
  [/^pgvector\/pgvector$/, () => pinned("postgres", "core/postgres/Dockerfile")],
  [/^aidenhq-postgres$/, () => built("postgres", "core/postgres/Dockerfile")],
  [/^aidenhq-caddy$/, () => built("caddy", "core/caddy/Dockerfile")],
  [/^caddy$/, () => pinnedBase("caddy", "core/caddy/Dockerfile")],
  [/^cloudflare\/cloudflared$/, () => pinned("cloudflared")],
];

// Images an earlier stack ran that this release does not deploy (its container is gone from the host and no pin names it).
const RETIRED: [RegExp, string][] = [
  [/paperclip/, "Paperclip is retired: this release deploys no Paperclip image, and the old services/paperclip Dockerfile builds nothing it runs"],
  [/^(?:aidenhq\/warehouse-search|aidenhq\/primer-(?:mcp|server)|app-warehouse\/.+)$/, "the warehouse and the old Primer images are not deployed by this release"],
];

/** What fixing a finding on this `image:` target means. Never throws: an unrecognised image says so. */
export function imageFix(target: string): ImageFix {
  const repo = imageRepository(target)?.replace(REGISTRY, "") ?? null;
  if (repo) {
    for (const [re, why] of RETIRED) if (re.test(repo)) return { kind: "retired", why };
    for (const [re, fix] of KNOWN) {
      const m = re.exec(repo);
      if (m) return fix(m);
    }
  }
  return { kind: "unknown", change: "find what builds this image (the release's `docker images` on the host and core/release-pins.json) before editing a Dockerfile; a Dockerfile no release builds changes nothing" };
}

/** The lines a fix task for an `image:` target opens with. */
export function imageNote(target: string, scanned = false): string {
  const f = imageFix(target);
  switch (f.kind) {
    case "built": return `Build source: ${f.dockerfile} (image ${f.image}). ${f.change}.`;
    case "pinned": return `Pinned image ${f.image}${f.source ? ` (built from ${f.source})` : ""}. ${f.change}.`;
    case "retired": return scanned ? `This release deploys no such image (${f.why}), yet the latest scan lists it running: check \`docker ps\` on the host before any work.` : `Not deployed: ${f.why}. Nothing to fix.`;
    case "unknown": return `Build source unknown: ${f.change}.`;
  }
}
