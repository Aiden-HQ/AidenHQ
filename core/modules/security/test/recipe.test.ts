import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTargets, readSbomBatch } from "../recipe/batch.ts";
import { findingId, parseGrype } from "../recipe/grype.ts";
import { scanBatch, type Deps } from "../recipe/scan.ts";
import { parseFeed } from "../recipe/zerowire.ts";
import { parseResult } from "../src/result.ts";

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

test("a batch read through its handle gives its targets, completeness and time", () => {
  if (process.platform !== "linux") return; // the handle is read through /proc/<pid>/fd, as the legacy scanner did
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
