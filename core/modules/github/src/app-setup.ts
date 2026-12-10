import { randomBytes } from "node:crypto";
import { z } from "@aidenhq/core-sdk";
import { Refused } from "./client.ts";

// The install's GitHub App from the board (docs/design/github-identity.md): the setup steps `create_app` (GitHub's App manifest flow,
// a redirect step), `test` and `remove_app`. This module builds the manifest and reads GitHub's answer; the kernel turns the one-time
// code into the App's id and key (`codehost.app_create`), so the key never reaches this module.

const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

/**
 * The App's manifest, as legacy made it: public (any org may install it on its repositories), no webhook and no user sign-in. It asks
 * for the writes the fleet makes (contents and workflows, pull requests, issues, commit statuses, actions, organization projects) and
 * reads checks and metadata; never administration or self-hosted runners, which stay the owner's.
 */
function appManifest(name: string, redirect: string) {
  return {
    name,
    url: "https://aidenhq.ai",
    hook_attributes: { url: "https://example.invalid", active: false },
    redirect_url: redirect,
    public: true,
    request_oauth_on_install: false,
    default_permissions: { contents: "write", workflows: "write", pull_requests: "write", issues: "write", statuses: "write", actions: "write", checks: "read", metadata: "read", organization_projects: "write" },
    default_events: [],
  };
}

const Begin = z.object({ state: z.string().min(16).max(100), return_url: z.url({ protocol: /^https?$/ }), organization: z.string().trim().optional() });
const Back = z.object({ query: z.record(z.string(), z.string()) });

type Ctx = { host(fn: string, args: unknown): Promise<unknown> };

export const appSetup = {
  async begin(input: unknown, ctx: Ctx) {
    const a = Begin.parse(input);
    if (z.object({ exists: z.boolean() }).parse(await ctx.host("codehost.app_exists", {})).exists) throw new Refused("AidenHQ already has a GitHub App. To make a new one, use Stop using the GitHub App first (an App you made elsewhere can be pasted instead)");
    const org = a.organization ?? "";
    if (org && !ORG.test(org)) throw new Refused("that isn't a GitHub organization name: leave it empty for your own account");
    // App names are unique across GitHub: GitHub's form lets the owner change it if this one is taken.
    const name = `AidenHQ ${org || randomBytes(2).toString("hex")}`.slice(0, 34);
    const page = org ? `https://github.com/organizations/${org}/settings/apps/new` : "https://github.com/settings/apps/new";
    return { url: `${page}?state=${encodeURIComponent(a.state)}`, form: { manifest: JSON.stringify(appManifest(name, a.return_url)) } };
  },
  async finish(input: unknown, ctx: Ctx) {
    const code = Back.parse(input).query.code ?? "";
    if (!code) throw new Refused("GitHub sent no App back (it was cancelled, or the page was left): press Create again");
    // The slug is remembered (github_app_slug): the next step links its install page.
    return z.object({ slug: z.string() }).parse(await ctx.host("codehost.app_create", { code }));
  },
  // The id and key pasted in the steps before: the kernel checks them with GitHub and makes them the install's App.
  use: (_input: unknown, ctx: Ctx) => ctx.host("codehost.app_adopt", {}),
  test: (_input: unknown, ctx: Ctx) => ctx.host("codehost.app_test", {}),
  remove: (_input: unknown, ctx: Ctx) => ctx.host("codehost.app_remove", {}),
};
