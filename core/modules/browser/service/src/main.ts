// The browser module's service: the contract (../../src/contract.ts) over one browser, behind the shared door (server.ts).
import type { z } from "zod";
import { CommandRequest, ControlRequest, ResetRequest } from "../../src/contract.ts";
import { bridge } from "./bridge.ts";
import { startScreen } from "./browser.ts";
import { serve } from "./server.ts";

await startScreen();
const b = bridge();

async function post<T>(req: Request, schema: z.ZodType<T>, act: (body: T) => Promise<unknown>): Promise<Response> {
  const body = schema.safeParse(await req.json().catch(() => null));
  if (!body.success) return Response.json({ ok: false, code: "failed", message: body.error.message.slice(0, 2_000) }, { status: 400 });
  return Response.json(await act(body.data));
}

serve({
  maxBody: 256 * 1024,
  controls: b.controls,
  route(req, url) {
    switch (`${req.method} ${url.pathname}`) {
      case "GET /state": return b.state().then((s) => Response.json(s));
      case "POST /command": return post(req, CommandRequest, b.command);
      case "POST /control": return post(req, ControlRequest, b.control);
      case "POST /reset": return post(req, ResetRequest, b.reset);
      default: return undefined;
    }
  },
  stop: b.stop,
});

await b.start();
