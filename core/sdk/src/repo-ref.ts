import { z } from "zod";
import { Refused } from "./util.ts";
import { REPO_EXAMPLE, inOrgs, NUMBERED_REF, numberedIntent, numberedRef, orgOf, repoName } from "./repo-name.ts";

// The argument helpers over the one parser (repo-name.ts, which has no imports so the computer's CLI and the board's page can run it too).

export { REPO_EXAMPLE, inOrgs, NUMBERED_REF, numberedIntent, numberedRef, orgOf, repoName };

/** `repoName`, refusing with the accepted forms when the value is none; `label` names the argument in the words. */
export function repoArg(input: unknown, label = "repo"): string {
  const r = repoName(input);
  if (r === undefined) throw new Refused(`${label} is owner/name, for example ${REPO_EXAMPLE}`);
  return r;
}

/** A tool's `repo` and `number`: `repo` is `owner/name` in any accepted form, or a pull request's or issue's full URL (then `number` may be left out; given too, it must agree). */
export function repoNumberArgs(a: { repo?: unknown; number?: unknown }): { repo: string; number: number } {
  const ref = numberedRef(a.repo);
  const number = a.number === undefined || a.number === null || a.number === "" ? ref?.number : a.number;
  const repo = ref?.repo ?? repoName(a.repo);
  if (repo === undefined) throw new Refused(`repo is owner/name, for example ${REPO_EXAMPLE} (or a pull request's address, https://github.com/acme/api/pull/12)`);
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) throw new Refused("give the pull request's number, or its full address (https://github.com/acme/api/pull/12)");
  if (ref && ref.number !== number) throw new Refused(`repo names #${ref.number} but number is ${number}`);
  return { repo, number };
}

/** A zod field for a repository in any accepted form, parsed to the canonical `owner/name`; a refusal shows an accepted example. */
export const RepoInput = z.string().max(500).transform((v, ctx) => {
  const r = repoName(v);
  if (r === undefined) {
    ctx.issues.push({ code: "custom", message: `owner/name, for example ${REPO_EXAMPLE}`, input: v });
    return z.NEVER;
  }
  return r;
});
