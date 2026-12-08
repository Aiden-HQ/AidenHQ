// The service images whose ref changes between base and head (find-images.sh), printed as one space-separated line of digest-pinned
// references. Args: the changed files, one per line, in a file (a schedule run's list is too long for one environment string).
// Env: BASE, HEAD.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// The same parser policy uses (modules/ci/template/.github/supply-chain/pins.ts, read from this commit): one reading of services.run,
// so a form one check reads the other cannot miss. The scan step runs the base commit scanner, but this step
// selects from the head, and a form this parser cannot read is a problem policy reports, never a silent skip.
const { moduleServices } = await import(pathToFileURL(resolve("modules/ci/template/.github/supply-chain/pins.ts")).href);
const { BASE: base, HEAD: head } = process.env;
const changed = readFileSync(process.argv[2]!, "utf8");
const git = (...a) => execFileSync("git", a, { encoding: "utf8" });
const show = (ref, file) => { try { return git("show", `${ref}:${file}`); } catch { return ""; } };
// One argv word, no option: the scan script holds the strict reference grammar and refuses anything looser.
const PLAIN = /^[A-Za-z0-9][A-Za-z0-9._:@\/-]*@sha256:[0-9a-f]{64}$/;
const refs = [];
for (const file of changed.split("\n").filter((f) => /^modules\/[^/]+\/module\.yaml$/.test(f))) {
  const now = moduleServices(show(head, file)).services, before = moduleServices(show(base, file)).services;
  for (const [svc, { build, image }] of now) {
    if (build || !image || before.get(svc)?.image?.ref === image.ref) continue;
    if (PLAIN.test(image.ref)) refs.push(image.ref);
    else console.error(`::warning::${file}: services.run.${svc}.image ${JSON.stringify(image.ref)} is not a digest-pinned reference; policy reports it`);
  }
}
console.error(`Service images to scan: ${refs.length ? refs.join(" ") : "none"}`);
// stdout holds the refs alone: the shell keeps this line as the output.
console.log(refs.join(" "));
