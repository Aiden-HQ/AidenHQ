import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { carryServices, exec, serviceLine, servicePlans, type CoreManifest } from "../../src/updater/index.ts";
import { manifest } from "./world.ts";

const pins = JSON.parse(readFileSync(new URL("../../release-pins.json", import.meta.url), "utf8")) as { images: Record<string, string>; foreign: CoreManifest["foreign"] };
const release = manifest({ images: { ...manifest().images, ...pins.images }, foreign: pins.foreign });
const KEYS = ["primer_db_password", "primer_connector_token"];
const facts = (dirs: string[], vault: string[]) => ({ dataHas: (rel: string) => dirs.includes(rel), vaultNames: vault });

test("legacy's self-hosted Primer carries its database, its documents and the two keys they were made with", () => {
  const plans = servicePlans(release, facts(["modules/primer/db", "modules/primer/blobs"], [...KEYS, "openrouter_key"]));
  expect(plans).toEqual([
    {
      module: "primer",
      volumes: [
        { from: "modules/primer/blobs", volume: "aidenhq_primer-blobs", owner: "1000:1000" },
        { from: "modules/primer/db", volume: "aidenhq_primer-db", owner: "999:999" },
      ],
      secrets: KEYS,
      not: [],
    },
  ]);
  expect(plans.map(serviceLine)).toEqual(["primer (services): carries its data (modules/primer/blobs, modules/primer/db) into its volumes; vault files primer_db_password, primer_connector_token"]);
  // Legacy never ran it: nothing to carry, and no line.
  expect(servicePlans(release, facts([], ["openrouter_key"]))).toEqual([]);
  // A database whose password is gone would only look carried: it is named, and Primer starts empty.
  const lost = servicePlans(release, facts(["modules/primer/db", "modules/primer/blobs"], ["primer_connector_token"]));
  expect(lost[0]).toMatchObject({ volumes: [], secrets: [] });
  expect(serviceLine(lost[0]!)).toContain("primer_db_password is missing");
});

test("the carry writes the keys first, then makes each volume again whole; a volume no cutover made stops it", async () => {
  const calls: string[][] = [];
  const written: Record<string, string> = {};
  const volumes = new Map<string, string>([["aidenhq_primer-db", "1"]]);
  const fake = async (argv: string[]) => {
    calls.push(argv);
    if (argv[1] === "volume" && argv[2] === "inspect") {
      const v = volumes.get(argv.at(-1) ?? "");
      return v === undefined ? { code: 1, out: "", err: "Error: No such volume" } : { code: 0, out: `${v}\n`, err: "" };
    }
    return { code: 0, out: "", err: "" };
  };
  const plans = servicePlans(release, facts(["modules/primer/db", "modules/primer/blobs"], KEYS));
  const deps = { exec: fake, image: "pg@sha256:x", legacyData: "/legacy/data", legacyVault: { read: (n: string) => `value-of-${n}` }, vaultWrite: async (n: string, t: string) => void (written[n] = t), label: "aidenhq.cutover" };
  expect(await carryServices(deps, plans)).toHaveLength(1);
  expect(written).toEqual({ primer_db_password: "value-of-primer_db_password", primer_connector_token: "value-of-primer_connector_token" });
  const lines = calls.map((c) => c.join(" "));
  // The one a cutover made before is removed and made again; the other is new.
  expect(lines).toContain("docker volume rm aidenhq_primer-db");
  expect(lines).toContain("docker volume create --label com.docker.compose.project=aidenhq --label com.docker.compose.volume=primer-blobs --label aidenhq.cutover=1 aidenhq_primer-blobs");
  const copy = calls.find((c) => c.includes("/legacy/data/modules/primer/db:/from:ro"));
  expect(copy).toContain("OWNER=999:999");
  expect(copy).toContain("--network");
  volumes.set("aidenhq_primer-db", "");
  await expect(carryServices(deps, plans)).rejects.toThrow("no cutover made it");
});

const docker = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

// A legacy Primer database on disk (a Postgres data directory made by its own server, owned by legacy's user), carried into the
// release's volume and opened again by Postgres as the database's user: the row legacy wrote is there.
test.skipIf(!docker)("a fixture legacy Primer database carries over and opens", async () => {
  const image = release.images.postgres ?? "";
  const root = mkdtempSync(join(tmpdir(), "ahq-legacy-primer-"));
  const data = join(root, "data");
  const db = join(data, "modules/primer/db");
  mkdirSync(db, { recursive: true });
  const name = `ahq-test-primer-${process.pid}`;
  const volume = "aidenhq_primer-db";
  const run = (argv: string[]) => Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
  const must = (argv: string[]) => {
    const r = run(argv);
    if (r.exitCode !== 0) throw new Error(`${argv.slice(0, 4).join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString();
  };
  const owned = run(["docker", "volume", "inspect", volume]);
  if (owned.exitCode === 0) throw new Error(`${volume} exists on this machine: remove it to run this test`);
  try {
    // Legacy's primer-db: PGDATA in a subfolder of the mounted directory, a password, one row of Primer's.
    must(["docker", "run", "-d", "--name", name, "-e", "POSTGRES_PASSWORD=legacy-pw", "-e", "POSTGRES_USER=primer", "-e", "POSTGRES_DB=primer", "-e", "PGDATA=/var/lib/postgresql/data/pgdata", "-v", `${db}:/var/lib/postgresql/data`, image]);
    for (let i = 0; run(["docker", "exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "primer"]).exitCode !== 0; i++) {
      if (i > 60) throw new Error("the fixture database did not start");
      await Bun.sleep(500);
    }
    await Bun.sleep(1000);
    must(["docker", "exec", "-e", "PGPASSWORD=legacy-pw", name, "psql", "-h", "127.0.0.1", "-U", "primer", "-d", "primer", "-c", "create table documents (title text); insert into documents values ('carried design doc')"]);
    must(["docker", "stop", name]);
    must(["docker", "rm", name]);
    const vault = mkdtempSync(join(tmpdir(), "ahq-vault-"));
    writeFileSync(join(vault, "primer_db_password"), "legacy-pw");
    writeFileSync(join(vault, "primer_connector_token"), "a".repeat(64));
    const plans = servicePlans(release, { dataHas: (rel) => existsSync(join(data, rel)), vaultNames: KEYS });
    // Only the database here: the documents folder is another volume and needs no Postgres to prove.
    const only = plans.map((p) => ({ ...p, volumes: p.volumes.filter((v) => v.volume === volume) }));
    const written: Record<string, string> = {};
    await carryServices({ exec, image, legacyData: data, legacyVault: { read: (n) => readFileSync(join(vault, n), "utf8") }, vaultWrite: async (n, t) => void (written[n] = t), label: "aidenhq.cutover" }, only);
    expect(written.primer_db_password).toBe("legacy-pw");
    // The release's primer-db runs as 999: the carried files are that user's, and Postgres opens them.
    must(["docker", "run", "-d", "--name", name, "--user", "999:999", "-e", "PGDATA=/var/lib/postgresql/data/pgdata", "-v", `${volume}:/var/lib/postgresql/data`, image]);
    for (let i = 0; run(["docker", "exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "primer"]).exitCode !== 0; i++) {
      if (i > 60) throw new Error(`the carried database did not start: ${run(["docker", "logs", name]).stderr.toString().slice(-500)}`);
      await Bun.sleep(500);
    }
    expect(must(["docker", "exec", "-e", "PGPASSWORD=legacy-pw", name, "psql", "-h", "127.0.0.1", "-U", "primer", "-d", "primer", "-Atc", "select title from documents"]).trim()).toBe("carried design doc");
  } finally {
    run(["docker", "rm", "-f", name]);
    run(["docker", "volume", "rm", volume]);
    // The fixture's files are the container user's: removed by a container as root.
    run(["docker", "run", "--rm", "--entrypoint", "rm", "-v", `${root}:/r`, image, "-rf", "/r/data"]);
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

test("the server manager's state folder, the owner's host key pins included, carries into its service's volume", () => {
  const plans = servicePlans(release, facts(["modules/server-manager/state"], []));
  expect(plans).toEqual([{ module: "server-manager", volumes: [{ from: "modules/server-manager/state", volume: "aidenhq_server-manager-state", owner: "1000:1000" }], secrets: [], not: [] }]);
});
