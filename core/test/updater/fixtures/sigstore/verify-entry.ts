// Compiled by signed.test.ts: verifies a bundle with the updater's own check against the fixture's identity.
import { readFileSync } from "node:fs";
import { SIGNER_ISSUER, SIGSTORE_ROOT as root, verifySigned } from "../../../../src/updater/index.ts";

const [bundle, file] = process.argv.slice(2);
const san = "https://github.com/Aiden-HQ/aidenhq-distro/.github/workflows/sign-core.yml@refs/heads/spike/l7-sign-test";
console.log(`verified ${verifySigned(readFileSync(bundle ?? ""), file ?? "", { root, policy: { subjectAlternativeName: san, extensions: { issuer: SIGNER_ISSUER } } }).length} bytes`);
