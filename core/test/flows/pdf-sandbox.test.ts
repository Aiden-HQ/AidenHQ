import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bwrapSandbox } from "../../src/modhost/sandbox.ts";
import { pdfText, sandboxedRun } from "../../src/loop/pdf.ts";

const linux = process.platform === "linux";
const sandboxed = linux ? test : test.skip;

const PDF = "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length 44>>stream\nBT /F1 18 Tf 10 50 Td (Boxed text) Tj ET\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R/Size 6>>\n%%EOF\n";

test("a PDF's text comes out of the sandboxed extraction", async () => {
  expect(await pdfText(Buffer.from(PDF, "latin1"))).toContain("Boxed text");
});

sandboxed("the extraction process sees neither the vault, nor the kernel's environment, nor the network", () => {
  const vault = mkdtempSync(join(tmpdir(), "ahq-pdf-vault-"));
  writeFileSync(join(vault, "agent_token_key"), "secret");
  process.env["AHQ_PDFBOX_SECRET"] = "kernel-env-secret";
  const probe = `test -e ${vault}/agent_token_key && echo VAULT; test -e /proc/${process.pid} && echo KERNEL_PROC; env; ls /sys/class/net 2>/dev/null; echo done`;
  const run = sandboxedRun(bwrapSandbox(), ["/usr/bin/sh", "-c", probe]);
  const r = spawnSync(run.argv[0] ?? "", run.argv.slice(1), { env: run.env, encoding: "utf8", timeout: 10_000 });
  delete process.env["AHQ_PDFBOX_SECRET"];
  expect(r.status).toBe(0);
  expect(r.stdout).toContain("done");
  expect(r.stdout).not.toContain("VAULT");
  expect(r.stdout).not.toContain("KERNEL_PROC");
  expect(r.stdout).not.toContain("kernel-env-secret");
  expect(r.stdout).not.toContain("eth0");
});
