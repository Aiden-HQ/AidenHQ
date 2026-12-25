// The meeting service's contract (src/contract.ts, behind a bearer credential), faked: the tests say what happens in the call.
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { ChatRequest, JoinRequest, PressRequest, SayQuery, SignInRequest, type SayReply } from "../src/contract.ts";

type Body = Record<string, unknown>;
type Said = z.output<typeof SayReply>;
/** The page gives each person one id for as long as they stay: here their name says it. */
const person = (name: string) => ({ ref: `device-${name}`, name });

export function fakeMeet() {
  const credential = "meet-credential-0123456789-0123456789";
  // Long polls with nothing to say wait here until something happens.
  let waiting: (() => void)[] = [];
  const wake = () => {
    for (const done of waiting) done();
    waiting = [];
  };
  const meet = {
    credential,
    url: "",
    boot: randomUUID() as string, // as: the fake's own state
    signedIn: true as boolean | null, // as: the fake's own state
    address: "aiden@example.test" as string | undefined, // as: the fake's own state
    /** What Aiden typed and said, in order. */
    told: [] as string[], // as: the fake's own state
    /** How the next spoken sentence ends: a value, or a promise a test settles when it has seen enough. */
    speaks: undefined as (() => Said | Promise<Said>) | undefined, // as: the fake's own state
    /** Why the chat takes no messages, if it does not. */
    chat: undefined as "chat_off" | "refused" | undefined, // as: the fake's own state
    /** Buttons pressed on unknown pages, and what its browser was opened on for a person. */
    pressed: [] as string[], // as: the fake's own state
    opened: undefined as string | undefined, // as: the fake's own state
    on: undefined as string | undefined, // as: the fake's own state
    joins: [] as { id: string; url: string; notice: string; name: string; again?: true | undefined }[], // as: the fake's own state
    left: [] as string[], // as: the fake's own state
    /** Leave requests that fail before one gets through. */
    deaf: 0,
    events: [] as Body[], // as: the fake's own state
    /** Something that happens in the call Aiden is in. */
    happens(e: Body) {
      meet.events.push({ n: meet.events.length + 1, call: meet.joins.at(-1)?.id, ...e });
      wake();
      if (e.type === "state" && e.reason !== undefined) meet.on = undefined;
    },
    say: (line: number, who: string, text: string, final = true) => meet.happens({ type: "caption", line: String(line), person: person(who), text, final }),
    types: (message: string, who: string, text: string) => meet.happens({ type: "chat", message, person: person(who), text }),
    /** Who is in the call besides Aiden. */
    people: (...who: string[]) => meet.happens({ type: "people", people: who.map(person) }),
    restart() {
      meet.boot = randomUUID();
      meet.events.length = 0;
      meet.on = undefined;
      wake();
    },
    reset() {
      meet.restart();
      meet.joins.length = 0;
      meet.left.length = 0;
      meet.told.length = 0;
      meet.speaks = undefined;
      meet.chat = undefined;
      meet.pressed.length = 0;
      meet.opened = undefined;
      meet.signedIn = true;
      meet.address = "aiden@example.test";
      meet.deaf = 0;
    },
    close: async () => (wake(), server.stop(true)),
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${credential}`) return new Response("no", { status: 401 });
      const at = new URL(req.url);
      if (at.pathname === "/status") return Response.json({ state: meet.opened ? "signing_in" : meet.on ? "in_call" : "idle", signed_in: meet.signedIn, address: meet.address, ...(meet.on ? { call: { id: meet.on, since: new Date().toISOString(), captions: true, chat: true } } : {}) });
      if (at.pathname === "/events") {
        const after = Number(at.searchParams.get("after"));
        // A number past the end is from an earlier start: answered at once, with the new boot id.
        if (meet.events.length === after && at.searchParams.get("wait") !== "0")
          await new Promise<void>((done) => {
            waiting.push(done);
            req.signal.addEventListener("abort", () => done(), { once: true });
          });
        return Response.json({ boot: meet.boot, next: meet.events.length, events: meet.events.slice(after) });
      }
      if (at.pathname === "/join") {
        if (meet.on) return new Response("busy", { status: 409 });
        const body = JoinRequest.parse(await req.json());
        meet.joins.push(body);
        meet.on = body.id;
        return new Response(null, { status: 202 });
      }
      if (at.pathname === "/leave") {
        if (meet.deaf-- > 0) return new Response("later", { status: 503 });
        const { id } = (await req.json()) as { id: string }; // as: what the module under test sends
        meet.left.push(id);
        if (meet.on === id) meet.happens({ type: "state", call: id, state: "idle", reason: "left" });
        return new Response(null, { status: 200 });
      }
      if (at.pathname === "/chat") {
        const { text } = ChatRequest.parse(await req.json());
        if (meet.chat) return Response.json({ result: "not_sent", reason: meet.chat });
        meet.told.push(`typed: ${text}`);
        return Response.json({ result: "sent" });
      }
      if (at.pathname === "/press") {
        meet.pressed.push(PressRequest.parse(await req.json()).button);
        return Response.json({ pressed: true });
      }
      if (at.pathname === "/signin") {
        meet.opened = SignInRequest.parse(await req.json()).url ?? "sign-in";
        return new Response(null, { status: 202 });
      }
      if (at.pathname === "/signin/done") {
        meet.opened = undefined;
        return new Response(null, { status: 200 });
      }
      if (at.pathname === "/say") {
        const q = SayQuery.parse(Object.fromEntries(at.searchParams));
        // The stub voice is a WAV whose samples are the words.
        const words = Buffer.from(await req.arrayBuffer()).subarray(44).toString("utf8").trim();
        const ends = (await meet.speaks?.()) ?? { result: "spoken" };
        if (ends.result !== "not_started") meet.told.push(`${q.on ? "and" : "said"}: ${words}${ends.result === "interrupted" ? " (stopped)" : ""}`);
        return Response.json(ends);
      }
      return new Response("unknown", { status: 404 });
    },
  });
  meet.url = server.url.origin;
  return meet;
}
