import { z, type HostApi } from "@aidenhq/core-sdk";
import { HttpError, Refused, request, splitRepo } from "./client.ts";
import { write, type Write } from "./tool.ts";

// A new repository on GitHub (legacy `create_repo`, which `aidenhq create-repo` filed): private, in an org the owner listed,
// with the app starter (and the CI template while the ci module is on) as its first commit when it is in the fleet's org, and
// "automatically delete head branches" on, which is also Ship's branch sweep's opt-in. One plan: the repository, the opt-in,
// and the seed (a tree of the starter as inline text, a root commit on it, the default branch moved onto it: the repository is
// this plan's own, still holding only GitHub's README, so nothing else is replaced; a create that fails, such as a name that
// exists, stops the plan before anything else is sent). Always the owner's sign-in, never the App: the plan's first request has no App route.

// A plain lowercase name: letters, digits and single hyphens, starting with a letter (legacy `NEW_REPO_NAME`).
const NEW_REPO_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const same = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

const input = z.object({
  repo: z.string().min(3).max(201).describe("owner/name: the owner is the fleet's GitHub org or one of the orgs the owner listed (a bare name goes in the fleet org); the name is lowercase letters, digits and single hyphens, starting with a letter"),
  // Set by the write's own check: never sent in by a caller.
  seed: z.boolean().optional().describe("set by the code host"),
});

const Value = <S extends z.ZodType>(v: S) => z.object({ value: v.optional().catch(undefined) }).optional().catch(undefined);
const Settings = z.object({ github_fleet_org: Value(z.string()), github_orgs: Value(z.array(z.string())), github_product_repo: Value(z.string()) });
const Files = z.object({ files: z.array(z.object({ path: z.string(), mode: z.string(), text: z.string() })).min(1), ci: z.boolean() });
const HostRefusal = z.object({ kind: z.literal("refused"), why: z.string() });

/** The repository as asked (a bare name goes in the fleet org) and whether it is the fleet's: refused when it isn't a new repository the owner allows. */
async function checked(a: z.infer<typeof input>, ctx: HostApi): Promise<{ owner: string; name: string; seed: boolean }> {
  const s = Settings.parse(await ctx.host("settings.read", { keys: ["github_fleet_org", "github_orgs", "github_product_repo"] }));
  const fleet = s.github_fleet_org?.value?.trim() || undefined;
  const bare = !a.repo.includes("/");
  if (bare && !fleet) throw new Refused("a bare name goes in the fleet's GitHub org, and none is set (the github module's github_fleet_org): name the repository owner/name");
  const { owner, name } = bare ? { owner: fleet ?? "", name: a.repo } : splitRepo(a.repo);
  const allowed = [fleet, ...(s.github_orgs?.value ?? [])].filter((o): o is string => Boolean(o));
  if (!allowed.some((o) => same(o, owner))) throw new Refused(`${owner}/${name} is outside the orgs this instance works in (${allowed.join(", ") || "none set"}): list its org in the github module's github_orgs`);
  const slug = `${owner}/${name}`;
  if (same(slug, s.github_product_repo?.value)) throw new Refused(`${slug} is the product repository`);
  const instance = HostRefusal.safeParse(await ctx.host("codehost.create_check", { repo: slug }));
  if (instance.success) throw new Refused(`${slug} is the instance repository: ${instance.data.why}`);
  if (name.length > 63 || !NEW_REPO_NAME.test(name)) throw new Refused(`\`${name}\` isn't a new repository's name: lowercase letters, digits and single hyphens, starting with a letter, 63 at most`);
  return { owner, name, seed: same(owner, fleet) };
}

export const repoWrites: Record<string, Write> = {
  repo_create: write(
    "Create a new private repository on GitHub for a new app: `owner/name` in the fleet's org (or an org the owner listed; a bare name goes in the fleet org), lowercase letters, digits and single hyphens. A repository in the fleet org starts with the app starter (and CI) on its default branch as its first commit, so your first change holds only the app's own work, and deletes merged head branches. Never the product or instance repository. It needs no approval; a name that is taken is refused.",
    input,
    async (a, { ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      const slug = `${owner}/${name}`;
      const create = request("POST", `/orgs/${owner}/repos`, { name, private: true, auto_init: true });
      // The opt-in goes last: a sign-in that may create and write but not change settings still gets its repository seeded.
      const optIn = request("PATCH", `/repos/${slug}`, { delete_branch_on_merge: true });
      if (!a.seed) return { requests: [create, optIn] };
      const requests = [create];
      const got = await ctx.host("codehost.seed_files", {});
      const no = HostRefusal.safeParse(got);
      if (no.success) throw new Refused(no.data.why);
      const seed = Files.parse(got);
      const at = `/repos/${slug}/git`;
      requests.push(
        request("POST", `${at}/trees`, { tree: seed.files.map((f) => ({ path: f.path, mode: f.mode, type: "blob", content: f.text })) }),
        request("POST", `${at}/commits`, { message: `chore: start from the app starter${seed.ci ? " and CI" : ""}\n\nWritten by the code host when it created this repository; no agent wrote it.`, tree: { $ref: "1#/sha" }, parents: [] }),
        request("PATCH", [`${at}/refs/heads/`, { $ref: "0#/default_branch" }], { sha: { $ref: "2#/sha" }, force: true }),
        optIn,
      );
      return { requests };
    },
    async (a, { gh, ctx }) => {
      const { owner, name, seed } = await checked(a, ctx);
      // A repository that is there (visible to the owner's sign-in) is never created over.
      try {
        await gh.get(`/repos/${owner}/${name}`);
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 404)) throw e;
        return { repo: `${owner}/${name}`, seed };
      }
      throw new Refused(`${owner}/${name} already exists: nothing was created`);
    },
  ),
};
