// The security connection's MCP (the kernel's proxy reaches it with the connection's service key): one read tool, there so
// the connection declares the `security.scan_done` events Security Watch's routine reads. Findings themselves are src_security.
import { createServer, type Server } from "node:http";
import { kernelJwks, verifyCaller } from "@aidenhq/sdk/caller";
import { createMcp, serveMcp } from "@aidenhq/sdk/module-mcp";

export type LastPass = { finished_at: string; written: number } | undefined;

export function serveStatus(o: { port: number; key: () => string; kernelUrl: string; last: () => LastPass }): Server {
  const jwks = kernelJwks(`${o.kernelUrl}/v1/jwks`);
  const mcp = serveMcp(
    createMcp("security", [{
      name: "scan_status",
      description: "When the security scanner's last pass finished and how many rows it wrote (since the scanner started). Read findings with source_new.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      run: async () => o.last() ?? { finished_at: null, written: 0 },
    }]),
    o.key,
    (req) => verifyCaller(req, jwks, "security"),
  );
  return createServer((req, res) => req.url === "/healthz" ? void res.writeHead(200).end() : void mcp(req, res).then((served) => served || res.writeHead(404).end()).catch(() => res.writeHead(500).end())).listen(o.port);
}
