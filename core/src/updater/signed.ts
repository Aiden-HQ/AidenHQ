// Signed release metadata (docs/adr/0042-signed-release-metadata.md). The distro's channel and manifests are fetched as Sigstore
// bundles and trusted only when the bundle verifies, offline, against the embedded Sigstore root and names the distro's sign-core
// workflow as its signer. The bundle is a DSSE envelope over an in-toto statement: subject = the file's name and sha256, predicate =
// {text}, the file's exact text. What the caller parses is the verified predicate, never a plain file served beside it.
import { createHash } from "node:crypto";
import { type Bundle, bundleFromJSON } from "@sigstore/bundle";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { type VerificationPolicy, Verifier, toSignedEntity, toTrustMaterial } from "@sigstore/verify";
import { isMap } from "../kinds/index.ts";
import { Refused } from "./refused.ts";
import sigstoreRoot from "./sigstore-trusted-root.json" with { type: "json" };

/** The Sigstore public-good root (its TUF `trusted_root.json`, refreshed at each cut), embedded so verification needs no network. */
export const SIGSTORE_ROOT: unknown = sigstoreRoot;

// Frozen into every install, beside DISTRO in manifest.ts: the one identity whose signatures this updater accepts. A reusable
// workflow's certificate names the called workflow, so this is sign-core.yml whoever calls it.
export const SIGNER_SAN = /^https:\/\/github\.com\/Aiden-HQ\/aidenhq-distro\/\.github\/workflows\/sign-core\.yml@refs\/(heads\/main|tags\/core-[0-9.]+)$/;
export const SIGNER_ISSUER = "https://token.actions.githubusercontent.com";
export const PREDICATE_TYPE = "https://aidenhq.ai/release-manifest/v1";
const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
const PAYLOAD_TYPE = "application/vnd.in-toto+json";

/** What a verification trusts: the Sigstore root and the signer policy. Production uses the embedded root and the distro's identity;
 * tests pass their own. */
export type Trust = { root: unknown; policy: VerificationPolicy };
const PRODUCTION: Trust = { root: SIGSTORE_ROOT, policy: { subjectAlternativeName: SIGNER_SAN, extensions: { issuer: SIGNER_ISSUER } } };

/** The exact bytes of `file` as the distro's release workflow signed them. Refused (never installed, told once) when the bundle is
 * not valid JSON, fails Sigstore verification, was made by anyone else, or is for another file or other bytes. */
export function verifySigned(bundleBytes: Uint8Array, file: string, trust: Trust = PRODUCTION): Uint8Array {
  const refuse = (why: string): never => { throw new Refused(`${file} is not signed by the AidenHQ release workflow (${why})`); };
  let bundle: Bundle;
  try {
    bundle = bundleFromJSON(JSON.parse(new TextDecoder().decode(bundleBytes)));
  } catch (e) {
    return refuse(`its signature bundle is unreadable: ${(e as Error).message}`);
  }
  if (!bundle.content || bundle.content.$case !== "dsseEnvelope") return refuse("its bundle is not a signed statement");
  try {
    new Verifier(toTrustMaterial(TrustedRoot.fromJSON(trust.root))).verify(toSignedEntity(bundle), trust.policy);
  } catch (e) {
    return refuse((e as Error).message);
  }
  const envelope = bundle.content.dsseEnvelope;
  if (envelope.payloadType !== PAYLOAD_TYPE) return refuse("its envelope is not an in-toto statement");
  let st: unknown;
  try {
    st = JSON.parse(Buffer.from(envelope.payload).toString("utf8"));
  } catch {
    return refuse("its statement is not JSON");
  }
  if (!isMap(st) || st._type !== STATEMENT_TYPE || st.predicateType !== PREDICATE_TYPE) return refuse("it is not a release-metadata statement");
  const subject = Array.isArray(st.subject) && st.subject.length === 1 ? st.subject[0] : null;
  const text = isMap(st.predicate) ? st.predicate.text : undefined;
  if (!isMap(subject) || subject.name !== file) return refuse(`it is for ${isMap(subject) ? JSON.stringify(String(subject.name).slice(0, 80)) : "another file"}`);
  const bytes = Buffer.from(typeof text === "string" ? text : "", "utf8");
  if (typeof text !== "string" || !isMap(subject.digest) || subject.digest.sha256 !== createHash("sha256").update(bytes).digest("hex")) return refuse("its text does not match the signed digest");
  return bytes;
}
