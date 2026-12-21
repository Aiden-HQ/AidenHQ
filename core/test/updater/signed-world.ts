// Release metadata the way tests serve it. The crypto is signed.test.ts's (a real bundle); everywhere else a signature bundle is the
// stand-in `{file, text}`, opened by a check that refuses a bundle made for another file. What these worlds prove is what the updater
// fetches (the bundle only), what it takes from it (the verified text only) and how it fails.
import { Refused, type verifySigned } from "../../src/updater/index.ts";

export const bundleOf = (file: string, text: string): string => JSON.stringify({ file, text });
export const fakeVerify: typeof verifySigned = (bytes, file) => {
  const b = JSON.parse(new TextDecoder().decode(bytes)) as { file: string; text: string };
  if (b.file !== file) throw new Refused(`${file} is not signed by the AidenHQ release workflow (it is for ${b.file})`);
  return new TextEncoder().encode(b.text);
};
/** The distro's served bundle for `url` (`…/main/core/stable.json.sigstore.json` or `…/releases/<name>.json.sigstore.json`) holding `text`; undefined for any other url. */
export function servedBundle(url: string, texts: { channel: string | undefined; release(name: string): string | undefined }): Response | undefined {
  const m = url.match(/aidenhq-distro\/main\/core\/(stable|releases\/([^/]+))\.json\.sigstore\.json$/);
  if (!m) return undefined;
  const file = m[2] ? `${m[2]}.json` : "stable.json";
  const text = m[2] ? texts.release(m[2]) : texts.channel;
  return text === undefined ? new Response("", { status: 404 }) : new Response(bundleOf(file, text));
}
