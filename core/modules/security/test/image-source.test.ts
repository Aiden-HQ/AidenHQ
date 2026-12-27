import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { imageFix, imageNote } from "../src/image-source.ts";

const root = join(import.meta.dir, "../../../..");
const pins = JSON.parse(readFileSync(join(root, "core/release-pins.json"), "utf8")) as { images: Record<string, string> };

test("every image the release pins has a fix path naming its pin, and a Dockerfile of ours it names exists", () => {
  for (const [key, ref] of Object.entries(pins.images)) {
    // Caddy is rebuilt from source in core/caddy/Dockerfile at every release: the upstream pin is only the fallback, never
    // the fix, so a finding on it points at the Dockerfile.
    if (key === "caddy") {
      expect(imageFix(`image:${ref}`)).toMatchObject({ kind: "built", image: "caddy", dockerfile: "core/caddy/Dockerfile" });
      continue;
    }
    const f = imageFix(`image:${ref}`);
    expect(f).toMatchObject({ kind: "pinned", image: key, pin: `core/release-pins.json images.${key}` });
    if (f.kind === "pinned" && f.source) expect(() => readFileSync(join(root, f.source as string))).not.toThrow();
  }
});

test("the release-built images name the Dockerfile that builds them, and it exists", () => {
  const refs = ["aidenhq", "aidenhq-telegram-adapter", "aidenhq-whatsapp-adapter", "aidenhq-gate", "aidenhq-computer", "monitoring-prometheus", "monitoring-grafana", "server-manager-ssh", "primer-server", "ci-runner", "voice-whisper", "primer-db", "aidenhq-postgres", "aidenhq-caddy"];
  for (const r of refs) {
    const f = imageFix(`image:ghcr.io/aiden-hq/${r}@sha256:${"a".repeat(64)}`);
    expect(f.kind).toBe("built");
    if (f.kind === "built") expect(() => readFileSync(join(root, f.dockerfile))).not.toThrow();
  }
  expect(imageFix("image:aidenhq/computer:2109e5f86dcb")).toMatchObject({ kind: "built", dockerfile: "core/image/Dockerfile" });
});

test("an upstream Caddy finding and the release-built Caddy image both point at the source build", () => {
  // Upstream Caddy is no longer a base of the release image: core/caddy/Dockerfile builds Caddy from source, so whichever
  // Caddy image a host reports, the fix edits that Dockerfile and the next release rebuilds aidenhq-caddy from it.
  const upstream = imageFix("image:docker.io/library/caddy@sha256:" + "d".repeat(64));
  expect(upstream).toMatchObject({ kind: "built", image: "caddy", dockerfile: "core/caddy/Dockerfile" });
  expect(upstream).not.toHaveProperty("pin");
  if (upstream.kind === "built") {
    expect(upstream.change).toContain("core/caddy/Dockerfile");
    expect(upstream.change).not.toContain("release-pins.json");
  }
  const derived = imageFix("image:ghcr.io/aiden-hq/aidenhq-caddy@sha256:" + "e".repeat(64));
  expect(derived).toMatchObject({ kind: "built", image: "caddy", dockerfile: "core/caddy/Dockerfile" });
});

test("a retired or unrecognised image says so, and its note never sends an engineer to a file nothing builds", () => {
  expect(imageFix("image:aidenhq/paperclip:local")).toMatchObject({ kind: "retired" });
  expect(imageFix("image:ghcr.io/paperclipai/paperclip:2026.1117.0@sha256:bdf38d10544dc6c831e16dc027f23ad586353ef3be1a1b2c6979e63b956aceb1")).toMatchObject({ kind: "retired" });
  expect(imageNote("image:aidenhq/paperclip:local")).toContain("docker ps");
  expect(imageFix("image:aidenhq/apps-mcp:local")).toMatchObject({ kind: "unknown" });
  expect(imageNote("image:sha256:" + "b".repeat(64))).toContain("Build source unknown");
  expect(imageNote("image:ghcr.io/aiden-hq/monitoring-node-exporter@sha256:" + "c".repeat(64))).toContain("a Dockerfile edit alone changes nothing the host runs");
});
