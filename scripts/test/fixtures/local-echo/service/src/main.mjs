// A minimal MCP-shaped echo service for the end-to-end check: /healthz answers ok, POST /mcp tools/call echo_say echoes.
import http from "node:http";
http.createServer((req, res) => {
  if (req.url === "/healthz") return res.end("ok");
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const m = (() => { try { return JSON.parse(body); } catch { return {}; } })();
    const text = String(m?.params?.arguments?.text ?? "");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: m?.id ?? null, result: m?.method === "tools/list" ? { tools: [{ name: "echo_say", inputSchema: { type: "object" } }] } : { content: [{ type: "text", text }] } }));
  });
}).listen(8080);
