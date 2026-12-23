// The meeting service's contract (HTTP + JSON behind a bearer credential), faked: the tests say what happens in the call.

type Body = Record<string, unknown>;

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
    boot: "start-1",
    signedIn: true as boolean | null, // as: the fake's own state
    address: "aiden@example.test",
    chats: [] as { id: string; key: string; text: string }[], // as: the fake's own state
    on: undefined as string | undefined, // as: the fake's own state
    joins: [] as { id: string; url: string; notice: string; name: string }[], // as: the fake's own state
    left: [] as string[], // as: the fake's own state
    /** Leave requests that fail before one gets through. */
    deaf: 0,
    events: [] as Body[], // as: the fake's own state
    /** Something that happens in the call Aiden is in. */
    happens(e: Body) {
      meet.events.push({ call: meet.joins.at(-1)?.id, ...e });
      wake();
      if (e.type === "state" && e.reason !== undefined) meet.on = undefined;
    },
    say: (line: number, who: string, text: string, final = true) => meet.happens({ type: "caption", line, person: { name: who }, text, final }),
    restart() {
      meet.boot = `start-${Number(meet.boot.slice(6)) + 1}`;
      meet.events.length = 0;
      meet.on = undefined;
      wake();
    },
    reset() {
      meet.restart();
      meet.joins.length = 0;
      meet.left.length = 0;
      meet.chats.length = 0;
      meet.signedIn = true;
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
      if (at.pathname === "/status") return Response.json({ state: meet.on ? "in_call" : "idle", signed_in: meet.signedIn, address: meet.address, ...(meet.on ? { call: { id: meet.on } } : {}) });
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
        const body = (await req.json()) as (typeof meet.joins)[number]; // as: what the module under test sends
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
        meet.chats.push((await req.json()) as (typeof meet.chats)[number]); // as: what the module under test sends
        return Response.json({ result: "sent" });
      }
      return new Response("unknown", { status: 404 });
    },
  });
  meet.url = server.url.origin;
  return meet;
}
