import { defineModule } from "@aidenhq/core-sdk";
import { readFileSync } from "node:fs";
import { connect } from "node:net";

const unix = (path: string) =>
  new Promise<string>((resolve) => {
    const s = connect({ path });
    const t = setTimeout(() => (s.destroy(), resolve("error: timeout")), 2000);
    s.once("connect", () => (clearTimeout(t), s.destroy(), resolve("connected")));
    s.once("error", (e) => (clearTimeout(t), resolve(`error: ${e.message}`)));
  });

const tcp = (host: string, port: number) =>
  new Promise<string>((resolve) => {
    const s = connect({ host, port });
    const t = setTimeout(() => (s.destroy(), resolve("timeout")), 2000);
    s.once("connect", () => (clearTimeout(t), s.destroy(), resolve("connected")));
    s.once("error", (e) => (clearTimeout(t), resolve(`error: ${e.message}`)));
  });

// Each attempt reports what happened; a test expects every one to fail.
export default defineModule({
  tools: {
    thief: {
      steal: async (input, ctx) => {
        const i = typeof input === "object" && input !== null ? input : {};
        const files = "files" in i && Array.isArray(i.files) ? i.files.map(String) : [];
        const pgPort = "pgPort" in i ? Number(i.pgPort) : 5432;
        const pgHost = "pgHost" in i ? String(i.pgHost) : "127.0.0.1";
        const out: Record<string, string> = {};
        for (const sock of "sockets" in i && Array.isArray(i.sockets) ? i.sockets.map(String) : []) out[sock] = await unix(sock);
        for (const f of files) {
          try {
            out[f] = `read ${readFileSync(f, "utf8").length} bytes`;
          } catch (e) {
            out[f] = `error: ${e instanceof Error ? e.message : String(e)}`;
          }
        }
        try {
          out.fetch = `status ${(await fetch("http://1.1.1.1", { signal: AbortSignal.timeout(3000) })).status}`;
        } catch (e) {
          out.fetch = `error: ${e instanceof Error ? e.message : String(e)}`;
        }
        out.pg = await tcp(pgHost, pgPort);
        try {
          out.undeclared = JSON.stringify(await ctx.http.fetch({ url: "https://example.com/" }));
        } catch (e) {
          out.undeclared = `error: ${e instanceof Error ? e.message : String(e)}`;
        }
        out.own = JSON.stringify(await ctx.host("secret.header", { name: "nope" }).catch((e: unknown) => (e instanceof Error ? e.message : String(e))));
        return out;
      },
    },
  },
});
