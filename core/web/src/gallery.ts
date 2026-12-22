// The services Connections offers. A `url` row is an MCP server that registers this install itself at sign-in: adding a
// service is adding a row (then `bun scripts/logos.ts` if it names a new logo). A `module` row is a service one of the
// official modules covers: it leads to that module's page. List only servers whose public sign-in metadata shows that
// sign-in works from any self-hosted address with nothing to register first (and whose docs name no allowlist).
export type Service = { name: string; about: string; /** `<set>:<icon>` of @iconify-json; without one, a letter tile. */ logo?: string } & (
  | { url: string; auth: "oauth" }
  | { module: string }
);

const mcp = (name: string, about: string, url: string, logo?: string): Service => ({ name, about, url, auth: "oauth", ...(logo ? { logo } : {}) });
const own = (name: string, about: string, module: string, logo?: string): Service => ({ name, about, module, ...(logo ? { logo } : {}) });

export const SERVICES: readonly Service[] = [
  own("Google", "Mail, calendar, docs and files", "google", "logos:google-icon"),
  own("Slack", "Messages and channels", "slack", "logos:slack-icon"),
  own("GitHub", "Code and pull requests", "github", "logos:github-icon"),
  own("Notion", "Pages and databases", "notion", "logos:notion-icon"),
  own("Linear", "Issues and projects", "linear", "logos:linear-icon"),
  own("Jira and Confluence", "Tickets and wiki pages", "jira", "logos:jira"),
  own("Microsoft 365", "Outlook, calendar and files", "microsoft", "logos:microsoft-icon"),
  own("HubSpot", "Customers and deals", "hubspot", "simple-icons:hubspot"),
  own("Telegram", "Your own chats", "telegram", "logos:telegram"),
  own("WhatsApp", "Your own chats", "whatsapp", "logos:whatsapp-icon"),
  own("Telegram bot", "Chat with Aiden in Telegram", "channel-telegram", "logos:telegram"),
  own("Glean", "Search across work apps", "glean"),
  own("Grafana", "Dashboards and alerts", "grafana", "logos:grafana"),
  own("ClickHouse", "Query your data", "clickhouse", "simple-icons:clickhouse"),
  own("Lightdash", "Charts and metrics", "lightdash"),
  own("Primer", "Shared documents", "primer"),
  mcp("Airtable", "Tables and records", "https://mcp.airtable.com/mcp", "logos:airtable"),
  mcp("Apollo", "Sales contacts and outreach", "https://mcp.apollo.io/mcp"),
  mcp("Attio", "Customer records", "https://mcp.attio.com/mcp"),
  mcp("Brex", "Company spending", "https://api.brex.com/mcp", "simple-icons:brex"),
  mcp("Cal.com", "Bookings and availability", "https://mcp.cal.com/mcp"),
  mcp("Close", "Sales pipeline", "https://mcp.close.com/mcp", "logos:close"),
  mcp("Cloudflare", "Websites and domains", "https://mcp.cloudflare.com/mcp", "logos:cloudflare-icon"),
  mcp("Fireflies", "Meeting transcripts", "https://api.fireflies.ai/mcp"),
  mcp("Granola", "Meeting notes", "https://mcp.granola.ai/mcp"),
  mcp("Jotform", "Forms and answers", "https://mcp.jotform.com/"),
  mcp("Klaviyo", "Email marketing", "https://mcp.klaviyo.com/mcp"),
  mcp("Mercury", "Business banking", "https://mcp.mercury.com/mcp"),
  mcp("Netlify", "Sites and deploys", "https://netlify-mcp.netlify.app/mcp", "logos:netlify-icon"),
  mcp("Otter", "Meeting transcripts", "https://mcp.otter.ai/mcp"),
  mcp("PayPal", "Payments and invoices", "https://mcp.paypal.com/mcp", "logos:paypal"),
  mcp("Semrush", "Search and traffic figures", "https://mcp.semrush.com/v1/mcp", "simple-icons:semrush"),
  mcp("Sentry", "App errors", "https://mcp.sentry.dev/mcp", "logos:sentry-icon"),
  mcp("Shortcut", "Product work", "https://mcp.shortcut.com/mcp", "simple-icons:shortcut"),
  mcp("Stripe", "Payments and customers", "https://mcp.stripe.com", "simple-icons:stripe"),
  mcp("Tally", "Forms and answers", "https://api.tally.so/mcp"),
  mcp("Todoist", "Your to-do lists", "https://ai.todoist.net/mcp", "logos:todoist-icon"),
  mcp("Webflow", "Website content", "https://mcp.webflow.com/mcp", "simple-icons:webflow"),
  mcp("Wix", "Website and shop", "https://mcp.wix.com/mcp", "simple-icons:wix"),
  mcp("Zapier", "Actions in thousands of apps", "https://mcp.zapier.com/api/v1/connect", "logos:zapier-icon"),
];

/** The row for a connection: its module's, or the one at its address. */
export const serviceFor = (module: string, url?: string) => SERVICES.find((s) => ("module" in s ? s.module === module : s.url === url));
