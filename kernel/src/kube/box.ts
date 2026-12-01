// The kernel's box listener (hosted, AIDENHQ_BOX_LISTEN, port 8200): what a job pod may reach, and nothing else. The same
// allowlist as the self-hosted launcher's gateway (services/computer/launcher.ts): the model gateway, the tool proxy, the
// write records and job tools, each on the job's own token, plus the attempt's files (files.ts). The NetworkPolicy admits the
// jobs namespace to this port only. A repo-checkout snapshot (POST /repo) has no hosted form yet.
import type { IncomingMessage, ServerResponse, RequestListener } from "node:http";

const MODEL = /^\/api\/v1\/(responses|chat\/completions|messages)$/;
const TOOLS = /^\/v1\/(writes|jobtools\/[a-z-]+|jobtools\/module\/[a-z0-9][a-z0-9-]{0,62}\/[a-z][a-z0-9-]{0,40})$/;
const MCP = /^\/c\/[a-z0-9_]+\/mcp$/;
const MCP_HEADERS = ["accept", "content-type", "content-length", "mcp-session-id", "mcp-protocol-version"];

export function boxListener({ gateway, backplane, files }: { gateway: RequestListener; backplane: RequestListener; files: { handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> } }): RequestListener {
  const deny = (res: ServerResponse, status: number, msg: string) => void res.writeHead(status, { "content-type": "text/plain" }).end(`box: ${msg}`);
  return (req, res) => void (async () => {
    const path = String(req.url ?? "").split("?")[0]!;
    if (await files.handle(req, res)) return;
    if ((req.method === "POST" && MODEL.test(path)) || (req.method === "GET" && (path === "/api/v1/models" || path === "/api/v1/provider"))) return gateway(req, res);
    if ((req.method === "POST" && TOOLS.test(path)) || (req.method === "GET" && /^\/v1\/writes\/[\w-]+$/.test(path))) return backplane(req, res);
    if (MCP.test(path)) {
      // The job token comes as X-Agent-Key (the engine's MCP config); only it and MCP's transport headers go on.
      const token = String(req.headers["x-agent-key"] ?? "");
      for (const h of Object.keys(req.headers)) if (!MCP_HEADERS.includes(h) && h !== "host") delete req.headers[h];
      req.headers.authorization = `Bearer ${token}`;
      return backplane(req, res);
    }
    if (req.method === "POST" && path === "/repo") return deny(res, 501, "repo-checkout has no hosted form yet");
    deny(res, 403, "refused");
  })().catch((e: Error) => { if (!res.headersSent) deny(res, 502, e.message); else res.destroy(); });
}
