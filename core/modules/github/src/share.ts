import { RepoInput, z, type HostApi } from "@aidenhq/core-sdk";
import { HttpError, Refused, request, splitRepo, type GitHub } from "./client.ts";
import { read, write, type Read, type Write } from "./tool.ts";

// `publish_module`: the owner's share of a local module (docs/design/sharing.md), ported from the legacy code host's
// publishModule. The files are the ones the owner previewed (the kernel read and scanned them at the commit the install
// pins); this write only puts them where he named: one commit on the branch's tip he previewed, adding the files under
// `<module>/` (any other file there removed, so the folder is exactly the preview) and the `marketplace.json` entry that
// lists the module from its folder, pushed without force (a moved branch refuses it and he previews again). It is the owner's
// own: no agent's grant names it, and a filing that is not his is a card for him (`review: owner`).

const SHA = /^[0-9a-f]{40}$/;
const MODULE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const same = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();
const encodeRef = (b: string) => b.split("/").map(encodeURIComponent).join("/");
// A branch name GitHub takes: no spaces, no `..`, no leading `-` or `/`.
const branchArg = z.string().min(1).max(255).regex(/^(?!-|\/)(?!.*\.\.)[^\s~^:?*[\\]+$/, "a branch name");
// A shared module is at most 200 files and 800,000 bytes (the kernel's own bound on a share).
const FILES_MAX = 200;
const BYTES_MAX = 800_000;

const input = z.object({
  repo: RepoInput.describe("owner/name, or its GitHub address: the public repository the module is shared to"),
  ref: branchArg.describe("the branch the share lands on"),
  base: z.string().regex(SHA).describe("the branch's tip the owner previewed (40 hex): the share lands only while it is still there"),
  source: z.string().regex(SHA).describe("the instance commit the files were exported from"),
  module: z.string().regex(MODULE),
  files: z.array(z.object({ path: z.string().regex(/^(?!.*(^|\/)\.{1,2}(\/|$))[\w.-]+(\/[\w.-]+)*$/).max(500), text: z.string() })).min(1).max(FILES_MAX),
  // Set by the write's own check: never sent in by a caller.
  listing: z.string().optional().describe("set by the code host: marketplace.json with the module listed"),
  remove: z.array(z.string()).optional().describe("set by the code host: entries under the module's folder the share drops"),
});

/** marketplace.json with `module` listed from `./<module>`: added when absent, kept when present. Undefined text: a new file. Throws when the file isn't a marketplace or lists the module from another source (someone else's entry is never overwritten). */
export function upsertMarketplace(text: string | undefined, module: string): string {
  const doc: unknown = text === undefined ? { plugins: [] } : JSON.parse(text);
  const parsed = z.looseObject({ plugins: z.array(z.looseObject({ name: z.unknown().optional(), source: z.unknown().optional() })) }).safeParse(doc);
  if (!parsed.success) throw new Error("marketplace.json has no plugins list");
  const own = `./${module}`;
  const entry = parsed.data.plugins.find((p) => p.name === module);
  if (entry && String(entry.source).replace(/\/+$/, "") !== own) throw new Error(`marketplace.json lists ${module} from another source`);
  if (entry && text !== undefined) return text;
  parsed.data.plugins.push({ name: module, source: own });
  return `${JSON.stringify(parsed.data, null, 2)}\n`;
}

const Repo = z.looseObject({ private: z.boolean().optional() });
// One commit made by GitHub itself on the branch, only while it is still at `expectedHeadOid` (so a branch that moved since the
// preview, even back onto an ancestor, is never rewritten), and signed where the branch's rules require signed commits.
const COMMIT = "mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }";
const RefAnswer = z.looseObject({ object: z.looseObject({ sha: z.string() }) });
const TreeAnswer = z.looseObject({ truncated: z.boolean().optional(), tree: z.array(z.looseObject({ path: z.string(), type: z.string(), mode: z.string().optional() })) });
const Contents = z.looseObject({ content: z.string(), encoding: z.string() });
const Value = <S extends z.ZodType>(v: S) => z.object({ value: v.optional().catch(undefined) }).optional().catch(undefined);
const HostRefusal = z.object({ kind: z.literal("refused"), why: z.string() });

async function optional<T>(f: () => Promise<T>): Promise<T | undefined> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  }
}

/** The public repository a share goes to, or the reason it can't: never the product or instance repository, a repository on this server or a private one. */
async function reachable(a: { repo: string; files: { path: string; text: string }[] }, gh: GitHub, ctx: HostApi): Promise<string> {
  const { owner, name } = splitRepo(a.repo);
  const slug = `${owner}/${name}`;
  const product = z.object({ github_product_repo: Value(z.string()) }).parse(await ctx.host("settings.read", { keys: ["github_product_repo"] })).github_product_repo?.value;
  if (same(slug, product)) throw new Refused(`${slug} is the product repository: a module is shared to a repository of its own`);
  const instance = HostRefusal.safeParse(await ctx.host("codehost.create_check", { repo: slug }));
  if (instance.success) throw new Refused(`${slug} is the instance repository: a module is shared to a repository of its own`);
  if (slug.toLowerCase().startsWith("local/")) throw new Refused(`${slug} is on this server: a shared module goes to a public repository`);
  if (Buffer.byteLength(JSON.stringify(a.files)) > BYTES_MAX) throw new Refused(`a shared module is at most ${BYTES_MAX} bytes in all`);
  const found = await optional(() => gh.get(`/repos/${slug}`).then((r) => Repo.parse(r)));
  if (!found) throw new Refused(`${slug} isn't on GitHub (or your account can't see it)`);
  // A share goes to a public repository (sharing.md): a private one, or one that can't be told, is refused.
  if (found.private !== false) throw new Refused(`${slug} is not a public repository: a shared module goes to a public one`);
  return slug;
}

/** The branch's tip now, or a refusal when the repository has no such branch. */
async function tipOf(slug: string, ref: string, gh: GitHub): Promise<string> {
  const tip = await optional(() => gh.get(`/repos/${slug}/git/ref/heads/${encodeRef(ref)}`).then((r) => RefAnswer.parse(r).object.sha));
  if (tip === undefined) throw new Refused(`${slug} has no branch \`${ref}\``);
  return tip;
}

/** What the commit holds beside the files, from the destination's tree at `base`: the marketplace listing and the files of the module's folder the share drops; refused when anything isn't as the owner previewed it. */
async function layout(a: { module: string; base: string; files: { path: string }[] }, slug: string, gh: GitHub): Promise<{ listing: string | undefined; remove: string[] }> {
  const listed = TreeAnswer.parse(await gh.get(`/repos/${slug}/git/trees/${a.base}`, { recursive: 1 }));
  if (listed.truncated) throw new Refused(`${slug}'s tree is too big to read whole: nothing was shared`);
  // Whatever else sits at the module's own path is not this module's folder; files and submodules inside it are replaced.
  if (listed.tree.some((e) => e.path === a.module && e.type !== "tree")) throw new Refused(`${slug} has a file or submodule named ${a.module} where the module's folder goes: nothing was shared`);
  const had = listed.tree.filter((e) => e.type !== "tree" && e.path.startsWith(`${a.module}/`)).map((e) => e.path);
  if (had.some((p) => /[\n\r]/.test(p))) throw new Refused(`${slug} has a file under ${a.module}/ whose name holds a line break: rename it there first`);
  // The marketplace listing is a file: a folder or submodule of that name is never replaced.
  if (listed.tree.some((e) => e.path === "marketplace.json" && e.type !== "blob")) throw new Refused(`${slug} has a folder or submodule named marketplace.json: nothing was shared`);
  const file = listed.tree.some((e) => e.type === "blob" && e.path === "marketplace.json")
    ? Contents.parse(await gh.get(`/repos/${slug}/contents/marketplace.json`, { ref: a.base }))
    : undefined;
  const current = file ? Buffer.from(file.content, "base64").toString("utf8") : undefined;
  let listing: string;
  try {
    listing = upsertMarketplace(current, a.module);
  } catch (e) {
    throw new Refused(`${slug}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const listed2 = current !== undefined && listing === current;
  // A folder of that name the marketplace doesn't list as this module is someone else's.
  if (!listed2 && had.length) throw new Refused(`${slug} already has a ${a.module}/ folder its marketplace.json doesn't list as this module`);
  const mine = new Set(a.files.map((f) => `${a.module}/${f.path}`));
  // GitHub keeps a file's mode when it replaces its content: an executable (or link) at a previewed path can't become the plain file previewed.
  const odd = listed.tree.find((e) => e.type === "blob" && mine.has(e.path) && (e.mode ?? "100644") !== "100644");
  if (odd) throw new Refused(`${slug} has ${odd.path} as an executable file or link, which a share can't turn into the previewed plain file: nothing was shared`);
  return { listing: listing === current ? undefined : listing, remove: had.filter((p) => !mine.has(p)) };
}

/** The destination as GitHub has it at the previewed tip, and the commit's pieces; refused when anything isn't as the owner previewed it. */
async function destination(a: z.infer<typeof input>, gh: GitHub, ctx: HostApi): Promise<{ listing: string | undefined; remove: string[] }> {
  const slug = await reachable(a, gh, ctx);
  if ((await tipOf(slug, a.ref, gh)) !== a.base) throw new Refused(`${slug} \`${a.ref}\` moved since the preview: preview again`);
  return layout(a, slug, gh);
}

const tipInput = z.object({
  repo: z.string().min(3).max(201),
  ref: branchArg,
  module: z.string().regex(MODULE),
  paths: z.array(z.string().regex(/^(?!.*(^|\/)\.{1,2}(\/|$))[\w.-]+(\/[\w.-]+)*$/).max(500)).min(1).max(FILES_MAX).describe("the module's files the share carries"),
  bytes: z.number().int().min(0).describe("the size of the files as `publish_module` would send them (JSON), checked against its limit"),
});

/** The Board's share preview reads the destination here (the same checks `publish_module` makes): the branch's tip the share would land on, the files it would drop from the module's folder, or why it can't go there. */
export const shareReads: Record<string, Read> = {
  publish_tip: read(
    "A share preview's destination: the branch tip a share of the module would land on and the files it would remove from the module's folder, or the reason the share can't go there (a conflict, never an error).",
    tipInput,
    async (a, { gh, ctx }) => {
      let tip: string | undefined;
      try {
        if (a.bytes > BYTES_MAX) throw new Refused(`a shared module is at most ${BYTES_MAX} bytes in all`);
        const slug = await reachable({ repo: a.repo, files: [] }, gh, ctx);
        tip = await tipOf(slug, a.ref, gh);
        const { remove } = await layout({ module: a.module, base: tip, files: a.paths.map((path) => ({ path })) }, slug, gh);
        return { tip, removes: remove, conflict: null };
      } catch (e) {
        if (e instanceof Refused) return { tip: tip ?? null, removes: [], conflict: e.message };
        throw e;
      }
    },
  ),
};

export const shareWrites: Record<string, Write> = {
  publish_module: write(
    "The owner's share of a local module: the previewed files under `<module>/` of a public GitHub repository's branch, and its marketplace.json entry, as one commit on the tip the owner previewed (no force). Filed only by the owner's own save of a preview; never an agent's.",
    input,
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      if (a.remove === undefined) throw new Refused("the share was not checked: preview it again");
      const additions = [...a.files.map((f) => ({ path: `${a.module}/${f.path}`, contents: Buffer.from(f.text).toString("base64") })), ...(a.listing === undefined ? [] : [{ path: "marketplace.json", contents: Buffer.from(a.listing).toString("base64") }])];
      const input = {
        branch: { repositoryNameWithOwner: `${owner}/${name}`, branchName: a.ref },
        message: { headline: `feat: publish the ${a.module} module`, body: `The owner's previewed share of instance commit ${a.source.slice(0, 12)}.` },
        expectedHeadOid: a.base,
        fileChanges: { additions, deletions: a.remove.map((path) => ({ path })) },
      };
      return { requests: [request("POST", "/graphql", { query: COMMIT, variables: { input } })] };
    },
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      return { ...a, repo: `${owner}/${name}`, ...(await destination(a, gh, ctx)) };
    },
  ),
};
