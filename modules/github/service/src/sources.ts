// The owner-approved source exceptions a change's review reads (reviewer@1's `sources`): `.github/supply-chain-source-exceptions.yaml`
// at each base the change targets, never at the change itself, so a change can never record its own approval.
import { readExceptions } from "./best-version.ts";

export const SOURCE_EXCEPTIONS_FILE = ".github/supply-chain-source-exceptions.yaml";

/** Owner-approved records only: `approved_by: owner` naming a package and its new source, one per line in the version exceptions' flow style; an absent file is no records. */
export const readSourceExceptions = (text: string) =>
  readExceptions(text).filter((e) => String(e.approved_by ?? "").trim().toLowerCase() === "owner" && e.package && e.to);

/** A change's source records, read from its bases via `read(repo, base)`; each keeps its repo and base so it covers only that repo's change off that base. An unnameable base or unreadable file is no records, so none passes a new source unread; `where` names only bases read. No base: undefined. */
export async function readCardSourceExceptions(bases: { repo: string; base?: string }[], read: (repo: string, base: string) => Promise<string>) {
  if (!bases.length) return undefined;
  const known = bases.filter((b) => b.base);
  const rows = await Promise.all(known.map((b) => read(b.repo, b.base!).catch(() => "").then((text) => readSourceExceptions(text).map((r) => ({ ...r, repo: b.repo, base: b.base })))));
  return { where: known.map((b) => `${b.repo} ${b.base} ${SOURCE_EXCEPTIONS_FILE}`).join("; "), records: rows.flat() };
}
