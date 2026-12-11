import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTargets, readSbomBatch } from "../recipe/batch.ts";
import { findingId, kindOf, parseGrype } from "../recipe/grype.ts";
import * as moduleSide from "../src/result.ts";
import { failureMessage, grypeScan } from "../recipe/grype-run.ts";
import { scanBatch, type Deps } from "../recipe/scan.ts";
import { parseFeed } from "../recipe/zerowire.ts";
import { parseResult } from "../src/result.ts";
import { settle } from "../src/settle.ts";
import { linuxTest } from "../../../test/gates.ts";

const match = (id: string, name: string, version: string, extra: Record<string, unknown> = {}) => ({
  vulnerability: { id, severity: "High", description: "A flaw.", dataSource: `https://nvd.test/${id}`, fix: { state: "fixed", versions: ["3.0.2"] }, cvss: [{ metrics: { baseScore: 7.5 } }], ...extra },
  artifact: { name, version, type: "deb", purl: `pkg:deb/${name}@${version}`, locations: [{ path: "/var/lib/dpkg/status" }] },
  relatedVulnerabilities: [{ id: "GHSA-xxxx", description: "", cvss: [{ metrics: { baseScore: 9.1 } }], knownExploited: [{ dateAdded: "2026-11-02T00:00:00Z" }], epss: [{ epss: 0.4, percentile: 0.97 }] }],
});

test("grype's matches become findings with the worst score, exploitation and a stable id", () => {
  const rows = parseGrype("image:x", { matches: [match("CVE-2026-1", "openssl", "3.0.1"), match("CVE-2026-1", "openssl", "3.0.1", { severity: "High" }), { vulnerability: {}, artifact: {} }] });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ target: "image:x", package: "openssl", version: "3.0.1", vuln_id: "CVE-2026-1", severity: "high", cvss: 9.1, fixed_version: "3.0.2", fix_state: "fixed", kev: true, kev_added: "2026-11-02", epss: 0.4, epss_percentile: 0.97, aliases: ["GHSA-xxxx"], target_kind: "image" });
  expect(rows[0]?.finding_id).toBe(findingId("image:x", "openssl", "3.0.1", "CVE-2026-1"));
  expect(findingId("host", "a", "1", "CVE-1")).toHaveLength(16);
  expect(() => parseGrype("t", { nope: 1 })).toThrow("no matches array");
});

test("the SBOM batch index names each target's file, error, commit and out-of-scope reason", () => {
  expect(parseTargets("host\thost.json\t\t\t\nimage:a\t-\tno room\t\t\nrepo:product\t-\t\t\tproduct: fixes arrive by upgrading\n\n", "/d")).toEqual([
    { target: "host", file: "/d/host.json" },
    { target: "image:a", error: "no room" },
    { target: "repo:product", outOfScope: "product: fixes arrive by upgrading" },
  ]);
  expect(readSbomBatch("/definitely/not/here")).toEqual({ finishedAt: null, targets: [], imagesComplete: false });
});

// The handle is read through /proc/<pid>/fd, as the legacy scanner did.
linuxTest("a batch read through its handle gives its targets, completeness and time", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-sbom-"));
  writeFileSync(join(dir, "targets.tsv"), "host\thost.json\t\t\t\n");
  writeFileSync(join(dir, "images.complete"), "");
  const b = readSbomBatch(dir);
  expect(b.targets.map((t) => t.target)).toEqual(["host"]);
  expect(b.imagesComplete).toBe(true);
  expect(b.finishedAt).toBeInstanceOf(Date);
  b.close?.();
});

test("a target's SBOMs are one inventory; a failed member leaves the target unverified, and the deadline names what it did not reach", async () => {
  const grype = async (file: string): Promise<unknown> => {
    if (file.endsWith("bad.json")) throw new Error("grype exploded");
    return { matches: [match(file.endsWith("a.json") ? "CVE-1" : "CVE-2", "openssl", "3.0.1")] };
  };
  let t = 0;
  const deps: Deps = { grype, now: () => t };
  const batch = { finishedAt: new Date("2026-12-06T00:00:00Z"), imagesComplete: true, targets: [
    { target: "image:one", file: "a.json" }, { target: "image:one", file: "b.json" },
    { target: "image:two", file: "a.json" }, { target: "image:two", file: "bad.json" },
    { target: "repo:product", outOfScope: "product: fixes arrive by upgrading" },
    { target: "host", error: "no room" },
  ] };
  const r = await scanBatch(batch, deps);
  expect(r.finishedAt).toBe("2026-12-06T00:00:00.000Z");
  expect(r.targets.find((x) => x.target === "image:one")?.findings?.map((f) => f.vuln_id)).toEqual(["CVE-1", "CVE-2"]);
  expect(r.targets.find((x) => x.target === "image:two")).toMatchObject({ error: expect.stringContaining("grype on image:two: grype exploded") });
  expect(r.targets.find((x) => x.target === "repo:product")).toEqual({ target: "repo:product", outOfScope: "product: fixes arrive by upgrading" });
  expect(r.targets.find((x) => x.target === "host")).toMatchObject({ error: "host could not inventory host: no room" });
  // What the recipe writes is what the module reads.
  expect(() => parseResult(JSON.parse(JSON.stringify(r)))).not.toThrow();
  // Past the start cutoff, the rest is named, never silently dropped.
  const late: Deps = { grype, now: () => (t += 100 * 60_000) };
  const slow = await scanBatch({ ...batch, targets: [{ target: "image:one", file: "a.json" }, { target: "image:two", file: "a.json" }, { target: "host", file: "a.json" }] }, late);
  expect(slow.targets.some((x) => x.error?.includes("not reached before the pass's deadline"))).toBe(true);
});

test("the Zero Wire feed gives one briefing per guid with its CVEs and its sentences about exploitation", () => {
  const xml = `<rss><channel><item><guid>g1</guid><title>CVE-2026-9999 in widgets</title><link>https://radar.test/g1</link><pubDate>Mon, 01 Dec 2026 10:00:00 GMT</pubDate><description><![CDATA[<p>Prioritize patching.</p>]]></description><content:encoded><![CDATA[<p>Attackers are actively exploiting CVE-2026-9999. It is on the CISA KEV list. Other text.</p>]]></content:encoded></item><item><title>no guid</title></item></channel></rss>`;
  expect(parseFeed(xml)).toEqual([{ guid: "g1", title: "CVE-2026-9999 in widgets", url: "https://radar.test/g1", published: "2026-12-01T10:00:00.000Z", summary: "Prioritize patching.", cves: ["CVE-2026-9999"], exploitation: "Attackers are actively exploiting CVE-2026-9999. It is on the CISA KEV list." }]);
  expect(() => parseFeed("<html/>")).toThrow("not RSS");
});

// A grype failure says why (exit code or signal, the SBOM's size, grype's stderr tail), facts first and within the
// 300-character cap; one failure is retried inside the call's budget; one cause at many targets groups as one.
const failed = (fields: Record<string, unknown>) => Object.assign(new Error(`Command failed: grype sbom:/proc/1/fd/7/001.json -o json`), fields);

test("a grype failure leads with the attempt, exit status and SBOM size, and keeps the end of grype's stderr", () => {
  const dir = mkdtempSync(join(tmpdir(), "grype-"));
  const file = join(dir, "001.json");
  writeFileSync(file, "x".repeat(2048));
  const long = `${"noise ".repeat(100)}failed to load vulnerability db: database is corrupt`;
  const m = failureMessage(failed({ code: 1, stderr: long }), file, 2);
  expect(m.length).toBeLessThanOrEqual(300);
  expect(m.startsWith("attempt 2/2 · exit code 1 · SBOM 2.0 KB · stderr: …")).toBe(true);
  expect(m.endsWith("database is corrupt")).toBe(true);
  expect(m).not.toContain("Command failed");
  // Killed with no stderr (the OOM case): the signal is the detail; a size that can't be read never hides the failure.
  expect(failureMessage(failed({ code: null, signal: "SIGKILL", stderr: "" }), join(dir, "gone.json"), 1)).toBe("attempt 1/2 · signal SIGKILL · SBOM size unknown");
  expect(failureMessage(failed({ code: 137, stderr: "" }), file, 1)).toBe("attempt 1/2 · exit code 137 · SBOM 2.0 KB");
});

test("grype is asked once more within its budget, and a retry that can't fit is said", async () => {
  let t = 0;
  const calls: number[] = [];
  const flaky = async (_f: string, ms: number) => {
    calls.push(ms);
    t += 400;
    if (calls.length === 1) throw failed({ code: 1, stderr: "transient" });
    return JSON.stringify({ matches: [] });
  };
  expect(await grypeScan("/nope", 10_000, flaky, () => t)).toEqual({ matches: [] });
  expect(calls).toEqual([10_000, 9_600]);
  t = 0;
  const always = async () => {
    t += 400;
    throw failed({ code: 2, stderr: "still broken" });
  };
  await expect(grypeScan("/nope", 10_000, always, () => t)).rejects.toThrow(/^attempt 2\/2 · exit code 2 · SBOM size unknown · stderr: still broken$/);
  t = 0;
  const slow = async () => {
    t += 9_500;
    throw failed({ code: 2, stderr: "too slow" });
  };
  await expect(grypeScan("/nope", 10_000, slow, () => t)).rejects.toThrow("attempt 1/2 · exit code 2 · SBOM size unknown · retry skipped: 500 ms of the call budget left · stderr: too slow");
});

test("a pass whose targets all failed names each cause once, whatever the target or grype's per-target facts", () => {
  const at = new Date().toISOString();
  const err = (target: string, size: string, stderr: string) => `grype on ${target}: attempt 2/2 · exit code 1 · SBOM ${size} · stderr: ${stderr}`;
  const plan = settle(
    {
      finishedAt: at,
      imagesComplete: true,
      zerowire: [],
      targets: [
        { target: "image:a", error: err("image:a", "3 MB", "…db is corrupt") },
        { target: "image:b", error: err("image:b", "9.1 GB", "…db is corrupt") },
        { target: "host", error: "grype on host: attempt 1/2 · signal SIGKILL · SBOM 1 GB · retry skipped: 0 ms of the call budget left" },
        { target: "repo:product", error: "no room" },
      ],
    },
    [],
    Date.parse(at),
  );
  expect(plan.failure).toBe("failed: no target scanned (4 targets: …db is corrupt, signal SIGKILL, no room)");
});

test("a pass names its repo target from the spec and is packed as a digest-checked kept file", async () => {
  const { packResult, relabel } = await import("../recipe/scan.ts");
  const { createHash } = await import("node:crypto");
  const { gunzipSync } = await import("node:zlib");
  const batch = { finishedAt: null, imagesComplete: true, targets: [{ target: "repo:fleet/prod", file: "a.json" }, { target: "host", file: "h.json" }, { target: "image:x", file: "i.json" }] };
  expect(relabel(batch, "repo:product").targets.map((t) => t.target)).toEqual(["repo:product", "host", "image:x"]);
  const result = { finishedAt: "2026-12-09T00:00:00.000Z", imagesComplete: true, targets: [{ target: "repo:product", findings: [] }], zerowire: [] };
  const packed = packResult(result);
  expect(packed.result).toMatchObject({ sha256: createHash("sha256").update(packed.keep).digest("hex"), bytes: packed.keep.length, targets: 1, imagesComplete: true });
  expect(JSON.parse(gunzipSync(Buffer.from(packed.keep, "base64")).toString("utf8"))).toEqual(result);
});

test("the module's identity of a finding and kind of target is the recipe's", () => {
  expect(moduleSide.findingId("app:notes", "openssl", "3.0.1", "CVE-2026-1")).toBe(findingId("app:notes", "openssl", "3.0.1", "CVE-2026-1"));
  for (const t of ["host", "image:x", "repo:product", "app:notes"]) expect(moduleSide.kindOf(t)).toBe(kindOf(t));
});
