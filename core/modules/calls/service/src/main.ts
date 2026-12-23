// The calls module's service: the contract (../../src/contract.ts) over one seat, behind the live browser's own door.
import type { z } from "zod";
import { startScreen } from "../../../browser/service/src/browser.ts";
import { serve } from "../../../browser/service/src/server.ts";
import { ChatRequest, EventsQuery, JoinRequest, LeaveRequest, PressRequest, SAY_MAX_BYTES, SayQuery, SignInRequest } from "../../src/contract.ts";
import { seat } from "./seat.ts";

await startScreen();
const s = seat();

const json = async (body: unknown, status = 200) => Response.json(await body, { status });
const busy = (free: boolean) => json(s.status(), free ? 202 : 409);

async function parsed<T>(raw: unknown, schema: z.ZodType<T>, act: (body: T) => Promise<Response>): Promise<Response> {
  const body = schema.safeParse(await raw);
  return body.success ? act(body.data) : json({ message: body.error.message.slice(0, 2_000) }, 400);
}

serve({
  maxBody: SAY_MAX_BYTES,
  controls: s.controls,
  route(req, url) {
    const query = Object.fromEntries(url.searchParams);
    const body = <T>(schema: z.ZodType<T>, act: (b: T) => Promise<Response>) => parsed(req.json().catch(() => null), schema, act);
    switch (`${req.method} ${url.pathname}`) {
      case "GET /status": return json(s.status());
      case "GET /events": return parsed(query, EventsQuery, (q) => json(s.since(q.after, q.wait)));
      case "POST /signin": return body(SignInRequest, (b) => s.signIn(b.url).then(busy));
      case "POST /signin/done": return s.signInDone().then(() => json(s.status()));
      case "POST /join": return body(JoinRequest, (b) => busy(s.join(b)));
      case "POST /press": return body(PressRequest, async (b) => json({ pressed: await s.press(b) }));
      case "POST /leave": return body(LeaveRequest, async (b) => (s.leave(b.id), json(s.status())));
      case "POST /chat": return body(ChatRequest, (b) => json(s.chat(b)));
      case "POST /say": return parsed(query, SayQuery, async (q) => json(s.say(q, new Uint8Array(await req.arrayBuffer()))));
      default: return undefined;
    }
  },
  stop: s.stop,
});
