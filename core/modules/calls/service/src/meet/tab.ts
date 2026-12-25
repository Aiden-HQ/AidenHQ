// The page from the service's side: opens an address in the browser's one tab and asks page.ts, checking every answer.
import { z } from "zod";
import { ChatReply, Person, Reason } from "../../../src/contract.ts";
import { CDP, pages } from "../../../../browser/service/src/browser.ts";
import { type Cdp, cdp } from "../cdp.ts";
import type { Meet } from "./page.ts";

const Look = z.object({ at: z.enum(["in_call", "waiting", "outside"]), over: Reason.optional(), unknown: z.literal(true).optional() });
const View = z.object({ text: z.string(), buttons: z.array(z.string()) });
export const Account = z.object({ address: z.email(), name: z.string().optional() });
export type Account = z.infer<typeof Account>;
const Read = z.object({
  captions: z.boolean(), chat: z.boolean(),
  lines: z.array(z.object({ line: z.string(), person: Person, text: z.string(), final: z.boolean() })),
  messages: z.array(z.object({ message: z.string(), person: Person, text: z.string() })),
  present: z.object({ people: z.array(Person).nullable(), alone: z.boolean(), pair: z.boolean() }),
});
export type Read = z.infer<typeof Read>;
const Evaluated = z.object({ result: z.object({ value: z.unknown().optional() }), exceptionDetails: z.unknown().optional() });

const bundle = async () => {
  const r = await Bun.build({ entrypoints: [new URL("./page.ts", import.meta.url).pathname], target: "browser", format: "iife" });
  return r.outputs[0]!.text();
};

export type Tab = Awaited<ReturnType<typeof openTab>>;

export async function openTab(url: string) {
  const script = await bundle();
  const { webSocketDebuggerUrl } = z.object({ webSocketDebuggerUrl: z.string() }).parse(await (await fetch(`${CDP}/json/version`)).json());
  const browser = await cdp(webSocketDebuggerUrl);
  // Allows the microphone and refuses everything else a page asks for, so no question stands over the call.
  await browser.send("Browser.grantPermissions", { origin: "https://meet.google.com", permissions: ["audioCapture"] });
  const [front] = await pages();
  if (!front) throw new Error("the browser has no tab");
  const page: Cdp = await cdp(`${CDP.replace("http", "ws")}/devtools/page/${front.id}`);
  page.on("Page.javascriptDialogOpening", () => void page.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {}));
  await page.send("Page.enable");
  await page.send("Page.navigate", { url }, 60_000);

  let world: number | undefined;
  /** Runs in the page's own world for us, made again after each navigation. */
  async function run(expression: string, timeoutMs?: number): Promise<unknown> {
    const evaluate = async (e: string) => {
      const r = Evaluated.parse(await page.send("Runtime.evaluate", { expression: e, contextId: world, awaitPromise: true, returnByValue: true, userGesture: true }, timeoutMs));
      if (r.exceptionDetails) throw new Error(`Meet's page: ${JSON.stringify(r.exceptionDetails).slice(0, 500)}`);
      return r.result.value;
    };
    if (world === undefined) {
      const { frameTree } = z.object({ frameTree: z.object({ frame: z.object({ id: z.string() }) }) }).parse(await page.send("Page.getFrameTree"));
      world = z.object({ executionContextId: z.number() }).parse(await page.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "aidenhq" })).executionContextId;
      await evaluate(script);
    }
    try {
      return await evaluate(expression);
    } catch (e) {
      if (/context/i.test(String(e))) world = undefined;
      throw e;
    }
  }
  const call = (name: keyof Meet, ...args: string[]) => `meet.${name}(${args.map((a) => JSON.stringify(a)).join(",")})`;

  return {
    look: async () => Look.parse(await run(call("look"))),
    read: async () => Read.parse(await run(call("read"))),
    /** Microphone on and camera off, one press at a time. Answers whether it pressed one. */
    setUp: async () => z.boolean().parse(await run(call("setUp"))),
    /** Whether the call can hear Aiden speak, as far as the page shows it. */
    heard: async () => z.enum(["yes", "no", "unknown"]).parse(await run(call("heard")).catch(() => "unknown")),
    /** Once asked of the page, an answer that never came leaves it unknown. */
    async send(text: string): Promise<z.infer<typeof ChatReply>> {
      try {
        return ChatReply.parse(await run(call("send", text), 40_000));
      } catch (e) {
        console.error("a chat message was not answered for", e);
        return { result: "unknown", reason: "not_shown" };
      }
    },
    begin: (notice: string, me: string) => run(call("begin", notice, me)),
    view: async () => View.parse(await run(call("view"))),
    press: async (button: string) => z.boolean().parse(await run(call("press", button))),
    account: async () => Account.optional().parse(await run(call("account"))),
    leave: () => run(call("leave"), 5_000),
    close(): void {
      page.close();
      browser.close();
    },
  };
}
