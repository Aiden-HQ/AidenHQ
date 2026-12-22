import { defineModule, describeTool, Refused, z, type HostApi } from "@aidenhq/core-sdk";
import { ViewerId } from "./contract.ts";
import { finish, forget, giveBack, handToOwner, onCore, onDue, pageState, step, take } from "./control.ts";
import { HANDOFF_KINDS } from "./store.ts";

// The browser module's worker: the agents' steps, the owner's page actions, and the work pass that keeps the service, the waiting tasks
// and the stored holder in line (control.ts). What an agent types is passed to the service and kept out of every message here.

type Page = Awaited<ReturnType<typeof step>>;
/** How much of a page's snapshot one answer carries, as the JSON the model reads (cut at 16,000 characters). */
const SNAPSHOT_PART = 12_000;
const shown = (p: Page, from = 0) => {
  const { snapshot, ...page } = p;
  if (snapshot === undefined) return page;
  let end = Math.min(from + SNAPSHOT_PART, snapshot.length);
  for (let size; (size = JSON.stringify(snapshot.slice(from, end)).length) > SNAPSHOT_PART + 2; ) end = from + Math.floor(((end - from) * SNAPSHOT_PART) / size);
  return { ...page, snapshot: snapshot.slice(from, end), ...(snapshot.length > end ? { more: `this is part of the page: browser_snapshot with from ${end} reads on` } : {}) };
};

const Ref = z.string().regex(/^@?e\d+$/, "a ref from the latest snapshot, like @e12").describe("the element's ref from your latest snapshot, like @e12");
const none = z.strictObject({});
const tool = <S extends z.ZodType>(description: string, input: S, run: (a: z.output<S>, ctx: HostApi) => Promise<unknown>) => ({
  description,
  input,
  // Refused, never a plain error: arguments that do not fit did nothing.
  handler: (raw: unknown, ctx: HostApi) => {
    const a = input.safeParse(raw);
    if (!a.success) throw new Refused(a.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; "));
    return run(a.data, ctx);
  },
});

const AGENT = {
  browser_open: tool("Open a page in the browser you share with the owner. It keeps their sign-ins. Answers the page's snapshot: its text, with a ref for each element you can act on.", z.strictObject({ url: z.url({ protocol: /^https?$/ }).describe("a full web address") }), async (a, ctx) => shown(await step(ctx, { op: "open", url: a.url }))),
  browser_snapshot: tool("Read the page that is open now: its address, title and text, with a ref for each element you can act on. Refs hold until the page changes.", z.strictObject({ from: z.number().int().min(0).optional().describe("read on from here in a long page") }), async (a, ctx) => shown(await step(ctx, { op: "snapshot" }), a.from)),
  browser_click: tool("Click an element.", z.strictObject({ ref: Ref }), async (a, ctx) => shown(await step(ctx, { op: "click", ref: a.ref }))),
  browser_type: tool("Fill a field with text, and press Enter after it with submit. Passwords and codes are the owner's to type: use browser_hand_to_owner.", z.strictObject({ ref: Ref, text: z.string().max(20_000), submit: z.boolean().default(false) }), async (a, ctx) => shown(await step(ctx, { op: "type", ...a }))),
  browser_select: tool("Pick a value in a list.", z.strictObject({ ref: Ref, value: z.string().max(1_000) }), async (a, ctx) => shown(await step(ctx, { op: "select", ...a }))),
  browser_press: tool("Press a key, such as Enter, Escape, Tab or Control+a.", z.strictObject({ key: z.string().min(1).max(40) }), async (a, ctx) => shown(await step(ctx, { op: "press", key: a.key }))),
  browser_scroll: tool("Scroll the page one screen.", z.strictObject({ direction: z.enum(["up", "down"]) }), async (a, ctx) => shown(await step(ctx, { op: "scroll", direction: a.direction }))),
  browser_finish: tool("Give the browser back when you are done with it, so the next task can use it. Its pages and sign-ins stay.", none, (_a, ctx) => finish(ctx)),
  browser_hand_to_owner: tool(
    "Ask the owner to act in the browser: a sign-in, a code, a check that a person is there, or a site that blocks the browser. They get your question with a link; the browser is kept for them for an hour. End your turn after it: you are woken when they are done.",
    z.strictObject({ kind: z.enum(HANDOFF_KINDS).describe("sign_in, code (one sent to them), challenge (prove a person is there), blocked (the site refuses the browser) or other"), reason: z.string().trim().min(1).max(500).describe("one sentence: the site, and what they need to do") }),
    (a, ctx) => handToOwner(ctx, a),
  ),
};

const Generation = z.number().int().nonnegative();
const Ends = z.strictObject({ generation: Generation, viewer: ViewerId, handoffId: z.uuid().optional() });
const OWNER = {
  browser_state: tool("The Browser page's view: who holds the browser and what the owner is asked.", z.strictObject({ viewer: ViewerId.optional() }), (a, ctx) => pageState(ctx, a.viewer)),
  browser_take: tool("The owner takes control.", z.strictObject({ generation: Generation, viewer: ViewerId }), (a, ctx) => take(ctx, a)),
  browser_done: tool("The owner gives control back.", Ends, (a, ctx) => giveBack(ctx, "done", a)),
  browser_skip: tool("The owner skips what was asked.", Ends, (a, ctx) => giveBack(ctx, "skipped", a)),
  browser_reset: tool("Forget every sign-in: the browser starts again with a new profile.", z.strictObject({ generation: Generation }), (a, ctx) => forget(ctx, a)),
};
const TOOLS = { ...AGENT, ...OWNER };

const PAGE = `<!doctype html><meta charset="utf-8"><title>Browser</title><p>The Browser page comes with the next update.</p><script>/*kit:js*/</script>`;

export default defineModule({
  tools: { browser: Object.fromEntries(Object.entries(TOOLS).map(([name, t]) => [name, t.handler])) },
  hooks: { tools: () => ({ browser: Object.fromEntries(Object.entries(TOOLS).map(([name, t]) => [name, describeTool(t)])) }) },
  ops: {
    page: (rest) => {
      if (rest !== "browser") throw new Error(`browser has no page ${rest}`);
      return { contents: [{ uri: "ui://browser/page", mimeType: "text/html;profile=mcp-app", text: PAGE }] };
    },
    subscriber: (rest, input, ctx) => {
      if (rest === "browser.on_core") return onCore(input, ctx);
      if (rest === "browser.on_due") return onDue(input, ctx);
      throw new Error(`browser has no subscriber ${rest}`);
    },
  },
});
