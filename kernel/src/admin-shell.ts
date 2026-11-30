// The admin listener's page shell (admin.ts): a dark rail beside the content (the setup steps while the owner sets up, the
// tagline otherwise), one card per page, the design system's tokens (modules/apps-platform/design-system tokens.css values) in
// light and dark. No app nav or theme control: the page follows the board's stored theme (THEME_JS) or the device.
import { createHash } from "node:crypto";

export const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const hash = (js: string) => `'sha256-${createHash("sha256").update(js).digest("base64")}'`;

// The theme choice is this browser's (localStorage "aidenhq.theme": light or dark; absent follows the device), the same key and
// before-paint apply as the board's public/theme.js.
export const THEME_JS = `try{var t=localStorage.getItem("aidenhq.theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}`;
// A submitted form's button shows it is working (its data-pending text), so a slow step isn't clicked twice.
export const PEND_JS = `addEventListener("submit",function(e){var b=e.target.querySelector("button[data-pending]");if(b)setTimeout(function(){b.disabled=true;b.setAttribute("aria-busy","true");b.innerHTML='<span class="spin" aria-hidden="true"></span>'+b.dataset.pending},0)});`;
/** The CSP script-src of every page: these two scripts, by hash. */
export const SCRIPT_SRC = `${hash(THEME_JS)} ${hash(PEND_JS)}`;

const CSS = `:root{color-scheme:light dark;--font:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
--bg:light-dark(#f9f9fb,#111113);--surface:light-dark(#fff,#18191b);--surface-2:light-dark(#f0f0f3,#212225);--hover:light-dark(#e8e8ec,#272a2d);--line:light-dark(#d9d9e0,#363a3f);--line-strong:light-dark(#8b8d98,#696e77);
--text:light-dark(#1c2024,#edeef0);--muted:light-dark(#60646c,#b0b4ba);--accent:light-dark(#3b3be8,#4f4ff0);--accent-2:#7c3aed;--accent-soft:light-dark(#eeeefe,#1c1c4a);--accent-line:light-dark(#c9cbf7,#3d3d9e);--ink:light-dark(#3b3be8,#a9abff);
--ok:light-dark(#2a7e3b,#71d083);--ok-soft:light-dark(#e9f6e9,#1b2a1e);--ok-line:light-dark(#94ce9a,#366740);--info:light-dark(#113264,#70b8ff);--info-soft:light-dark(#e6f4fe,#0d2847);--info-line:light-dark(#8ec8f6,#205d9e);
--danger:light-dark(#ce2c31,#ff9592);--danger-soft:light-dark(#feebec,#3b1219);--shadow:0 1px 2px rgb(16 18 24/.05),0 4px 12px rgb(16 18 24/.06);--grad:linear-gradient(135deg,var(--accent-2),var(--accent));--ring:0 0 0 3px light-dark(rgb(59 59 232/.35),rgb(107 107 255/.5))}
[data-theme=light]{color-scheme:light}[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}body{margin:0;font:16px/1.5 var(--font);background:var(--bg);color:var(--text)}a{color:var(--ink);text-underline-offset:3px}
.shell{display:grid;grid-template-columns:minmax(300px,380px) 1fr;min-height:100vh}
.rail{background:#0b1020;color:#c3c8da;padding:32px 36px;display:flex;flex-direction:column;background-image:radial-gradient(520px 360px at 0% 0%,rgb(124 58 237/.34),transparent 70%),radial-gradient(480px 360px at 100% 100%,rgb(59 59 232/.28),transparent 70%)}
.brand{display:flex;align-items:center;gap:10px;font-weight:650;font-size:18px;color:#fff;letter-spacing:-.01em}.brand a{color:inherit;text-decoration:none}
.mark{width:32px;height:32px;border-radius:8px;background:linear-gradient(135deg,#7c3aed,#3b3be8);display:grid;place-items:center}
.railmid{flex:1;display:flex;flex-direction:column;justify-content:center;padding:32px 0}.kick{margin:0 0 20px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#a4abc4;font-weight:600}
.tag{font-size:28px;line-height:1.2;margin:0 0 12px;color:#fff;letter-spacing:-.02em;font-weight:650}.railsub{margin:0;max-width:30ch}.railfoot{margin:0;font-size:13px;color:#a4abc4;max-width:34ch}.railfoot a{color:#fff}
.steps{list-style:none;margin:0;padding:0}.steps li{display:flex;gap:14px;position:relative;padding-bottom:20px}.steps li:last-child{padding-bottom:0}
.steps li:not(:last-child)::before{content:"";position:absolute;left:13px;top:30px;bottom:2px;width:2px;background:#2b3250}.steps li.done:not(:last-child)::before{background:#5b5fd6}
.dot{flex:none;width:28px;height:28px;border-radius:8px;display:grid;place-items:center;font-size:13px;font-weight:600;border:1.5px solid #4a5173;color:#a4abc4}.done .dot{background:rgb(255 255 255/.14);border-color:transparent;color:#fff}.cur .dot{background:linear-gradient(135deg,#7c3aed,#3b3be8);border-color:transparent;color:#fff}
.lbl{display:flex;flex-direction:column;line-height:1.3;padding-top:3px}.lbl b{font-weight:600;font-size:15px}.lbl small{font-size:13px;color:#a4abc4;margin-top:2px}.cur .lbl b{color:#fff}.cur .lbl small{color:#c3c8da}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.main{display:flex;flex-direction:column;min-width:0}.mtop{display:none}
.content{flex:1;display:flex;align-items:flex-start;justify-content:center;padding:clamp(32px,10vh,96px) 40px 48px}
.col{width:100%;max-width:460px;display:flex;flex-direction:column;gap:24px}.col.mid{max-width:780px}.col.wide{max-width:980px}
h1{font-size:28px;line-height:1.2;letter-spacing:-.02em;margin:0;font-weight:650}h2{font-size:18px;margin:0}.lede{margin:8px 0 0;color:var(--muted);max-width:60ch}
.card{background:var(--surface);border:1px solid var(--line);border-radius:10px;box-shadow:var(--shadow);padding:28px;overflow-wrap:anywhere}.card>p{margin:0}
form.card,.form{display:flex;flex-direction:column;gap:18px}form{margin:0}
.f{display:flex;flex-direction:column;gap:6px;margin:0}.l{font-size:14px;font-weight:600}.l em{font-style:normal;font-weight:400;color:var(--muted);margin-left:6px}.h,.muted{font-size:13px;color:var(--muted)}
input,textarea,select{font:inherit;color:var(--text);background:var(--surface);border:1px solid var(--line-strong);border-radius:6px;min-height:44px;padding:0 12px;width:100%}textarea{padding:10px 12px}
input:focus-visible,textarea:focus-visible,select:focus-visible{outline:none;border-color:var(--accent);box-shadow:var(--ring)}input[readonly]{background:var(--surface-2);color:var(--muted)}input[type=checkbox],input[type=radio]{width:18px;min-height:18px;height:18px;accent-color:var(--accent);margin:0}
input.code{font:600 26px/1 var(--mono);letter-spacing:.35em;text-align:center;height:56px;padding:0 0 0 .35em}input.code::placeholder{letter-spacing:.35em;font-weight:400;color:var(--muted)}
.btn{font:inherit;font-weight:600;font-size:15px;display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:0 18px;border-radius:6px;border:1px solid var(--line-strong);background:var(--surface);color:var(--text);text-decoration:none;cursor:pointer}
.btn:hover{background:var(--hover)}.btn:focus-visible{outline:none;box-shadow:var(--ring)}.btn.primary{background:var(--grad);border-color:transparent;color:#fff}.btn.primary:hover{background:linear-gradient(135deg,#6d28d9,#2c2cd6)}
.btn[disabled]{background:var(--surface-2);color:var(--muted);border-color:var(--line);cursor:progress}.btn.block{width:100%}.btn.danger{color:var(--danger);border-color:var(--danger)}.btn.sm{min-height:36px;font-size:14px;justify-self:start;margin-top:8px}
.spin{width:14px;height:14px;border-radius:50%;border:2px solid var(--line-strong);border-top-color:var(--ink);animation:sp .8s linear infinite;flex:none}@keyframes sp{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.spin{animation:none}}
.foot{margin:0;font-size:14px;color:var(--muted)}.small{font-size:13px}.back{display:inline-flex;align-items:center;gap:6px;font-size:14px;color:var(--muted);text-decoration:none;align-self:flex-start;margin-bottom:-8px}.back:hover{color:var(--text)}
.err{color:var(--danger);background:var(--danger-soft);border-radius:6px;padding:10px 12px;margin:0;font-size:15px}.ok{color:var(--ok);background:var(--ok-soft);border:1px solid var(--ok-line);border-radius:6px;padding:10px 12px;margin:0}
.two{display:grid;grid-template-columns:1fr 1fr;gap:20px;align-items:start}
.qrcard{display:flex;flex-direction:column;align-items:center;gap:20px;text-align:center}.qr{width:200px;height:200px;border-radius:8px;border:1px solid var(--line);background:#fff;padding:6px}.qr svg{display:block;width:100%;height:100%}
.keybox{display:flex;flex-direction:column;gap:6px;width:100%}.key,.cmd,pre{font:500 14px/1.5 var(--mono);background:var(--surface-2);border:1px solid var(--line);border-radius:6px;padding:10px 12px;user-select:all;overflow-wrap:anywhere;display:block;margin:0;white-space:pre-wrap;color:var(--text)}.key{text-align:center;letter-spacing:.04em}
code{font-family:var(--mono);font-size:.92em;background:var(--surface-2);padding:1px 4px;border-radius:4px}
.how{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:10px;counter-reset:n}.how>li{color:var(--muted);font-size:15px;display:flex;gap:10px;counter-increment:n}
.how>li::before{content:counter(n);flex:none;width:22px;height:22px;border-radius:6px;background:var(--accent-soft);color:var(--ink);font-size:13px;font-weight:600;display:grid;place-items:center;margin-top:1px}
.how.num{gap:20px}.how.num>li{display:grid;grid-template-columns:22px 1fr;column-gap:12px;row-gap:2px}.how.num>li::before{grid-row:1 / span 4}.how.num>li>*{grid-column:2}.how.num>li>b{color:var(--text)}.how.num>li>span{font-size:14px}.how.num .f{margin-top:8px}
.pick{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px;align-items:stretch}.opt{display:flex;flex-direction:column;gap:8px;padding:24px}.opt p{margin:0;color:var(--muted);font-size:15px;flex:1}.opt form{margin-top:14px}.opt .btn{width:100%}
.optTop{display:flex;align-items:center;justify-content:space-between;min-height:24px}.badge{font-size:12px;font-weight:600;color:var(--ink);background:var(--accent-soft);border:1px solid var(--accent-line);border-radius:4px;padding:2px 8px}
.rec{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent),var(--shadow);background:linear-gradient(180deg,var(--accent-soft),var(--surface) 55%)}
.devcode{font:700 30px/1 var(--mono);letter-spacing:.12em;background:var(--surface-2);border:1px solid var(--line);border-radius:8px;padding:14px 18px;user-select:all;color:var(--text);text-align:center;margin-top:8px;display:block}
.wait{display:flex;align-items:center;gap:10px;padding:12px 14px;border-radius:8px;background:var(--surface-2);color:var(--muted);font-size:14px}
.infomark{width:48px;height:48px;border-radius:10px;display:grid;place-items:center;margin-bottom:18px;background:var(--info-soft);color:var(--info);border:1px solid var(--info-line)}
.expired .lede{margin:10px 0 24px}.expired .cmd{margin-top:8px}.expired .foot{border-top:1px solid var(--line);padding-top:16px;margin-top:20px}
details{font-size:14px;color:var(--muted)}summary{cursor:pointer;color:var(--ink);width:max-content;max-width:100%}details[open] summary{margin-bottom:8px}ul.plain{margin:0;padding-left:20px}
.content.bare{padding:16px}.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.choice{display:flex;gap:10px;align-items:center;font-size:15px}
@media(max-width:900px){.shell{grid-template-columns:1fr}.rail{display:none}
.mtop{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px 12px;padding:14px 16px;background:#0b1020;color:#c3c8da;background-image:radial-gradient(300px 120px at 0% 0%,rgb(124 58 237/.4),transparent 70%)}
.mtop .brand{font-size:16px}.mtop .mark{width:28px;height:28px}.mstep{margin:0;font-size:13px}.mhome{color:#fff;font-size:14px}.mstep span{color:#fff;font-weight:600;margin-left:6px}
.bar{flex-basis:100%;display:flex;gap:4px}.bar i{flex:1;height:4px;border-radius:2px;background:#2b3250}.bar i.d{background:#7c7fe8}.bar i.c{background:#fff}
.content{padding:24px 16px 32px}.card{padding:20px}.two{grid-template-columns:1fr}.col{gap:20px}h1{font-size:24px}.qr{width:180px;height:180px}.devcode{font-size:26px}}`;

const ICON = {
  mark: `<span class="mark" aria-hidden="true"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19L12 4l8 15M7.6 14h8.8"/></svg></span>`,
  check: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5"/></svg>`,
  back: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5L5.5 8 10 12.5"/></svg>`,
  ext: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 3.5H4A1.5 1.5 0 002.5 5v7A1.5 1.5 0 004 13.5h7a1.5 1.5 0 001.5-1.5V9.5M9.5 2.5h4v4M13.5 2.5L7.5 8.5"/></svg>`,
  clock: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
};
export const icon = ICON;

/** First-run setup: create the account, then the authenticator; Home (the board) follows. */
const STEPS = [["Account", "Create your login"], ["Authenticator", "Secure it with a code"]] as const;

export type ShellOpts = {
  /** The setup step this page is (1 or 2): the rail lists the steps. Absent: the tagline. */
  step?: 1 | 2;
  /** Column width: narrow forms (default), mid (two cards), wide (the provider cards). */
  width?: "mid" | "wide";
  /** The board's home, linked from the rail for a signed-in admin. */
  home?: string;
  head?: string;
  /** No rail or top bar: a page the board frames (/owner/message). */
  bare?: boolean;
};

/** A whole page: the rail (or the phone's top bar) and the content column. */
export function shell(title: string, inner: string, o: ShellOpts = {}): string {
  const brand = `<div class="brand">${ICON.mark}${o.home ? `<a href="${esc(o.home)}">AidenHQ</a>` : "<span>AidenHQ</span>"}</div>`;
  const steps = o.step
    ? `<ol class="steps" aria-label="Setup progress">${STEPS.map(([t, sub], i) => {
      const st = i + 1 < o.step! ? "done" : i + 1 === o.step ? "cur" : "todo";
      return `<li class="${st}"${st === "cur" ? ' aria-current="step"' : ""}><span class="dot">${st === "done" ? ICON.check : i + 1}</span><span class="lbl"><b>${t}</b><small>${sub}</small></span>${st === "done" ? '<span class="sr">completed</span>' : ""}</li>`;
    }).join("")}</ol>`
    : "";
  const rail = o.step
    ? `${brand}<div class="railmid"><p class="kick">First-time setup</p>${steps}</div><p class="railfoot">Self-hosted. Everything you set up stays on your server.</p>`
    : `${brand}<div class="railmid"><h2 class="tag">Your AI office, on your own server.</h2><p class="railsub">One manager you talk to, a team of agents behind it, all running on a server you own.</p></div><p class="railfoot">${o.home ? `<a href="${esc(o.home)}">Back to Home</a>` : "Self-hosted. Your data stays on your server."}</p>`;
  const top = o.step
    ? `<div class="mtop">${brand}<p class="mstep">Step ${o.step} of ${STEPS.length} <span>${STEPS[o.step - 1]![0]}</span></p><div class="bar" aria-hidden="true">${STEPS.map((_, i) => `<i class="${i + 1 < o.step! ? "d" : i + 1 === o.step ? "c" : ""}"></i>`).join("")}</div></div>`
    : `<div class="mtop">${brand}${o.home ? `<a class="mhome" href="${esc(o.home)}">Home</a>` : ""}</div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script>${THEME_JS}</script>${o.head ?? ""}<title>${esc(title)} · AidenHQ</title><style>${CSS}</style><script>${PEND_JS}</script></head><body>${o.bare ? `<main class="content bare"><div class="col">${inner}</div></main>` : `<div class="shell"><aside class="rail">${rail}</aside><div class="main">${top}<main class="content"><div class="col${o.width ? ` ${o.width}` : ""}">${inner}</div></main></div></div>`}</body></html>`;
}

/** A page's heading and its one-line lede. */
export const hd = (h: string, p?: string) => `<header><h1>${h}</h1>${p ? `<p class="lede">${p}</p>` : ""}</header>`;
