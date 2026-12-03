import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { createPlatform, type AppsEvent } from "../src/platform.js";

// An opened incident wakes the maintainer's event routine: one `app.incident` event (ids and kind only) for the outbox.
describe("incident event", () => {
  const setup = (event: (e: AppsEvent) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), "incident-"));
    const registryPath = join(dir, "apps.yaml");
    writeFileSync(registryPath, "apps:\n  - { name: notes, repo: example-org/notes, owner: a, description: d }\n");
    return createPlatform(
      { registryPath, modulesRegistryPath: join(dir, "apps.modules.yaml"), appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir: dir }, event },
      { warn: () => {}, info: () => {} },
    );
  };

  it("posts one event per opened incident, without the log-derived detail", async () => {
    const sent: AppsEvent[] = [];
    const p = setup(async (e) => void sent.push(e));
    await p.raise("notes", "unhealthy", "secret detail from logs");
    await p.raise("notes", "unhealthy", "again"); // coalesced into the open one
    expect(sent).toEqual([{ connection: "apps", kind: "app.incident", resource: "notes", id: "incident:1", data: { incident: "unhealthy" } }]);
  });

  it("opens the incident even when handing the event to the outbox fails", async () => {
    const p = setup(async () => { throw new Error("disk full"); });
    await p.raise("notes", "exited", "x");
    expect(p.store.openIncident("notes")?.kind).toBe("exited");
  });
});
