import type { SettingDecl } from "./decide.ts";

/** The core's own settings, kept from the kernel's settings.json (company_name, backup_repository and admin_hostname are retired). */
export const CORE_SETTINGS: Record<string, SettingDecl> = {
  owner_name: {
    title: "Your name",
    doc: "The owner's name: handbooks say \"the owner\", and one line names them.",
    required: true,
  },
  owner_email: {
    title: "Board sign-in email",
    doc: "The owner's board account (the only one setup creates, ops/setup.sh).",
    // The AI reviewer reads an agent's change (owner, 2026-12-07: owner cards only for autonomy, spend, access and the signature).
    authority: true,
    required: true,
  },
  timezone: {
    title: "Timezone",
    doc: "The instance's timezone (schedules and the owner's day).",
    type: "timezone",
    // It sets the spend day's midnight, so the AI reviewer reads an agent's change.
    authority: true,
    required: true,
    apply: "host",
  },
  time_format: {
    title: "Time format",
    doc: "How times read to the owner, on the board and in what the agents say: 12h = \"8:00 PM\" (the default), 24h = \"20:00\". Machine values (ISO timestamps, wake_at's \"YYYY-MM-DD HH:MM\", logs) stay 24-hour either way.",
    default: "12h",
    values: ["12h", "24h"],
  },
  instance_name: {
    title: "Instance name",
    doc: "Short name of this AidenHQ.",
    install: true,
  },
  autonomy: {
    title: "Autonomy",
    doc: "Tiered approvals: \"off\" = every write is the owner's card, the AI reviewer reading Tier 1 first (its reject is final; also the pause switch); \"tier0\" = Tier 0 runs at once and the AI reviewer only comments on Tier 1; \"full\" = the reviewer decides Tier 1. A new install starts at full (ops/setup.sh writes it).",
    default: "full",
    values: ["off", "tier0", "full"],
    writers: ["owner"],
  },
  exposure: {
    title: "Board access",
    doc: "How the board is reached, and so what the host firewall opens on the public interface (ops/vm/public-fw.sh): public = HTTPS on 443 (tcp 22, 443); tailscale = the tailnet (tcp 22, udp 41641); cloudflare = a Cloudflare tunnel on the owner's domain (tcp 22), local = loopback through an SSH tunnel (tcp 22 only); gateway = a hosted instance behind its platform's ingress (the gate is its one target; docs/design/hosted.md). Unset = tailscale; ops/setup.sh writes it. A change reaches the firewall when ops/vm/setup.sh runs again (root).",
    values: ["public", "tailscale", "cloudflare", "local", "gateway"],
    writers: ["owner"],
    apply: "host",
  },
  login: {
    title: "Board sign-in",
    doc: "accounts: the board's own accounts (password and an authenticator). oidc: one company identity provider signs the owner in, bound to its issuer and the owner's subject (oidc_*; no password, no authenticator, no other account). The client secret is the vault secret oidc_client_secret.",
    default: "accounts",
    values: ["accounts", "oidc"],
    writers: ["owner"],
    install: true,
  },
  oidc_issuer: {
    title: "OIDC issuer",
    doc: "login oidc: the issuer URL of the identity provider (its discovery document is at /.well-known/openid-configuration). A sign-in counts only when the ID token's iss is exactly this.",
    pattern: "^https://[^\\s/]+(/[^\\s?#]*)?$",
    when: { login: "oidc" },
    writers: ["owner"],
    install: true,
  },
  oidc_client_id: {
    title: "OIDC client id",
    doc: "login oidc: this instance's client id at the identity provider.",
    pattern: "^[A-Za-z0-9._~-]{1,200}$",
    when: { login: "oidc" },
    writers: ["owner"],
    install: true,
  },
  oidc_owner_subject: {
    title: "OIDC owner subject",
    doc: "login oidc: the `sub` of the one person who may sign in. Only this subject from oidc_issuer becomes the owner's account.",
    pattern: "^[\\x21-\\x7e]{1,255}$",
    when: { login: "oidc" },
    writers: ["owner"],
    install: true,
  },
  oidc_redirect_uri: {
    title: "OIDC redirect address",
    doc: "login oidc: where the identity provider returns, registered exactly at the provider. Either this instance's own https://<sign-in host>/auth/oidc/callback, or a shared relay's address (e.g. https://auth.example.com/callback): the relay forwards `code` and `state` to the origin `state` names (docs/design/access.md#oidc-sign-in).",
    pattern: "^https://[^\\s/]+(/[^\\s?#]*)?$",
    when: { login: "oidc" },
    writers: ["owner"],
    install: true,
  },
  oidc_require_mfa: {
    title: "OIDC sign-in needs a second factor",
    doc: "login oidc: the provider's app policy requires a multi-factor step, and the ID token must record it: a sign-in whose `amr` names only a password (or has none) and whose `acr` is 0 is refused, so a policy that fell back to a password can't open the owner's fully enrolled session. Turn it off only for a provider that offers MFA but records nothing in `amr`/`acr`.",
    type: "boolean",
    default: true,
    when: { login: "oidc" },
    writers: ["owner"],
    install: true,
  },
  domain: {
    title: "Domain",
    doc: "Exposure cloudflare only: the zone on the owner's Cloudflare account everything is served under, one label deep (ops/setup.sh --exposure cloudflare --domain writes it with board_hostname board.<domain>, admin_hostname signin.<domain>, app_login password and the tunnel in edge). scripts/edge.ts adds the module door at door.<domain> and every app's door at <app>.<domain> through one *.<domain> rule to the gate.",
    writers: ["owner"],
    install: true,
    apply: "host",
  },
  board_hostname: {
    title: "Board hostname",
    doc: "Exposure cloudflare only: the board's own hostname on the Cloudflare tunnel (setup writes board.<domain>), behind board sign-in (password and authenticator) with no Cloudflare Access in front, the same exposure as public mode. Needs settings.edge (the tunnel) and admin_hostname; scripts/edge.ts adds the ingress rule to 127.0.0.1:3121 and refuses a hostname an app or My apps already uses.",
    writers: ["owner"],
    install: true,
    apply: "host",
  },
  app_login: {
    title: "App sign-in",
    doc: "How people other than the owner sign in to a shared app (its host on the Board's apps page): password = an AidenHQ account, handed over from the board's sign-in; access = Cloudflare Access (access_team, and each host's audience tag); header-jwt = a front door's signed identity header (app_identity, and each host's audience). The owner opens every app, and an app's door, by the board's sign-in.",
    default: "password",
    values: ["password", "access", "header-jwt"],
    writers: ["owner"],
  },
  access_team: {
    title: "Cloudflare Access team",
    doc: "app_login access, or a password host with an audience tag: the Access team domain (<team>.cloudflareaccess.com) whose signed tokens the gate checks.",
    pattern: "^[a-z0-9-]+\\.cloudflareaccess\\.com$",
    writers: ["owner"],
  },
  app_identity: {
    title: "Front door identity",
    doc: "app_login header-jwt: the front door's signed identity header, as { header, issuer, jwks_url, auth_method? } (ES256 tokens for each host's audience; auth_method, when set, must match the token's).",
    type: "object",
    when: { app_login: "header-jwt" },
    writers: ["owner"],
  },
  my_apps: {
    title: "My apps",
    doc: "The shared host that lists the apps a signed-in person can open, as { host, aud? } (host: a lowercase DNS name, such as aidenhq-apps.app.example.com; aud: its audience under Cloudflare Access or the front door, needed with app_login access or header-jwt). Signing in is the same as on an app's host. Unset: no My apps page.",
    type: "object",
    writers: ["owner"],
  },
  app_front: {
    title: "Front door address",
    doc: "app_login header-jwt: where the front door reaches the apps gate, as <tailnet IPv4>:<port> (such as 100.64.0.1:8445). The server listens there, on its tailnet address only, in every exposure mode; the front door sends each shared host's name and its signed identity header (app_identity). Unset: no front door listener.",
    pattern: "^100\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}:\\d{4,5}$",
    writers: ["owner"],
    apply: "host",
  },
  computers_max: {
    title: "Computers for agent jobs",
    doc: "How many computers agent jobs run at once, 1 to 64: the kernel's job admission reads it (config/computers.json max). Unset: the host's RAM in GB divided by 1.5, within 4 to 64 (8 GB: 5, 16 GB: 10, 32 GB: 21, 64 GB: 42), worked out when the config is compiled.",
    min: 1,
    max: 64,
    whole: true,
  },
  summon: {
    title: "Summon agents",
    doc: "Summon a teammate from your own chats: \"cc Aria\", \"@Aria\" or \"Aria@AidenHQ\" in a message you write on a connected account (Slack, Telegram, or an email you send from your connected Gmail, in your own words above any quoted history) gives that teammate the message and the conversation as a task, and it answers there from your account, signed as itself (agent_signature; in email, a reply-all in the thread). Off: those messages go to triage like any other. docs/superpowers/specs/2026-11-28-summon-agents-design.md.",
    default: "on",
    values: ["on", "off"],
  },
  agent_signature: {
    title: "Agent signature",
    doc: "The line every message an agent sends to people ends with: an email, a Slack or Telegram message from your account, a summoned teammate's reply ({agent} is its name; markdown links render in each chat's own markup). Code appends it; drafts and what you send yourself carry none. Never empty: it tells the other person an AI wrote it, and it keeps a teammate from reading its own reply as a new summons.",
    default: "Sent by {agent} from [AidenHQ](https://aidenhq.ai)",
    writers: ["owner"],
  },
  auto_update: {
    title: "Install updates automatically",
    doc: "Release installs only (instance.yaml release: from the official distro repo): on, a newer release is verified and installed at night (02:00-05:00, settings.timezone), and rolled back if its health check fails; off, the owner is only told and installs it with Update now (Settings > Instance). An instance that pins product by hand never updates itself. docs/design/release-updates.md.",
    default: "on",
    values: ["on", "off"],
    // The AI reviewer reads an agent's change (owner, 2026-12-07: owner cards only for autonomy, spend, access and the signature).
    authority: true,
    apply: "host",
  },
  spend_day_usd: {
    title: "Daily spend limit",
    doc: "The install's spend limit on every model call (agents, checks, reviews, CI, everything the gateway meters), USD per day (midnight in the owner's timezone). Past it every call is refused and the owner is told once. Raising it is the owner's.",
    default: 50,
    min: 0,
    max: 100000,
    exclusiveMin: true,
    writers: ["owner"],
  },
  spend_month_usd: {
    title: "Monthly spend limit",
    doc: "The install's spend limit on every model call, USD per calendar month (the owner's). Past it every call is refused and the owner is told once. Raising it is the owner's.",
    default: 1000,
    min: 0,
    max: 100000,
    exclusiveMin: true,
    writers: ["owner"],
  },
  task_usd: {
    title: "Per-task spend limit",
    doc: "The most an agent's model calls on one task may spend, USD (a chat or routine task: per owner's day). Past it the task's calls are refused and whoever asked for the task is told. Raising it is the owner's.",
    default: 20,
    min: 0,
    max: 100000,
    exclusiveMin: true,
    writers: ["owner"],
  },
  owner_profile: {
    title: "Owner profile",
    doc: "What the agents know about the owner: role, preferences, standing directions. The core keeps it current as decisions are recorded.",
    type: "string",
    default: "",
    max: 20000,
    writers: ["core.record_decision"],
  },
  deadman_url: {
    title: "Dead-man check URL",
    doc: "A https:// address the host pings while healthy, so an outside monitor can alert when it stops.",
    type: "url",
    // The AI reviewer reads an agent's change (owner, 2026-12-07: owner cards only for autonomy, spend, access and the signature).
    authority: true,
    apply: "host",
  },
  organisation: {
    title: "Organisation",
    doc: "The organisation whose shared sign-in apps the connections use (an organisation id from the marketplace); empty = your own apps.",
    default: "",
    // The AI reviewer reads an agent's change; every change swaps the sign-in clients' secrets (owner, 2026-12-07: owner cards only for autonomy, spend, access and the signature).
    authority: true,
  },
  model_provider: {
    title: "Model provider",
    doc: "Which provider runs the agents: openrouter, chatgpt or claude.",
    default: "openrouter",
    values: ["openrouter", "chatgpt", "claude"],
    // The AI reviewer reads an agent's change (owner, 2026-12-07: owner cards only for autonomy, spend, access and the signature).
    authority: true,
  },
  channels: {
    title: "Message channels",
    doc: "The channel modules a notice to the owner tries, in order: the first connected one that delivers it gets it, and the one the owner last wrote from goes first. Unconnected ones are skipped; a silent channel (one that never rings, like WhatsApp on the owner's own account) goes last for decisions and alerts.",
    default: ["slack", "channel-telegram", "channel-push", "whatsapp"],
    pattern: "^[a-z][a-z0-9-]{0,62}$",
    // The AI reviewer reads an agent's change (owner, 2026-12-07: owner cards only for autonomy, spend, access and the signature).
    authority: true,
  },
  notify_fyi: {
    title: "FYI messages",
    doc: "info notices (news to read later, fyi): send = in the 9:00 digest with done results; mute = not sent (the agents' notify_recent still lists them). Decisions, alerts and reports are never muted.",
    default: "send",
    values: ["send", "mute"],
  },
  teams: {
    title: "Agent teams",
    doc: "Teams of agents: each `<name>: { template: <module>.<agent>, members: { <key>: { name, repos?, model?, reasoning_effort?, max_parallel?, handbook? } }, defaults?, routing?: { weights: { repo, continuity, load } } }`. Every member is an agent copied from the template; work given to the template goes to the member whose repos match, then the one that worked on the same parent or repo lately, then the least loaded.",
    type: "object",
    default: {},
    // The AI reviewer reads an agent's change (owner, 2026-12-07: owner cards only for autonomy, spend, access and the signature).
    authority: true,
  },
  push_decide: {
    title: "Phone approvals",
    doc: "What Approve and Reject on a phone notification may decide: all; standard (everything but changes to settings, modules and agents); none (the notification only opens the card). A paired device deciding any other way is held to it too.",
    default: "all",
    values: ["all", "standard", "none"],
    // The AI reviewer reads an agent's change (owner, 2026-12-07: owner cards only for autonomy, spend, access and the signature).
    authority: true,
  },
  model_picks: {
    title: "Model picks",
    doc: "Per-provider model overrides: a map keyed by provider, each with optional default, checker, advisor and chat.",
    type: "object",
    default: {},
    // The AI reviewer reads an agent's change (owner, 2026-12-07: owner cards only for autonomy, spend, access and the signature).
    authority: true,
  },
};

/** The core's own writer tools, named in a setting's `writers`. */
export const CORE_WRITE_TOOLS = ["core.record_decision"];
