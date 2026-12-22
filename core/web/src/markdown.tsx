import DOMPurify from "dompurify";
import { NEEDS_YOU } from "../../sdk/src/state-names";
import { Marked, marked } from "marked";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { Output } from "./kernel";
import { slackAppLink } from "./slack";

let appHosts: Record<string, Record<string, string>> = {};
let hostsVersion = 0;
const hostListeners = new Set<() => void>();
/** Per connection, host → the vendor's id, from the board: links to those hosts open the vendor's app, without a tab. Markdown already on screen renders again. */
export function setAppHosts(hosts: Record<string, Record<string, string>>) {
  if (JSON.stringify(hosts) === JSON.stringify(appHosts)) return;
  rendered.clear();
  appHosts = hosts;
  hostsVersion++;
  for (const l of hostListeners) l();
}
const onHosts = (l: () => void) => (hostListeners.add(l), () => void hostListeners.delete(l));
const hostsNow = () => hostsVersion;

/**
 * Rendered HTML by prefix and text, shared by every view: reopening a chat, or a row React mounts again, skips parsing and
 * sanitising. Bounded; the oldest entries go first.
 */
const rendered = new Map<string, string>();
const RENDERED_MAX = 1_500;

// Task text comes from Slack, email and meetings: untrusted. Render Markdown, then sanitise; no
// images (tracking pixels), forms or styles. Links open in a new tab without a referrer.
// Table parts keep their roles. A plain table (body rows, no spanning cells, no links in its header) also labels each cell
// with its column's header and gets md-stack, so a phone shows it as one block per row.
const TABLE_ROLES: Record<string, string> = { TABLE: "table", THEAD: "rowgroup", TBODY: "rowgroup", TR: "row", TH: "columnheader", TD: "cell" };
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  const role = TABLE_ROLES[node.tagName];
  if (role) {
    node.setAttribute("role", role);
    if (node.tagName === "TABLE") {
      const heads = [...node.querySelectorAll("thead th")].map((th) => th.textContent?.trim() ?? "");
      const plain = heads.length > 0 && !node.querySelector("thead a, [colspan], [rowspan]") && node.querySelector("tbody td");
      if (plain) {
        node.classList.add("md-stack");
        for (const td of node.querySelectorAll<HTMLTableCellElement>("tbody td")) {
          const head = heads[td.cellIndex];
          if (head) td.setAttribute("data-label", head);
        }
      }
    }
    return;
  }
  if (node.tagName === "A") openLink(node);
});

/** Where a rendered link goes: a task reference stays in the board, a Slack permalink opens the Slack app, any other link a new tab. */
export function openLink(node: Element) {
  const href = node.getAttribute("href") ?? "";
  if (href.startsWith("#/")) return;
  const app = slackAppLink(href, appHosts.slack ?? {});
  if (app) {
    node.setAttribute("href", app);
    node.setAttribute("title", href);
    return;
  }
  node.setAttribute("target", "_blank");
  node.setAttribute("rel", "noopener noreferrer");
}

// Fenced blocks (opened at a line start, closed by the same fence) and inline code spans (a span never crosses a blank line): their text stays exactly as written.
const CODE = /(?<![^\n]) {0,3}(`{3,}|~{3,})[\s\S]*?(?:\n {0,3}\1|$)|(`+)(?:(?!\n\n)[\s\S])*?\2/g;

/** "PEN-12" in text → a link that opens that task on the board; never inside a URL, a link's destination or code. */
function linkTasks(md: string, prefix: string): string {
  if (!prefix) return md;
  const re = new RegExp(`(^|[^\\w\\[/#-])(${prefix}-\\d+)\\b(?!\\])`, "g");
  const link = (text: string) => text.replace(re, (match: string, pre: string, ref: string, offset: number) => (inDestination(text, offset + pre.length) ? match : `${pre}[${ref}](#/t/${ref})`));
  let out = "";
  let last = 0;
  for (const m of md.matchAll(CODE)) {
    out += link(md.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + link(md.slice(last));
}

/** The character at `at` sits in a URL (…/PEN-12) or a Markdown link's destination ([text](PEN-12)): leave it as written. */
function inDestination(md: string, at: number): boolean {
  let start = at;
  while (start > 0 && !/\s/.test(md[start - 1]!)) start--;
  const word = md.slice(start, at);
  if (/^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)/i.test(word) || word.includes("://")) return true;
  return md.lastIndexOf("](", at) > md.lastIndexOf(")", at);
}

// Words from outside that are not HTML (a question that names `<owner>/<repo>`): an HTML tag in them is the text it was written as.
const escapeHtml = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// An image stays out (no loading from outside), but its description and address stay readable: a link with the alt text.
const literal = new Marked({
  gfm: true,
  breaks: true,
  renderer: { html: ({ text }) => escapeHtml(text), image: ({ href, text }) => `<a href="${escapeHtml(href).replace(/"/g, "&quot;")}">${escapeHtml(text || href)}</a>` },
});

function renderMarkdown(md: string, prefix: string, plainHtml: boolean): string {
  const source = linkTasks(md, prefix);
  const options = { gfm: true, breaks: true, async: false } as const;
  const html = plainHtml ? literal.parse(source, options) : marked.parse(source, options);
  return DOMPurify.sanitize(html, { FORBID_TAGS: ["img", "style", "form", "input", "button", "iframe", "video", "audio", "svg"], FORBID_ATTR: ["style"] });
}

// ------------------------------------------------------------ task references show their status

type Ref = { status: "open" | "waiting_owner" | "done" | "cancelled"; title: string };
const STATUS_WORD: Record<Ref["status"], string> = { open: "Open", waiting_owner: NEEDS_YOU, done: "Done", cancelled: "Stopped" };
const refs = new Map<string, { at: number; ref: Ref | null }>();

/** Status and title for task identifiers, from a short client cache or one /api/refs call. */
async function lookup(ids: string[]): Promise<void> {
  const missing = ids.filter((id) => {
    const hit = refs.get(id);
    return !hit || Date.now() - hit.at > 30_000;
  });
  if (!missing.length) return;
  // The route reads 100 ids and 2,000 characters at a time: a miss is cached only for a batch that was answered.
  for (let i = 0; i < missing.length; i += 50) {
    const batch = missing.slice(i, i + 50);
    // Best effort, outside `api`: a decoration never waits out a restart or holds up the Board's Reconnecting line.
    const res = await fetch(`/api/refs?ids=${encodeURIComponent(batch.join(","))}`);
    if (!res.ok) continue;
    const found: Output<"GET /api/refs"> = await res.json();
    for (const id of batch) refs.set(id, { at: Date.now(), ref: found[id] ?? null });
  }
}

function decorate(root: HTMLElement) {
  for (const a of root.querySelectorAll<HTMLAnchorElement>('a[href^="#/t/"]')) {
    const ref = refs.get(a.getAttribute("href")!.slice(4))?.ref;
    if (!ref) continue;
    if (ref.status === "done" || ref.status === "cancelled") a.dataset.status = ref.status;
    a.title = `${STATUS_WORD[ref.status]} · ${ref.title}`;
  }
}

/** `plainHtml`: raw HTML in the text shows as the characters it was written with, for words a person must read as written. */
export function Markdown({ text, prefix, className = "", plainHtml = false }: { text: string; prefix: string; className?: string; plainHtml?: boolean }) {
  const hosts = useSyncExternalStore(onHosts, hostsNow);
  const html = useMemo(() => {
    const key = `${plainHtml ? "plain" : "html"}\u0000${prefix}\u0000${text}`;
    let out = rendered.get(key);
    if (out === undefined) {
      out = renderMarkdown(text, prefix, plainHtml);
      if (rendered.size >= RENDERED_MAX) rendered.delete(rendered.keys().next().value!);
      rendered.set(key, out);
    }
    return out;
  }, [text, prefix, plainHtml, hosts]);
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = el.current;
    if (!root) return;
    const ids = [...new Set([...root.querySelectorAll('a[href^="#/t/"]')].map((a) => a.getAttribute("href")!.slice(4)))];
    if (!ids.length) return;
    decorate(root);
    let live = true;
    lookup(ids).then(() => live && decorate(root), () => {});
    return () => {
      live = false;
    };
  }, [html]);
  if (!text.trim()) return null;
  return <div ref={el} className={`md ${className}`} dangerouslySetInnerHTML={{ __html: html }} />;
}
