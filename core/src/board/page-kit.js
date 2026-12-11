// The view's half of the MCP Apps bridge (JSON-RPC 2.0 over postMessage to window.parent) and the small helpers every module page uses.
let next = 1;
const waiting = new Map();
const send = (method, params) => new Promise((ok, ko) => { const id = next++; waiting.set(id, { ok, ko }); parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*"); });
const notify = (method, params) => parent.postMessage({ jsonrpc: "2.0", method, params }, "*");
const theme = (ctx) => { for (const [k, v] of Object.entries(ctx?.styles?.variables ?? {})) if (v) document.documentElement.style.setProperty(k, v); if (ctx?.theme) document.documentElement.style.colorScheme = ctx.theme; };
// The part of this frame the host shows (host context frameViewport, in this frame's coordinates): the board shows the frame inline in its own scrolling page, so innerHeight runs far below the fold.
let frameViewport = null, mpOpen = null;
const hostContext = (ctx) => { if (ctx?.frameViewport) frameViewport = ctx.frameViewport; theme(ctx); };
addEventListener("message", (e) => {
  if (e.source !== parent) return;
  // Host theme or visible slice changed: restyle; re-place an open picker while its trigger is in sight, close it once scrolled out.
  if (e.data?.method === "ui/notifications/host-context-changed") { hostContext(e.data.params); mpOpen?.keep?.(); return; }
  // The host is about to save: settle the page's own draft first (its debounced edits run and the proposals they queue are answered).
  // The flush runs on a timer, never inside the message dispatch: a page's own ui/flush listener (a field the kit doesn't debounce)
  // has then run its edit and queued it, whatever order the listeners were added in.
  if (e.data?.method === "ui/flush") {
    const id = e.data.id;
    setTimeout(() => flush().then(() => parent.postMessage({ jsonrpc: "2.0", id, result: {} }, "*"), (err) => parent.postMessage({ jsonrpc: "2.0", id, error: { code: -32000, message: String(err?.message ?? err) } }, "*")), 0);
    return;
  }
  const w = waiting.get(e.data?.id);
  if (!w) return;
  waiting.delete(e.data.id);
  e.data.error ? w.ko(new Error(e.data.error.message)) : w.ok(e.data.result);
});
// In the owner's Claude the host fences every string the tool answers as untrusted data: read the value out of the fence (it still only ever reaches the page as text).
const unfence = (v) => typeof v === "string" ? (v.match(/^<untrusted-data[^>]*>([\s\S]*)<\/untrusted-data>$/)?.[1] ?? v).replace(/&lt;(\/?untrusted-data)/gi, "<$1") : Array.isArray(v) ? v.map(unfence) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unfence(x)])) : v;
const tool = async (name, args) => { const r = await send("tools/call", { name, arguments: args }); if (r?.isError) throw new Error(r.content?.[0]?.text ?? "failed"); return unfence(r.structuredContent ?? {}); };
new ResizeObserver(() => { const r = document.body.getBoundingClientRect(); notify("ui/notifications/size-changed", { width: Math.ceil(r.width), height: Math.ceil(r.height) }); }).observe(document.body);
const ask = (text) => send("ui/message", { role: "user", content: [{ type: "text", text }] });
const $ = (id) => document.getElementById(id);
const h = (tag, props, ...kids) => { const el = Object.assign(document.createElement(tag), props); el.append(...kids.filter((k) => k !== null)); return el; };
const say = (t, err) => { $("note").textContent = t; $("note").className = err ? "note err" : "note"; };
// Proposal requests run one after another, so the last answer is the latest draft (the host shows each answer as the proposal).
let queue = Promise.resolve();
const inOrder = (fn) => (queue = queue.then(fn, fn));
// A page's debounced edits, run by the host's ui/flush before it saves: later(fn, ms) replaces a pending run of the same fn, unlater(fn)
// cancels it, and flush() runs them now, then resolves once the proposal queue behind them is drained. Pages that debounce their own
// fields (a day number) call later() so a Save pressed as they type still carries what is on screen.
const laterRuns = new Map();
const later = (fn, ms) => { clearTimeout(laterRuns.get(fn)); laterRuns.set(fn, setTimeout(() => { laterRuns.delete(fn); fn(); }, ms)); };
const unlater = (fn) => { clearTimeout(laterRuns.get(fn)); laterRuns.delete(fn); };
const flush = async () => {
  const runs = [...laterRuns];
  laterRuns.clear();
  for (const [fn, t] of runs) { clearTimeout(t); fn(); }
  // A refused proposal says so on the page itself; allSettled waits for the queue either way, and the loop repeats if a run added more.
  let settled;
  do { settled = queue; await Promise.allSettled([settled]); } while (settled !== queue);
};
const proposed = (r) => say(`Changes are proposed; Save in the bar above applies them. ${(r.changes ?? []).join("; ")}.`);
const setSwitch = (b, on) => b.setAttribute("aria-checked", String(!!on));
const toggle = (on, label, fn) => { const b = h("button", { className: "sw", role: "switch", ariaLabel: label }); setSwitch(b, on); b.addEventListener("click", fn); return b; };
// A link: the frame can't navigate, so a click asks the host (ui/open-link); only http(s) addresses are links.
const link = (url, text) => {
  if (!/^https?:\/\//i.test(String(url ?? ""))) return h("span", { textContent: text ?? String(url ?? "") });
  const a = h("a", { href: url, textContent: text ?? url, className: "lnk", rel: "noopener noreferrer" });
  const open = (e) => { e.preventDefault(); send("ui/open-link", { url }).catch((err) => say(err.message, true)); };
  a.addEventListener("click", open); a.addEventListener("auxclick", open);
  return a;
};
// A small safe markdown built from text nodes only (nothing in the source is ever HTML); a table or quote shows as preformatted text.
const mdInline = (text) => {
  const out = [], re = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*\s][^*]*)\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let i = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > i) out.push(text.slice(i, m.index));
    out.push(m[1] !== undefined ? h("code", { textContent: m[1] }) : m[2] !== undefined ? h("b", { textContent: m[2] }) : m[3] !== undefined ? h("i", { textContent: m[3] }) : link(m[5], m[4]));
    i = re.lastIndex;
  }
  if (i < text.length) out.push(text.slice(i));
  return out;
};
const md = (src) => {
  const root = h("div", { className: "md" }), lines = String(src ?? "").replace(/\r/g, "").split("\n");
  let para = [], list = null, i = 0;
  const flush = () => { if (para.length) root.append(h("p", {}, ...mdInline(para.join(" ")))); para = []; list = null; };
  while (i < lines.length) {
    const l = lines[i];
    if (/^```/.test(l)) { flush(); const code = []; for (i++; i < lines.length && !/^```/.test(lines[i]); i++) code.push(lines[i]); i++; root.append(h("pre", { textContent: code.join("\n") })); continue; }
    const hd = /^(#{1,6})\s+(.*)$/.exec(l), li = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(l);
    if (hd) { flush(); root.append(h(`h${Math.min(6, hd[1].length + 2)}`, {}, ...mdInline(hd[2]))); }
    else if (li) { const kind = /\d/.test(li[2]) ? "ol" : "ul"; if (!list || list.kind !== kind) { para.length && flush(); list = { kind, el: h(kind, {}) }; root.append(list.el); } list.el.append(h("li", { style: li[1].length ? `margin-left:${Math.min(6, li[1].length / 2) * 14}px` : "" }, ...mdInline(li[3]))); }
    else if (/^\s*\|/.test(l) || /^>/.test(l)) { flush(); const rows = []; for (; i < lines.length && (/^\s*\|/.test(lines[i]) || /^>/.test(lines[i])); i++) rows.push(lines[i]); root.append(h("pre", { textContent: rows.join("\n") })); continue; }
    else if (!l.trim()) flush();
    else { list = null; para.push(l.trim()); }
    i++;
  }
  flush();
  return root;
};
// Help "?" beside a label: help(label, text, { options: { value: meaning }, current, note }). One shared tooltip (role=tooltip), placed inside the frame so no card clips it; call closeHelp() when a render replaces the buttons.
const tipEl = h("div", { id: "tip", className: "tip", role: "tooltip", hidden: true });
document.body.append(tipEl);
let tipFor = null, tipPinned = false;
const closeHelp = () => { tipEl.hidden = true; if (tipFor) tipFor.btn.setAttribute("aria-expanded", "false"); tipFor = null; tipPinned = false; };
const openHelp = (btn, c) => {
  if (tipFor && tipFor.btn !== btn) closeHelp();
  tipFor = { btn, c }; btn.setAttribute("aria-expanded", "true");
  tipEl.replaceChildren(h("p", { textContent: c.text }), ...(c.options ? [h("dl", {}, ...Object.entries(c.options).flatMap(([v, m]) => [h("dt", { textContent: v, className: String(v) === String(c.current) ? "cur" : "" }), h("dd", { textContent: m })]))] : []), ...(c.note ? [h("p", { className: "fine", textContent: c.note })] : []));
  tipEl.hidden = false;
  const b = btn.getBoundingClientRect(), t = tipEl.getBoundingClientRect(), vw = innerWidth, vh = innerHeight;
  const below = b.bottom + 6 + t.height <= vh || (b.top - 6 - t.height < 0 && vh - b.bottom >= b.top);
  tipEl.style.left = `${Math.max(8, Math.min(b.left + b.width / 2 - t.width / 2, vw - t.width - 8))}px`;
  tipEl.style.top = `${Math.max(4, Math.min(below ? b.bottom + 6 : b.top - 6 - t.height, vh - t.height - 4))}px`;
};
addEventListener("keydown", (e) => { if (e.key === "Escape") closeHelp(); });
addEventListener("pointerdown", (e) => { if (tipFor && e.target !== tipFor.btn) closeHelp(); });
addEventListener("resize", closeHelp);
let helpN = 0;
const help = (label, text, more = {}) => {
  const c = { text, ...more }, btn = h("button", { type: "button", className: "q", textContent: "?", ariaLabel: `About ${label}` });
  const did = `hd${++helpN}`, desc = [text, ...Object.entries(more.options ?? {}).map(([v, m]) => `${v}: ${m}`), more.note].filter(Boolean).join(" ");
  const dsc = h("span", { id: did, hidden: true, textContent: desc });
  btn.setAttribute("aria-describedby", did); btn.setAttribute("aria-expanded", "false");
  btn.addEventListener("mouseenter", () => openHelp(btn, c));
  btn.addEventListener("mouseleave", () => { if (!tipPinned) closeHelp(); });
  btn.addEventListener("focus", () => openHelp(btn, c));
  btn.addEventListener("blur", closeHelp);
  btn.addEventListener("click", () => { if (tipFor?.btn === btn && tipPinned) closeHelp(); else { openHelp(btn, c); tipPinned = true; } });
  return h("span", { className: "hd" }, more.bare ? null : label, btn, dsc);
};
const ago = (iso) => { const s = (Date.now() - Date.parse(iso)) / 1000; if (!(s >= 0)) return ""; const [n, u] = s < 90 ? [0, ""] : s < 5400 ? [Math.round(s / 60), "minute"] : s < 172800 ? [Math.round(s / 3600), "hour"] : [Math.round(s / 86400), "day"]; return u ? `${n} ${u}${n === 1 ? "" : "s"} ago` : "just now"; };
// Settings drawers: editor({ kind: select | checks | list | num | text, label, value, values, titles, f, set }); list: one item per line; num: blank = null; set(value, live) runs as you type (live: no redraw) and on change.
// keepFocus(render) restores focus to the control with the same data-f after a render.
// soon(fn): run fn after the current event and after a pressed pointer is released (a redraw between press and click loses the click); a newer soon of the same fn replaces a pending one.
let pointerDown = false, queued = null;
for (const [e, v] of [["pointerdown", true], ["pointerup", false], ["pointercancel", false]]) addEventListener(e, () => { pointerDown = v; }, true);
const soon = (fn) => { queued = fn; const go = () => setTimeout(() => { if (queued === fn) { queued = null; fn(); } }, 0); if (pointerDown) addEventListener("pointerup", go, { once: true }); else go(); };
const cancelSoon = () => { queued = null; };
const keepFocus = (fn) => { const f = document.activeElement?.dataset?.f; fn(); if (f) document.querySelector(`[data-f="${CSS.escape(f)}"]`)?.focus(); };
const lines = (t) => t.split("\n").map((s) => s.trim()).filter(Boolean);
const editor = (k) => {
  const fire = (el, ev, get) => el.addEventListener(ev, () => { const v = get(); if (v !== undefined) k.set(v); });
  if (k.kind === "checks") return h("div", { className: "checks" }, ...k.values.map((v) => { const c = h("input", { type: "checkbox", checked: (k.value ?? []).includes(v), title: k.titles?.[v] }); c.dataset.f = `${k.f}:${v}`; c.addEventListener("change", () => k.set(k.values.filter((x) => x === v ? c.checked : (k.value ?? []).includes(x)))); return h("label", {}, c, v); }));
  if (k.kind === "seg") return h("div", { className: "seg", role: "radiogroup", ariaLabel: k.label }, ...k.values.map((v, i) => { const b = h("button", { type: "button", role: "radio", textContent: v, title: k.titles?.[v] }); b.setAttribute("aria-checked", String(v === k.value)); b.tabIndex = v === k.value ? 0 : -1; b.dataset.v = v; b.dataset.f = `${k.f}:${v}`; b.addEventListener("click", () => { if (v !== k.value) k.set(v); });
    b.addEventListener("keydown", (e) => { const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]; if (d) { e.preventDefault(); const n = (i + d + k.values.length) % k.values.length; e.currentTarget.parentNode.children[n].focus(); k.set(k.values[n]); } }); return b; }));
  if (k.kind === "chips") {
    // One entry per chip; Enter (or leaving the box) adds what is typed; a multi-line paste adds one chip per line, and in an unordered list (no k.dups) a comma-separated one too (a comma inside {braces} stays). k.dups allows repeats (an ordered list).
    let items = k.value ?? [];
    const inp = h("input", { type: "text", ariaLabel: k.label, placeholder: k.placeholder ?? "Add one, press Enter", autocomplete: "off", spellcheck: false });
    inp.dataset.f = k.f;
    const put = (list) => { items = list; k.set(list); };
    // A list pasted as lines or commas; a comma inside {braces} (nested too) or [brackets] belongs to a glob.
    const splitList = (t) => { const out = [""]; let d = 0; for (const c of t) { if (c === "{" || c === "[") d++; else if ((c === "}" || c === "]") && d) d--; if (c === "\n" || (c === "," && !d)) out.push(""); else out[out.length - 1] += c; } return out; };
    // What is typed is part of the draft before Enter, so a proposal made as the owner types (and Save) already carries it. `taken` is the
    // entry a removal already put in the list while the box still shows it: it is never added a second time (an ordered list allows dups).
    let taken = null;
    // A `taken` entry is only skipped while a chip still carries it; once that chip is removed the text is pending again.
    const pending = () => { const v = inp.value.trim(); if (v && taken === v && !items.includes(v)) taken = null; return v && v !== taken && (k.dups || !items.includes(v)) ? [...items, v] : items; };
    const add = (vs) => { inp.value = ""; const was = taken; taken = null; const more = vs.map((x) => x.trim()).filter((x, i, all) => x && x !== was && (k.dups || (!items.includes(x) && all.indexOf(x) === i))); if (more.length) put([...items, ...more]); };
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); add([inp.value]); } else if (e.key === "Backspace" && !inp.value && items.length) put(items.slice(0, -1)); });
    inp.addEventListener("paste", (e) => { const t = e.clipboardData?.getData("text") ?? ""; if (!/[\n,]/.test(t)) return; e.preventDefault(); const all = inp.value.slice(0, inp.selectionStart) + t + inp.value.slice(inp.selectionEnd); add(k.dups ? all.split("\n") : splitList(all)); });
    // What is typed is proposed with the list as you type (no redraw, so the caret stays): Save always carries it, with or without Enter.
    const typing = () => { if (inp.isConnected) k.set(pending(), true); };
    inp.addEventListener("input", () => { if (inp.value.trim() !== taken) taken = null; later(typing, 200); });
    // Leaving the box commits what is typed to the draft at once: the control that took focus may redraw the page before the pause ends.
    inp.addEventListener("blur", () => { unlater(typing); typing(); });
    // Removing a chip keeps what is typed but not yet added: it is a chip of the same draft, so a save after the click does not drop it,
    // and `taken` keeps a second removal or a late debounce from adding it again.
    return h("div", { className: "chips" }, ...items.map((x, i) => { const b = h("button", { type: "button", className: "x", ariaLabel: `Remove ${x}`, textContent: "\u00d7" }); b.addEventListener("click", () => { const v = inp.value.trim(), list = pending(); if (v && list.length > items.length) taken = v; put(list.filter((_, j) => j !== i)); }); return h("span", { className: "chip", title: x }, h("span", { textContent: x }), b); }), inp);
  }
  const el = k.kind === "select" ? h("select", { ariaLabel: k.label }, ...k.values.map((v) => h("option", { value: v, textContent: v, title: k.titles?.[v], selected: v === k.value })))
    : k.kind === "list" ? h("textarea", { rows: Math.min(6, Math.max(2, (k.value ?? []).length)), value: (k.value ?? []).join("\n"), ariaLabel: k.label, spellcheck: false })
    : h("input", { type: "text", value: k.value ?? "", ariaLabel: k.label, autocomplete: "off", spellcheck: false, placeholder: k.placeholder ?? (k.kind === "num" ? "unlimited" : "") });
  el.dataset.f = k.f;
  // A text control proposes as you type (after a short pause, without a redraw, so the caret stays) and again on change, so the proposal the host shows is the latest by the time Save is pressed.
  const read = (quiet) => k.kind === "list" ? lines(el.value) : k.kind === "num" ? (el.value.trim() === "" ? null : Number.isInteger(Number(el.value)) && Number(el.value) >= 0 ? Number(el.value) : (quiet || say("Use a whole number, or leave it blank.", true), undefined)) : el.value;
  const typing = () => { const v = read(true); if (v !== undefined) k.set(v, true); };
  if (k.kind !== "select") el.addEventListener("input", () => later(typing, 200));
  el.addEventListener("change", () => { unlater(typing); const v = read(false); if (v !== undefined) k.set(v); });
  return el;
};
const fld = (label, text, more, ed, ...meta) => h("div", { className: "fld" }, h("div", { className: "fl" }, help(label, text, more)), ed, h("div", { className: "meta" }, ...meta.filter((m) => m)));
const linkBtn = (text, fn) => { const b = h("button", { type: "button", className: "link", textContent: text }); b.addEventListener("click", fn); return b; };
// Model picker: a module page picks a model with this, never a <datalist>, a bare text input or a <select> of ids. e.g.
//   modelPicker({ label: "Reviewer 1 model", value: c.model, models: engine.models, suggested: engine.models[0], custom: true, none: "The repo's default", onChange: (id) => set({ model: id }) })
// The twin of the board's ModelPicker.tsx: searchable popover (a card or dialog can't clip it), Recommended first, then the latest aliases, then by provider (older versions of a model only when searched). The full catalog is the board's own (host request aidenhq/models, asked when a picker first opens, kept per page); while it loads, or if it can't be read, the page's own `models` are all there is. modelPicker({ label, value, models, onChange, recommended, suggested, none, custom, usable, name }) returns the element.
//   models       ids, or { id, name?, provider?, meta? } (a name and provider are made from the id when absent); listed even when the catalog lacks them
//   recommended  ids listed first (default: all of models); the rest are grouped by provider
//   suggested    the id that carries the "Suggested" tag
//   none         words for "no model" (a first row that picks ""; the trigger says them while the value is blank)
//   custom       a typed id that is not listed can be used as it is (a "Use ..." row)
//   usable(id)   whether the active provider can run that id: the list and the typed "Use" row offer only ids it can run, so a click
//                and Enter both pick a model the page will accept
//   name         the name of the hidden input that carries the chosen id (for a page that submits a form)
const MP_WORDS = { gpt: "GPT", glm: "GLM", deepseek: "DeepSeek", openai: "OpenAI", qwen: "Qwen", llm: "LLM", ai: "AI" };
const MP_VENDORS = { openai: "OpenAI", deepseek: "DeepSeek", "x-ai": "xAI", "meta-llama": "Meta", mistralai: "Mistral", moonshotai: "Moonshot AI", "z-ai": "Z.ai" };
const mpShort = (id) => String(id ?? "").replace(/^~/, "");
const mpName = (id) => mpShort(id).split("/").pop().split(":")[0].replace(/-latest$/, "").split("-").reduce((out, w) => {
  if (/^\d{1,2}$/.test(w) && /^\d+(\.\d+)*$/.test(out[out.length - 1] ?? "")) out[out.length - 1] += `.${w}`; else out.push(w);
  return out;
}, []).map((w) => MP_WORDS[w.toLowerCase()] ?? w.replace(/^./, (c) => c.toUpperCase())).join(" ");
const mpProvider = (id) => { const v = mpShort(id).split("/"); return v.length > 1 ? MP_VENDORS[v[0]] ?? v[0].replace(/^./, (c) => c.toUpperCase()) : ""; };
let mpN = 0, mpCatalog = null;
// The board's catalog, asked once per page (a failed or empty read is asked again at the next open). A catalog model's name drops the provider prefix the catalog carries ("OpenAI: GPT"), as ModelPicker.tsx does.
const mpLoad = () => (mpCatalog ??= send("aidenhq/models", {}).then((r) => {
  if (!r?.models?.length) throw new Error("empty");
  return r.models.map((m) => ({ id: m.id, name: String(m.name ?? "").replace(/^[^:]+:\s*/, "") || mpName(m.id), provider: mpProvider(m.id), meta: [m.context ? (m.context >= 1e6 ? `${Number((m.context / 1e6).toFixed(1))}M` : `${Math.round(m.context / 1e3)}k`) : "", `$${mpPrice(m.in)} / $${mpPrice(m.out)}`].filter(Boolean).join(" · "), created: m.created ?? "", cat: true }));
}).catch(() => { mpCatalog = null; return []; }));
const mpPrice = (n) => (n === 0 ? "0" : n >= 10 ? String(Math.round(n)) : String(Number(n.toPrecision(2))));
// A model's family: its id without version numbers and dates, so the newest of a family shows and older versions wait for a search (model-catalog.ts `family`).
const mpFamily = (id) => { const [name = "", variant = ""] = mpShort(id).split(":"), [vendor = "", ...rest] = name.split("/"); return `${vendor}/${rest.join("/").split("-").filter((t) => !/^(v?\d+(\.\d+)*|\d{8})$/.test(t)).join("-")}${variant && `:${variant}`}`; };
// A manual popover stays open by itself: the open picker closes on a press elsewhere, a scroll or resize of the page, and when the frame loses focus.
addEventListener("pointerdown", (e) => { if (mpOpen && !mpOpen.has(e.target)) mpOpen.close(false); }, true);
addEventListener("resize", () => mpOpen?.close(false));
addEventListener("blur", () => mpOpen?.close(false));
addEventListener("scroll", (e) => { if (mpOpen && !mpOpen.has(e.target)) mpOpen.close(false); }, true);
// A phone keyboard shrinks the visual viewport without a window resize (opening the picker focuses its search box): re-place the open
// panel then, so it keeps to what is actually in sight rather than the size it had before the keyboard rose.
visualViewport?.addEventListener("resize", () => mpOpen?.keep?.());
const modelPicker = (k) => {
  const uid = `mp${++mpN}`;
  const own = (k.models ?? []).map((m) => (typeof m === "string" ? { id: m } : m)).map((m) => ({ ...m, name: m.name ?? mpName(m.id), provider: m.provider ?? mpProvider(m.id) }));
  const rec = new Set(k.recommended ?? own.map((r) => r.id));
  // The page's models first, then the catalog's; a model shows once, as the page named it.
  let rows = own, cat = [];
  const info = (id) => rows.find((r) => r.id === id) ?? { id, name: mpName(id), provider: mpProvider(id) };
  let value = k.value ?? "", query = "", act = 0, items = [];
  const trigger = h("button", { type: "button", className: "mp-trigger" });
  trigger.dataset.f = k.label; trigger.setAttribute("aria-haspopup", "listbox"); trigger.setAttribute("aria-expanded", "false"); trigger.setAttribute("aria-controls", `${uid}-list`);
  const field = h("input", { type: "hidden", name: k.name ?? "" });
  const paint = () => {
    const cur = value ? info(value) : null, none = k.none ?? "Choose a model";
    trigger.replaceChildren(h("span", { className: "mp-tn" }, h("b", { className: cur ? "" : "mp-none", textContent: cur ? cur.name : none }), cur ? h("span", { textContent: mpShort(value) }) : null), h("span", { className: "mp-chev", ariaHidden: "true" }));
    trigger.setAttribute("aria-label", `${k.label}: ${cur ? cur.name : none}`);
    field.value = value;
  };
  const input = h("input", { type: "text", className: "mp-q", placeholder: "Search by name, id or provider", ariaLabel: "Search models", autocomplete: "off", spellcheck: false });
  input.setAttribute("role", "combobox"); input.setAttribute("aria-controls", `${uid}-list`); input.setAttribute("aria-expanded", "true");
  const list = h("ul", { className: "mp-list", id: `${uid}-list`, role: "listbox", ariaLabel: k.label });
  const foot = h("span", {});
  const panel = h("div", { className: "mp-panel" }, h("div", { className: "mp-search" }, h("span", { className: "mp-mag", ariaHidden: "true" }), input), list, h("div", { className: "mp-foot" }, foot));
  panel.setAttribute("popover", "manual");
  // A sticky group heading (`.mp-head`, ~28px tall) sits over the list's top edge, so a row brought to "nearest" would hide under it;
  // scroll by hand with that inset, and likewise keep the row off the bottom edge.
  const HEAD_INSET = 30;
  const reveal = (li) => {
    const box = list.getBoundingClientRect(), r = li.getBoundingClientRect();
    if (r.top < box.top + HEAD_INSET) list.scrollTop -= box.top + HEAD_INSET - r.top;
    else if (r.bottom > box.bottom) list.scrollTop += Math.min(r.bottom - box.bottom, r.top - box.top - HEAD_INSET);
  };
  const mark = (scroll) => {
    [...list.querySelectorAll(".mp-opt")].forEach((li, i) => { li.dataset.active = String(i === act); });
    const li = list.querySelector(`#${uid}-o${act}`);
    if (li) { input.setAttribute("aria-activedescendant", li.id); if (scroll) reveal(li); } else input.removeAttribute("aria-activedescendant");
  };
  const build = () => {
    const q = query.trim().toLowerCase(), typed = query.trim(), fits = (id) => !k.usable || k.usable(id), hit = rows.filter((r) => fits(r.id) && (!q || `${r.name} ${r.id} ${r.provider}`.toLowerCase().includes(q)));
    const groups = [{ title: "Recommended", rs: hit.filter((r) => rec.has(r.id)) }], by = new Map();
    // Catalog models by provider, newest first, the "~…-latest" aliases in a group of their own; older versions of a family wait for a search.
    const byNew = (a, b) => b.created.localeCompare(a.created) || a.id.localeCompare(b.id), left = hit.filter((x) => !rec.has(x.id)), rest = [...left.filter((x) => !x.cat), ...left.filter((x) => x.cat).sort(byNew)], newest = new Map();
    // The newest of a family is judged over the whole usable catalog, so a recommended newest doesn't make its older sibling look new.
    for (const r of cat.filter((x) => fits(x.id) && !x.id.startsWith("~")).sort(byNew)) if (!newest.has(mpFamily(r.id))) newest.set(mpFamily(r.id), r.id);
    for (const r of rest) {
      if (!q && r.cat && !r.id.startsWith("~") && newest.get(mpFamily(r.id)) !== r.id) continue;
      const g = r.id.startsWith("~") ? "Latest aliases" : r.provider || "Other";
      by.set(g, [...(by.get(g) ?? []), r]);
    }
    if (by.has("Latest aliases")) groups.push({ title: "Latest aliases", rs: by.get("Latest aliases") });
    for (const p of [...by.keys()].filter((x) => x !== "Latest aliases").sort()) groups.push({ title: p, rs: by.get(p) });
    items = [];
    if (k.none && !q) items.push({ id: "", label: k.none, none: true });
    for (const g of groups) for (const r of g.rs) items.push({ ...r, group: g.title });
    if (k.custom && typed && fits(typed) && !items.some((r) => r.id === typed || mpShort(r.id) === typed)) items.push({ id: typed, label: `Use "${typed}"`, custom: true });
    act = q ? 0 : Math.max(0, items.findIndex((i) => i.id === value));
    const kids = []; let last = null;
    items.forEach((it, i) => {
      if (it.group && it.group !== last) { kids.push(h("li", { className: "mp-head", role: "presentation", textContent: it.group })); }
      if (it.group) last = it.group;
      const on = !it.custom && it.id === value;
      const li = h("li", { className: "mp-opt", id: `${uid}-o${i}`, role: "option" }, h("span", { className: "mp-check" }, on ? h("span", { className: "mp-tick" }) : null),
        ...(it.label ? [h("span", { className: it.none ? "mp-nm mp-none" : it.custom ? "mp-nm mp-use" : "mp-nm", textContent: it.label })]
          : [h("span", { className: "mp-nm", textContent: it.name }), it.id === k.suggested ? h("i", { className: "mp-sug", textContent: "Suggested" }) : null, h("span", { className: "mp-id", textContent: mpShort(it.id) }), it.meta ? h("span", { className: "mp-meta", textContent: it.meta }) : null]));
      li.setAttribute("aria-selected", String(on));
      li.addEventListener("pointermove", () => { if (act !== i) { act = i; mark(false); } });
      li.addEventListener("click", () => pick(it.id));
      kids.push(li);
    });
    if (!items.length) kids.push(h("li", { className: "mp-empty", role: "presentation", textContent: `No model matches "${typed}".` }));
    list.replaceChildren(...kids);
    const n = items.filter((i) => !i.label).length;
    foot.textContent = `${n} model${n === 1 ? "" : "s"}`;
    mark(true);
  };
  // The frame's visible slice (host frameViewport), not its document: the board shows the frame inline, so innerHeight may be far below the fold; without it the whole frame is shown. A phone keyboard shrinks the visual viewport without changing innerHeight, so the slice also ends there.
  const viewport = () => {
    const vv = visualViewport, top = Math.max(frameViewport?.top ?? 0, vv?.offsetTop ?? 0), vvBottom = (vv?.offsetTop ?? 0) + (vv?.height ?? innerHeight);
    const hostBottom = frameViewport ? frameViewport.top + frameViewport.height : innerHeight;
    return { top, bottom: Math.min(hostBottom, vvBottom), width: Math.min(innerWidth, frameViewport?.width ?? innerWidth) };
  };
  const place = () => {
    const v = viewport(), b = trigger.getBoundingClientRect(), vw = v.width, narrow = vw <= 560, w = narrow ? vw - 16 : Math.min(560, vw - 16);
    // Room under the trigger to the visible edge and above it to the top (a keyboard-covered trigger counts as at the slice's bottom); open where the panel fits (300px), else on the larger side.
    const below = v.bottom - b.bottom - 8, edge = Math.min(b.top, v.bottom), above = edge - v.top - 8, down = below >= 300 || below >= above, room = Math.max(160, down ? below : above);
    Object.assign(panel.style, { width: `${w}px`, left: `${narrow ? 8 : Math.max(8, Math.min(b.left, vw - w - 8))}px`, maxHeight: `${Math.min(room, 420)}px`, top: down ? `${b.bottom + 4}px` : "auto", bottom: down ? "auto" : `${innerHeight - edge + 4}px` });
  };
  // After the host page moved, an open picker stays only while its trigger is visible: a clamped panel beside nothing would let Enter pick a model the owner can't see.
  const keep = () => {
    if (!isOpen()) return;
    const v = viewport(), b = trigger.getBoundingClientRect();
    // A phone keyboard only lifts the bottom of the slice: while the search field is focused, a trigger under it keeps its picker open.
    if (b.bottom <= v.top || (b.top >= v.bottom && document.activeElement !== input)) close(false); else place();
  };
  const isOpen = () => panel.matches(":popover-open");
  const close = (refocus) => {
    if (!isOpen()) return;
    panel.hidePopover(); trigger.setAttribute("aria-expanded", "false"); if (mpOpen?.close === close) mpOpen = null; if (refocus) trigger.focus();
  };
  const open = () => {
    mpOpen?.close(false); mpOpen = { close, keep, has: (n) => panel.contains(n) || trigger.contains(n) }; query = ""; input.value = ""; build(); place();
    panel.showPopover(); trigger.setAttribute("aria-expanded", "true"); input.focus(); mark(true);
    // The catalog lands into the open list (the typed search kept); a closed picker only takes it for its trigger's name.
    mpLoad().then((all) => {
      if (!all.length) return;
      const ids = new Set(own.map((r) => r.id));
      cat = all; rows = [...own, ...all.filter((r) => !ids.has(r.id))]; paint();
      // The list changes under the cursor: the highlighted model stays highlighted.
      if (isOpen()) { const was = items[act]?.id; build(); const i = items.findIndex((x) => x.id === was); if (i >= 0) { act = i; mark(true); } }
    });
  };
  const refocus = () => { if (!trigger.isConnected && document.activeElement === document.body) document.querySelector(`.mp-trigger[data-f="${CSS.escape(k.label)}"]`)?.focus(); };
  const pick = (id) => { const same = id === value; value = id; paint(); close(true); if (same) return; k.onChange?.(id); refocus(); setTimeout(refocus, 0); };
  trigger.addEventListener("click", () => (isOpen() ? close(true) : open()));
  trigger.addEventListener("keydown", (e) => { if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (!isOpen()) open(); } });
  input.addEventListener("input", () => { query = input.value; build(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (items.length) { act = (act + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length; mark(true); } }
    else if (e.key === "Enter") {
      e.preventDefault();
      const it = items[act];
      if (it) pick(it.id);
    }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(true); }
    else if (e.key === "Tab") close(false);
  });
  paint();
  return h("div", { className: `mp${k.className ? ` ${k.className}` : ""}` }, trigger, field, panel);
};
// Handshake with the host, then the page's own first load. The host context says where the page was opened (hostContext.route: the part of the address after the page's own).
const start = async (name, load) => {
  // appCapabilities.flush: this kit answers the host's ui/flush, so the board that serves this page can settle the draft before Save.
  const init = await send("ui/initialize", { appInfo: { name, version: "1" }, appCapabilities: { flush: true }, protocolVersion: "2026-01-26" });
  hostContext(init.hostContext);
  notify("ui/notifications/initialized", {});
  load(init.hostContext);
};
// repoName:begin (the copy of the SDK's repoName, core/sdk/src/repo-ref.ts: one table test runs both)
const repoName = (input) => {
  if (typeof input !== "string") return undefined;
  const s = input.trim();
  if (!s || /\s/.test(s)) return undefined;
  const url = s.match(/^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])(.+)$/i);
  if (!url && /[:@]/.test(s.replace(/#\d+$/, ""))) return undefined;
  const parts = (url?.[1] ?? s).replace(/[?#].*$/, "").split("/");
  while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  if (parts.some((p) => /^(?:\.|%2e){1,2}$/i.test(p))) return undefined;
  const [owner, rawName, ...rest] = parts;
  const name = rawName?.replace(/\.git$/, "");
  const PART = /^[\w.-]{1,100}$/;
  const PAGES = ["tree", "blob", "pull", "pulls", "issues", "commit", "commits", "compare", "actions", "releases", "tags", "branches", "wiki", "settings", "blame", "raw", "labels", "milestones", "projects", "security", "pulse", "graphs", "discussions"];
  if (owner === undefined || name === undefined || !PART.test(owner) || !PART.test(name)) return undefined;
  if (rest.length > 0 && (!url || !PAGES.includes(rest[0] ?? ""))) return undefined;
  return `${owner}/${name}`;
};
const REPO_EXAMPLE = "acme/api or https://github.com/acme/api";
// repoName:end
