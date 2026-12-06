// Cloudflare Radar's Zero Wire (briefings on critical CVEs and what is known about their exploitation), one entry per briefing.
const FEED_URL = "https://radar.cloudflare.com/security/zero-wire/rss";

export type Briefing = { guid: string; title: string; url: string | null; published: string | null; summary: string | null; cves: string[]; exploitation: string | null };

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", "#39": "'" };
const decode = (s: string): string => s.replace(/&(lt|gt|amp|quot|apos|#39);/g, (_m, e: string) => ENTITIES[e] ?? "");
const tag = (xml: string, name: string): string => new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml)?.[1] ?? "";
const plain = (html: string): string => decode(html.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const cap = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);

/** The feed's briefings; a briefing without a guid is skipped. */
export function parseFeed(xml: string): Briefing[] {
  if (!xml.includes("<rss")) throw new Error("zero wire feed is not RSS");
  const out: Briefing[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const item = m[1] ?? "";
    const guid = plain(tag(item, "guid"));
    if (!guid) continue;
    const body = plain(tag(item, "content:encoded"));
    const published = new Date(plain(tag(item, "pubDate")));
    const sentences = body.split(/(?<=[.!?])\s+/).filter((s) => /exploit|known exploited|\bKEV\b/i.test(s));
    const summary = cap(plain(tag(item, "description")), 1000);
    const exploitation = cap([...new Set(sentences)].join(" "), 2000);
    out.push({
      guid,
      title: plain(tag(item, "title")),
      url: plain(tag(item, "link")) || null,
      published: Number.isNaN(published.getTime()) ? null : published.toISOString(),
      summary: summary || null,
      cves: [...new Set(`${plain(tag(item, "title"))} ${body}`.match(/CVE-\d{4}-\d{4,}/g) ?? [])].sort(),
      exploitation: exploitation || null,
    });
  }
  return out;
}

export async function fetchFeed(): Promise<string> {
  const res = await fetch(FEED_URL, { headers: { "user-agent": "aidenhq-security-scan" }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`zero wire feed: HTTP ${res.status}`);
  return await res.text();
}
