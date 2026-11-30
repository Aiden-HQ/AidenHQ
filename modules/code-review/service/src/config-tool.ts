// The module's tools on its MCP connection: the Reviewer Manager's (role reviewer-manager), how it reads and
// changes settings.code_review when the owner asks Aiden in words, plus a one-off review and the runs of a PR; and the Reviews
// page's (a module view, docs/design/board-ui.md "Modules": code_review_overview, _run_detail, _report, _catalog, _available, _dismiss),
// which the owner's own calls reach. As the owner (caller.kind), configure only proposes: the board files the change on his Save,
// and a run or a repo review keeps full model choice. The config tool ("watch acme/payments, and add a Claude Code review when a PR opens"). A change
// is one typed settings change the kernel writes to instance.yaml and files as a reviewed apply on the agent's own task
// (POST /v1/settings/agent with the call's caller assertion: kernel/src/settings-change.ts asAgent), the same write the board's
// Reviews page makes for the owner. The new value is checked whole here (config.ts) before it is filed: nothing half-valid lands.
import { combos, ENGINES, MOMENTS, PRESETS, readConfig, type Combo, type Entry } from "./config.ts";
import { classify, CONDITIONS, DEFAULT_RULES, factsOf, REPO_CLASSES, TIERS, tooMany, TOO_MANY_FILES } from "./aidenhq-sdk/tiers.ts";

type Dict = Record<string, unknown>;
export interface Tool {
  name: string;
  description: string;
  inputSchema: object;
  /** Roles of which the caller must hold one. */
  roles?: string[];
  run: (args: Dict, caller: { agent: string; roles: string[]; assertion?: string; task?: string; kind?: string }) => Promise<unknown>;
}

const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;

export interface Change {
  /** Repos to watch, or to change (their given fields replace those fields, by_tier per tier and field (null drops a tier's own
   * fields); the rest keep their values or defaults). */
  watch?: Dict[];
  /** Repos to stop watching. */
  unwatch?: string[];
}

/**
 * The setting after a change, from the setting as it is (the raw value in instance.yaml, defaults not merged in). Throws with
 * the owner-readable reason when the result wouldn't validate.
 */
export function applyChange(raw: Dict, ch: Change): { value: Dict; summary: string[] } {
  const value: Dict = { repos: [...((raw.repos as Dict[]) ?? [])] };
  let repos = value.repos as Dict[];
  const summary: string[] = [];
  const key = (r: unknown) => String(r).toLowerCase();
  for (const r of ch.unwatch ?? []) {
    if (!repos.some((x) => key(x.repo) === key(r))) throw new Error(`${r} isn't watched`);
    repos = repos.filter((x) => key(x.repo) !== key(r));
    summary.push(`stopped watching ${r}`);
  }
  for (const w of ch.watch ?? []) {
    if (typeof w?.repo !== "string" || !REPO.test(w.repo)) throw new Error("each watched repo is { repo: owner/name, … }");
    const i = repos.findIndex((x) => key(x.repo) === key(w.repo));
    // by_tier merges per tier and field over what the entry has: the fields given replace those, the others keep theirs; null for a
    // tier drops its own fields (the preset's again).
    if (w.by_tier !== undefined) {
      if (!w.by_tier || typeof w.by_tier !== "object" || Array.isArray(w.by_tier)) throw new Error("by_tier is a map of tier to { on_open?, on_push?, push_rounds? }");
      const by: Dict = { ...((i >= 0 ? repos[i]!.by_tier : undefined) as Dict | undefined ?? {}) };
      for (const [t, v] of Object.entries(w.by_tier as Dict)) {
        if (v === null) { delete by[t]; continue; }
        const tier = { ...(v as Dict) };
        // Combos are stored whole as they run; mandatory is written only where it is on (a combo saved without it stays as written).
        for (const k of MOMENTS) if (tier[k] !== undefined) {
          const c = combos(tier[k], `${w.repo} by_tier.${t}.${k}`);
          if ("error" in c) throw new Error(c.error);
          tier[k] = c.map(({ mandatory, ...x }) => (mandatory ? { ...x, mandatory } : x));
        }
        by[t] = { ...((by[t] as Dict | undefined) ?? {}), ...tier };
      }
      w.by_tier = Object.keys(by).length ? by : undefined;
    }
    // rules: null goes back to the default rules; a by_tier left empty is dropped.
    const dropped = [...(w.rules === null ? ["rules"] : []), ...("by_tier" in w && w.by_tier === undefined ? ["by_tier"] : [])];
    for (const k of dropped) delete w[k];
    if (i >= 0) {
      const was: Dict = { ...repos[i] };
      for (const k of dropped) delete was[k];
      repos[i] = { ...was, ...w, repo: repos[i]!.repo };
      summary.push(`${w.repo} updated`);
    } else {
      repos.push(w);
      summary.push(`watch ${w.repo}`);
    }
  }
  value.repos = repos;
  if (!summary.length) throw new Error("say what to change: watch or unwatch");
  const checked = readConfig(JSON.stringify(value));
  if (checked.errors.length) throw new Error(`that setting wouldn't work: ${checked.errors.join("; ")}`);
  return { value, summary };
}

/**
 * The combos an agent may start a one-off with: an engine's offered model, or a combo a watched repo
 * already runs. Any other model is set in settings on
 * the board, whose one-off keeps full choice.
 */
const watchedCombos = (repos: () => unknown) => ((repos() as { repos?: { tiers?: Record<string, { on_open?: unknown[]; on_push?: unknown[] }> }[] })?.repos ?? []).flatMap((r) => Object.values(r.tiers ?? {}).flatMap((t) => [...(t.on_open ?? []), ...(t.on_push ?? [])])) as Combo[];

/** A repo review's model for an agent: one an engine offers or a watched repo's combos already run; any other is the owner's, from the board. */
export function agentRepoModel(combo: unknown, repos: () => unknown) {
  const model = (combo as { model?: unknown } | undefined)?.model;
  if (combo === undefined || model === undefined) return;
  const offered = [...Object.values(ENGINES).flatMap((e) => e.models as readonly string[]), ...watchedCombos(repos).map((c) => c.model)];
  if (!offered.includes(String(model))) throw new Error(`${String(model).slice(0, 100)} is the owner's to choose: they start it from the board's Reviews page, or ask for a model an engine offers`);
}

export function agentCombos(raw: unknown, repos: () => unknown) {
  if (raw === undefined) return;
  const list = combos(raw, "combos");
  if ("error" in list) throw new Error(list.error);
  const watched = watchedCombos(repos);
  const same = (a: Combo, b: Combo) => a.engine === b.engine && a.model === b.model && a.effort === b.effort;
  for (const c of list) {
    const e = ENGINES[c.engine];
    if ((e.models as readonly string[]).includes(c.model) || watched.some((w) => same(w, c))) continue;
    throw new Error(`${c.engine} with ${c.model} is the owner's to choose: they start it from the board's Reviews page (Review again), or ask for one of ${c.engine}'s offered models (${e.models.join(", ")})`);
  }
}

const COMBOS = {
  type: "array", maxItems: 4,
  description: `Combos, each its own review run and post: { engine, model, effort, mandatory? (its review gates the repo's merges; keep it as it is) }. Engines: ${Object.entries(ENGINES).map(([e, v]) => `${e} (efforts ${v.efforts.join("|")}; models such as ${v.models.join(", ")})`).join("; ")}. Any model id OpenRouter lists may be typed. [] runs none.`,
  items: { type: "object", properties: { engine: { type: "string", enum: Object.keys(ENGINES) }, model: { type: "string" }, effort: { type: "string" }, mandatory: { type: "boolean" } }, required: ["engine", "model", "effort"], additionalProperties: false },
};
const TIER = {
  type: ["object", "null"],
  properties: {
    on_open: { ...COMBOS, description: `when a PR opens, or enters this tier (the whole PR). ${COMBOS.description}` },
    on_push: { ...COMBOS, description: `on each push in this tier, only the new changes. ${COMBOS.description}` },
    push_rounds: { type: ["integer", "null"], minimum: 0, maximum: 100, description: "how many pushes of a PR in this tier get an on_push review (null: every push); later pushes are gated by the findings still open" },
  },
  additionalProperties: false,
};
const RULE = {
  type: "object",
  properties: {
    when: { type: "object", description: `every condition must hold (AND): ${CONDITIONS.join(", ")}. lines_*: changed lines (generated files and lockfiles don't count); files_*: files that count; paths: any changed path matches a glob; only_paths: every changed path matches one; author: member, bot or outsider; base: the base branch matches a glob; repo_class: critical, standard or sandbox. The last rule has no when.` },
    tier: { type: "string", enum: [...TIERS] },
  },
  required: ["tier"], additionalProperties: false,
};
const REPO_ENTRY = {
  type: "object",
  properties: {
    repo: { type: "string", description: "owner/name" },
    preset: { type: "string", enum: Object.keys(PRESETS), description: "what each tier runs before by_tier (default standard): light, standard or thorough" },
    repo_class: { type: "string", enum: [...REPO_CLASSES], description: "an input to the tier rules (default standard): with the default rules critical makes every PR sensitive, sandbox every PR trivial unless it touches a sensitive path or comes from an outsider" },
    rules: { type: ["array", "null"], items: RULE, description: `the tier rules in order, the first that holds names the tier (given whole; null: the default rules, ${DEFAULT_RULES.length} of them)` },
    by_tier: { type: "object", properties: Object.fromEntries(TIERS.map((t) => [t, TIER])), additionalProperties: false, description: "per tier, its own fields over the preset's (null drops them); skip runs no review" },
    drafts: { type: "boolean" },
    forks: { type: "string", enum: ["manual", "auto"] },
    ignore: { type: "array", items: { type: "string" } },
    max_nits: { type: "integer" },
  },
  required: ["repo"],
};

export function configTools(d: {
  /** settings.code_review as instance.yaml holds it (the module's defaults not merged in). */
  raw: () => Dict;
  /** The service's view: watched repos with today spend. */
  repos: () => unknown;
  needs: () => unknown[];
  /** POST /v1/settings/agent as the calling job (its assertion goes along). */
  file: (changes: Dict[], assertion: string) => Promise<unknown>;
  /** The service's own one-off review of a PR and repo review, with the calling agent and its task (verified by the service) so a PR review's one summary reaches them; the owner's own call has none, so he hears it. */
  oneoff: (body: Dict, asker?: { requester: string; task?: string }) => Promise<unknown>;
  repoReview: (body: Dict) => Promise<unknown>;
  runs: (q: { repo?: string; target?: string; limit?: number }) => unknown[];
  /** The Reviews page's reads: repo reviews, one run with its findings and gate, a repo review's report, the options a repo fits, the repos the GitHub sign-in can read. */
  batches: (q: { limit?: number }) => unknown[];
  detail: (id: string) => unknown;
  report: (batch: string) => string | undefined;
  catalog: (q: { repo: string; commit?: string }) => Promise<unknown>;
  available: (q: string) => Promise<unknown>;
  /** The owner's dismissal of an open finding. */
  dismiss: (b: Dict) => unknown;
  /** The engine's record of an agent's answer to a finding (no GitHub write). */
  resolve: (b: Dict) => unknown;
  /** A PR's open gating findings with ids. */
  findings: (repo: string, number: number) => unknown;
  /** The active model provider (openrouter, chatgpt, claude): the reviews page's pickers rank a model it can run first. */
  provider: () => string;
  /** The repo's entry as the service runs it (a repo nobody watches: the default entry, the preset it would start from). */
  entry: (repo: string) => Entry;
}): Tool[] {
  return [
    {
      name: "code_review_findings",
      description: "A pull request's open important findings that hold its merge, each with the id code_review_resolve takes: { repo: owner/name, number }. The merge's wait reason lists ids too, but cuts long lists.",
      inputSchema: { type: "object", properties: { repo: { type: "string" }, number: { type: "integer" } }, required: ["repo", "number"], additionalProperties: false },
      run: async (a) => {
        if (typeof a.repo !== "string" || !REPO.test(a.repo) || !Number.isInteger(a.number)) throw new Error("repo is owner/name and number an integer");
        return { findings: d.findings(a.repo, a.number as number) };
      },
    },
    {
      name: "code_review_combos",
      description: "The reviews the gate runs on a change, for an Engineer's self-review: { repo: owner/name, base: the base branch, files: [{ path, previous?, additions, deletions }] } (the change from its merge base, renames detected). Returns { tier, ignore (the repo's globs), on_open, on_push }: the tier's mandatory combos { engine, model, effort } when a PR opens and on a push. A repo nobody watches gets the default entry's.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string" }, base: { type: "string" },
          files: { type: "array", maxItems: TOO_MANY_FILES + 1, items: { type: "object", properties: { path: { type: "string" }, previous: { type: "string" }, additions: { type: "integer" }, deletions: { type: "integer" } }, required: ["path", "additions", "deletions"], additionalProperties: false } },
        },
        required: ["repo", "base", "files"], additionalProperties: false,
      },
      run: async (a) => {
        const files = a.files as { path: string; previous?: string; additions: number; deletions: number }[];
        if (typeof a.repo !== "string" || !REPO.test(a.repo) || typeof a.base !== "string" || !Array.isArray(files) || files.length > TOO_MANY_FILES + 1) throw new Error("repo is owner/name, base a branch and files a list");
        const e = d.entry(a.repo.toLowerCase());
        // The instance's own App opens an Engineer's PR: a member's.
        const c = files.length > TOO_MANY_FILES ? tooMany(files.length) : classify(factsOf(files, { author: "member", base: a.base, repo_class: e.repo_class }), e.rules);
        const mandatory = (l: Combo[]) => l.filter((x) => x.mandatory).map(({ engine, model, effort }) => ({ engine, model, effort }));
        return { tier: c.tier, ignore: e.ignore, on_open: mandatory(e.tiers[c.tier].on_open), on_push: mandatory(e.tiers[c.tier].on_push) };
      },
    },
    {
      name: "code_review_resolve",
      description: "Close an open code review finding in code review's own store, with no GitHub write: { repo: owner/name, number, id (the finding's id: in the merge's wait reason, or `finding` on Aiden's thread in github_pr_threads), word: fixed | disputed | by design | won't fix, reason }. Say `fixed` only once the fix is published on the PR's branch, with what changed; `disputed` with why the finding is wrong (file:line). The next mandatory review reads your reason and reopens the finding only if it finds the fix or the reason unsafe. No role is needed beyond the grant; the call is recorded with your agent key.",
      inputSchema: { type: "object", properties: { repo: { type: "string" }, number: { type: "integer" }, id: { type: "string" }, word: { type: "string", enum: ["fixed", "disputed", "by design", "won't fix"] }, reason: { type: "string" } }, required: ["repo", "number", "id", "word", "reason"], additionalProperties: false },
      run: async (a, caller) => d.resolve({ ...a, by: `agent:${caller.agent}` }),
    },
    {
      name: "code_review_run",
      roles: ["reviewer-manager"],
      description: `Review now. A pull request: { pr_url, combos? (default the repo's on_open combos; several run side by side), focus?, full? (the whole PR, not only what changed since the last review) }, posted to it like a watched repo's review, one run and post per combo; each combo is an engine's offered model, or a combo a watched repo already runs (any other model is the owner's to start from the board); it posts as the owner, signed by AidenHQ. A whole repository at a commit (a repo review): { repo: owner/name, commit? (default: the default branch's head, resolved when it starts), options? (catalog option ids; default the recommended ones its stack fits), combo? { model, effort } (default: each model option's own, e.g. Sol 6.2 medium on Claude review, Codex review, Architecture and Postgres, Haiku 5.5 medium on deepsec, React, Cloudflare, Trail of Bits and CE review; one given overrides every option), full? (every area; by default only the areas with a changed file since each option's last review of them are reviewed, the rest shown as unchanged with their open findings) }: its report lands in Primer, private to the owner, and on the board's Reviews page. Any repo the owner's GitHub sign-in can read.`,
      inputSchema: { type: "object", properties: { pr_url: { type: "string" }, combos: COMBOS, focus: { type: "string" }, full: { type: "boolean" },
        repo: { type: "string" }, commit: { type: "string" }, options: { type: "array", items: { type: "string" }, maxItems: 50 }, combo: { type: "object", properties: { model: { type: "string" }, effort: { type: "string" } }, additionalProperties: false } }, additionalProperties: false },
      run: async (a, caller) => {
        // The owner keeps full model choice (the Reviews page), and hears the one summary himself.
        const owner = caller.kind === "owner";
        if (a.repo !== undefined) {
          if (a.pr_url !== undefined) throw new Error("give pr_url (a pull request) or repo (a whole repository), not both");
          if (!owner) agentRepoModel(a.combo, d.repos);
          return d.repoReview({ target: { repo: a.repo, ...(a.commit ? { commit: a.commit } : {}) }, ...(a.options ? { options: a.options } : {}), ...(a.combo ? { combo: a.combo } : {}), ...(a.full ? { full: true } : {}) });
        }
        if (typeof a.pr_url !== "string") throw new Error("give pr_url (a pull request) or repo (a whole repository)");
        if (!owner) agentCombos(a.combos, d.repos);
        const runs = await d.oneoff({ pr_url: a.pr_url, ...(a.combos ? { combos: a.combos } : {}), ...(a.focus ? { focus: a.focus } : {}), ...(a.full ? { full: true } : {}) },
          owner ? undefined : { requester: caller.agent, ...(caller.task ? { task: caller.task } : {}) });
        return owner ? { runs } : runs;
      },
    },
    {
      name: "code_review_runs",
      roles: ["reviewer-manager"],
      description: "A repo's review runs, newest first ({ repo: owner/name, number? }): engine, model, effort, kind, status and why, findings by severity, billed cost, tokens and duration. Each review's findings and their outcomes are on the board's Reviews page.",
      inputSchema: { type: "object", properties: { repo: { type: "string" }, number: { type: "integer" } }, required: ["repo"], additionalProperties: false },
      run: async (a) => {
        if (typeof a.repo !== "string" || !REPO.test(a.repo)) throw new Error("repo is owner/name");
        const all = d.runs({ repo: a.repo.toLowerCase(), limit: 100 }) as { number?: number }[];
        return { runs: a.number ? all.filter((r) => r.number === a.number) : all.slice(0, 30) };
      },
    },
    {
      name: "code_review_config",
      roles: ["reviewer-manager"],
      description: "What code review is set to: the watched repos (each with its preset, class, tier rules, each tier's combos per moment, today's spend and its open PRs' tiers), the presets, the engines a combo may name (efforts, offered models), and any problem with the setting.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      run: async () => ({ setting: d.raw(), problems: readConfig(JSON.stringify(d.raw())).errors, repos: d.repos(), presets: PRESETS, engines: ENGINES }),
    },
    {
      name: "code_review_configure",
      roles: ["reviewer-manager"],
      description:
        "Change code review's setting in one reviewed settings change on your task (the kernel writes instance.yaml; the AI reviewer approves it; it applies within minutes). watch: repos to watch or change. Each PR head gets a risk tier (skip, trivial, standard, sensitive) from the repo's rules; each tier runs its own combos when a PR opens or enters it (on_open) and on each push (on_push, up to push_rounds). A repo starts from a preset (standard by default: trivial one cheap review, standard a cheap review and one push review, sensitive two strong reviewers), and by_tier changes a tier's fields over it (combos given whole). unwatch: repos to stop watching. A deeper look at one PR is code_review_run with the combos wanted, never a setting. Spend is bounded by the install-wide spend limits in Settings, not by code review: the owner changes those there. Reviewing forks or drafts automatically, a repo in a new org, any change to rules, repo_class, preset or by_tier (combos, push_rounds, a combo's mandatory: they decide what merges unattended), or a repo's ignore globs is the owner's to approve. Refused whole when the result wouldn't validate.",
      inputSchema: {
        type: "object",
        properties: {
          watch: { type: "array", items: REPO_ENTRY },
          unwatch: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
      run: async (a, caller) => {
        const { value, summary } = applyChange(d.raw(), a as Change);
        const changes = [{ kind: "setting", key: "code_review", value }];
        // The owner's own call (the Reviews page) only proposes: the board shows it and files it on his Save.
        if (caller.kind === "owner") return { changes: summary, _aidenhq: { settings_change: changes } };
        return { filed: await d.file(changes, caller.assertion ?? ""), changes: summary };
      },
    },
    {
      name: "code_review_overview",
      description: "The Reviews page's first read: the recent PR runs, the repo reviews, the watched repos (as run, with today's spend and their open PRs' tiers), what waits on the owner (needs: a held merge with its open finding, a fork PR nobody asked to review), the engines a combo may name, the active model provider, the presets and default tier rules, the setting and any problem with it.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      run: async () => ({ runs: d.runs({ target: "pr", limit: 300 }), batches: d.batches({ limit: 100 }), repos: d.repos(), needs: d.needs(), engines: ENGINES, provider: d.provider(), presets: PRESETS, default_rules: DEFAULT_RULES, setting: d.raw(), problems: readConfig(JSON.stringify(d.raw())).errors }),
    },
    {
      name: "code_review_run_detail",
      description: "One run with its review, its findings and their outcomes and, on a gated repo, the PR's merge gate: { id: cr-… }.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
      run: async (a) => {
        if (typeof a.id !== "string" || !/^cr-[0-9a-f]{12}$/.test(a.id)) throw new Error("id is a run id (cr-…)");
        return d.detail(a.id);
      },
    },
    {
      name: "code_review_report",
      description: "A finished repo review's report (markdown): { batch: b-… }.",
      inputSchema: { type: "object", properties: { batch: { type: "string" } }, required: ["batch"], additionalProperties: false },
      run: async (a) => {
        if (typeof a.batch !== "string" || !/^b-[0-9a-f]{12}$/.test(a.batch)) throw new Error("batch is a repo review id (b-…)");
        const markdown = d.report(a.batch);
        if (markdown === undefined) throw new Error(`no finished repo review ${a.batch}`);
        return { markdown };
      },
    },
    {
      name: "code_review_catalog",
      description: "The options a repo review can run on a repo at a commit (default: its default branch's head), and the commit: { repo: owner/name, commit? }.",
      inputSchema: { type: "object", properties: { repo: { type: "string" }, commit: { type: "string" } }, required: ["repo"], additionalProperties: false },
      run: async (a) => {
        if (typeof a.repo !== "string" || !REPO.test(a.repo)) throw new Error("repo is owner/name");
        return d.catalog({ repo: a.repo, ...(typeof a.commit === "string" && a.commit ? { commit: a.commit } : {}) });
      },
    },
    {
      name: "code_review_available",
      description: "Repos the owner's GitHub sign-in can read whose name holds q (the Reviews page's picker): { q? }.",
      inputSchema: { type: "object", properties: { q: { type: "string" } }, additionalProperties: false },
      run: async (a) => ({ repos: await d.available(typeof a.q === "string" ? a.q : "") }),
    },
    {
      name: "code_review_dismiss",
      description: "The owner's dismissal of an open finding, with his reason (it no longer holds the PR's merge; reported again later, it opens again): { repo, number, id, reason }. Only the owner's own call; an agent answers a finding with code_review_resolve.",
      inputSchema: { type: "object", properties: { repo: { type: "string" }, number: { type: "integer" }, id: { type: "string" }, reason: { type: "string" } }, required: ["repo", "number", "id", "reason"], additionalProperties: false },
      run: async (a, caller) => {
        if (caller.kind !== "owner") throw new Error("a dismissal is the owner's: record your answer with code_review_resolve");
        return d.dismiss({ ...a, by: "owner (board)" });
      },
    },
  ];
}
