// The Settings door's pages (#/settings/<key>) and which core settings each owns. A module's own settings are edited on that
// module's page, never here: GENERAL_KEYS keeps the few that live on these pages off their module's Settings tab.

export const CATEGORIES = [
  { key: "general", name: "General", group: "You" },
  { key: "notifications", name: "Notifications", group: "You" },
  { key: "accounts", name: "Accounts and devices", group: "You" },
  { key: "model", name: "Model and provider", group: "Agents" },
  { key: "autonomy", name: "Autonomy", group: "Agents" },
  { key: "spend", name: "Spend", group: "Agents" },
  { key: "skills", name: "Skills", group: "Agents" },
  { key: "updates", name: "Updates", group: "System" },
  { key: "access", name: "Board access", group: "System" },
] as const;
export type Category = (typeof CATEGORIES)[number]["key"];
export const isCategory = (s: string | null | undefined): s is Category => CATEGORIES.some((c) => c.key === s);

/** The settings each page edits, in row order. */
export const PAGE_SETTINGS = {
  general: ["owner_name", "owner_email", "timezone", "time_format"],
  notifications: ["channels", "push_decide", "notify_fyi", "summon", "agent_signature"],
  model: ["model_provider", "model_picks"],
  autonomy: ["autonomy"],
  spend: ["spend_day_usd", "spend_month_usd", "task_usd"],
  skills: ["agent_skills_all"],
  updates: ["auto_update"],
  access: ["exposure"],
} as const satisfies Partial<Record<Category, readonly string[]>>;
/** The settings kept under a page's collapsed Advanced row. */
export const ADVANCED_SETTINGS = { access: ["computers_max"] } as const satisfies Partial<Record<Category, readonly string[]>>;

/** Every setting a page here owns: kept off its module's Settings tab. */
export const GENERAL_KEYS = new Set<string>([...Object.values(PAGE_SETTINGS).flat(), ...Object.values(ADVANCED_SETTINGS).flat()]);
