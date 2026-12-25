// The host's container metrics leave the machine as labels (Prometheus keeps them, every agent the monitoring connection serves can
// query them): a crashed container's log tail is masked before it is published. Driven through wire's host-metrics round.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wire } from "../../src/updater/index.ts";
import { VENDOR_TOKEN_SAMPLES } from "../vendor-tokens.ts";
import { source } from "./world.ts";

type Exec = NonNullable<NonNullable<Parameters<typeof wire>[0]>["exec"]>;

const crashed = {
  Id: "c1",
  Name: "/aidenhq-kernel-1",
  RestartCount: 0,
  State: { Running: true, Restarting: false, ExitCode: 137, OOMKilled: false, FinishedAt: "2026-12-10T19:09:20Z" },
  Config: { Image: "img", Labels: { "com.docker.compose.project": "aidenhq", "com.docker.compose.service": "kernel" } },
};

/** The settings the kernel last pushed, with monitoring on or off. */
const monitoring = (dir: string, on: boolean) => writeFileSync(join(dir, "config.json"), JSON.stringify({ auto_update: true, timezone: "UTC", deadman_url: null, foreign_enabled: on ? ["monitoring"] : [], revision: "" }));

test("with monitoring off a round runs nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-metrics-"));
  monitoring(dir, false);
  const ran: string[] = [];
  const exec: Exec = async (argv) => (ran.push(argv.join(" ")), { code: 0, out: "", err: "" });
  await wire({ source: source(), dir, say: () => {}, exec }).hostMetrics();
  expect(ran).toEqual([]);
});

/** One metrics round whose crashed container logged `logs`; returns the tail label that was published. */
async function publishedTail(logs: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "host-metrics-"));
  const exec: Exec = async (argv) => {
    const key = argv.slice(0, 2).join(" ");
    if (key === "docker volume") return { code: 0, out: `${dir}\n`, err: "" };
    if (key === "systemctl list-units") return { code: 0, out: "", err: "" };
    if (key === "docker ps") return { code: 0, out: "c1\n", err: "" };
    if (key === "docker inspect") return { code: 0, out: JSON.stringify([crashed]), err: "" };
    if (key === "docker logs") return { code: 0, out: logs, err: "" };
    throw new Error(`unexpected ${argv.join(" ")}`);
  };
  monitoring(dir, true);
  await wire({ source: source(), dir, say: () => {}, exec }).hostMetrics();
  const line = readFileSync(join(dir, "containers.prom"), "utf8").split("\n").find((l) => l.startsWith("aidenhq_container_last_exit") && l.includes(`id="/system.slice/docker-c1.scope"`)) ?? "";
  return line.match(/tail="((?:\\.|[^"])*)"/)?.[1] ?? "";
}

test("the log tail masks credentials and the values a SQL error repeats before it becomes a label", async () => {
  const tail = await publishedTail(
    [
      "2026-12-10T19:09:20.100000000Z connecting to postgres://aidenhq:sup3rs3cretpw@db:5432/core",
      "2026-12-10T19:09:20.200000000Z Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
      "2026-12-10T19:09:20.300000000Z FATAL password=hunter2",
      "2026-12-10T19:09:20.400000000Z 2026-12-10 19:09:20.123 UTC [42] DETAIL:  Key (email)=(alice@example.com) already exists.",
      "2026-12-10T19:09:20.500000000Z 2026-12-10 19:09:20.123 UTC [42] STATEMENT:  INSERT INTO users (email) VALUES (",
      "2026-12-10T19:09:20.500500000Z        'alice@example.com', 'Top secret')",
      "2026-12-10T19:09:20.600000000Z 2026-12-10 19:09:20.123 UTC [42] DETAIL:  Failing row contains (42, message (draft), alice@example.com).",
      '2026-12-10T19:09:20.700000000Z serialized error: {\\"password\\":\\"hunter3hunter3\\"}',
      "2026-12-10T19:09:20.800000000Z keeping this ordinary line",
    ].join("\n"),
  );
  expect(tail).toContain("[secret masked]");
  for (const secret of ["sup3rs3cretpw", "abcdefghijklmnopqrstuvwxyz123456", "hunter2", "hunter3hunter3", "alice@example.com", "Top secret", "message (draft)"]) expect(tail).not.toContain(secret);
  expect(tail).toContain("Key (email)=([secret masked])");
  expect(tail).toContain("Failing row contains ([secret masked])");
  expect(tail).toContain("already exists");
  expect(tail).toContain("keeping this ordinary line");
});

test("every vendor token shape is masked in a published log tail", async () => {
  for (const token of VENDOR_TOKEN_SAMPLES) {
    const tail = await publishedTail(`before ${token} after`);
    expect([token, tail.includes(token.split(/\s/).at(-1) ?? token), tail.includes("before [secret masked] after")]).toEqual([token, false, true]);
  }
});

test("a connection string's password holding / or @ is masked, and an escaped JSON secret ends at its closing quote", async () => {
  const tail = await publishedTail(
    [
      "2026-12-10T19:09:20.100000000Z connecting to postgres://app:sup3r/secretpw@db:5432/x",
      "2026-12-10T19:09:20.200000000Z connecting to postgres://app:p@ssword9@db:5432/x",
      "2026-12-10T19:09:20.250000000Z connecting to postgres://app:p@ss/word@db:5432/x",
      '2026-12-10T19:09:20.300000000Z config [\\"password\\":\\"hunter4hunter4\\"]',
      '2026-12-10T19:09:20.400000000Z member (\\"token\\":\\"tok5tok5tok5\\")&',
    ].join("\n"),
  );
  for (const secret of ["sup3r/secretpw", "p@ssword9", "p@ss/word", "hunter4hunter4", "tok5tok5tok5"]) expect(tail).not.toContain(secret);
  expect(tail).toContain("postgres://app:[secret masked]@db:5432/x");
});
