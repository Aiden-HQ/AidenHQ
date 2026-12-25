// Pretend Google inside the test's container: meet, accounts and myaccount.google.com over HTTPS, and a plain port the test drives.
const setup = { lang: "en", mode: "straight", chat: "on", captions: "on", mic: "shown" };
let seen: unknown[] = [];
/** Sign-in pages opened, and accounts let in. */
let visits = 0;
let letIn = 0;
const pages = new Set<ReadableStreamDefaultController<string>>();

const html = (body: string, headers: Record<string, string> = {}) => new Response(body, { headers: { "content-type": "text/html", ...headers } });
const photo = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20"/></svg>';

Bun.serve({
  port: 443,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  tls: { cert: Bun.file("/tmp/meet/leaf.pem"), key: Bun.file("/tmp/meet/leaf.key") },
  async fetch(req) {
    const url = new URL(req.url);
    const signedIn = (req.headers.get("cookie") ?? "").includes("SID=");
    if (url.hostname === "accounts.google.com") {
      if (url.pathname === "/in") {
        letIn++;
        return html("<title>in</title>Signed in", { "set-cookie": `SID=${crypto.randomUUID()}; Domain=google.com; Path=/; Secure; Max-Age=86400` });
      }
      if (url.pathname === "/verify") return html("<h1>Verify it's you</h1>Please sign in again to continue");
      visits++;
      return html('<title>sign in</title><a href="/in" style="position: fixed; inset: 0">Sign in</a>');
    }
    if (url.hostname === "myaccount.google.com") return signedIn ? html('<a href="https://accounts.google.com/SignOutOptions?hl=en" aria-label="Google Account: Aiden Konto  (aiden@example.com)">A</a>') : Response.redirect("https://accounts.google.com/");
    if (url.pathname === "/seen") {
      seen.push(await req.json());
      return new Response();
    }
    if (url.pathname === "/acts") {
      let mine: ReadableStreamDefaultController<string>;
      const body = new ReadableStream<string>({ start: (c) => void pages.add((mine = c)), cancel: () => void pages.delete(mine) });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    if (setup.mode === "verify" && url.pathname.length > 1 && !url.pathname.startsWith("/photo/")) return Response.redirect("https://accounts.google.com/verify");
    if (url.pathname.startsWith("/photo/")) return new Response(photo, { headers: { "content-type": "image/svg+xml" } });
    const page = await Bun.file(new URL("./page.html", import.meta.url)).text();
    return html(page.replace("{{lang}}", setup.lang).replace("{{setup}}", JSON.stringify({ ...setup, signedIn })));
  },
});

// The test's own way in: what the next call is like, what happens in it, and what the page saw.
Bun.serve({
  port: 9000,
  hostname: "0.0.0.0",
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/setup") {
      Object.assign(setup, { lang: "en", mode: "straight", chat: "on", captions: "on", mic: "shown" }, await req.json());
      seen = [];
    } else if (path === "/act") {
      const act = await req.text();
      for (const p of pages) p.enqueue(`data: ${act}\n\n`);
    }
    return Response.json({ seen, visits, letIn });
  },
});
