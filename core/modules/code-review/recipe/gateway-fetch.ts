// Loaded into codegenie's node (--import): it has no base-URL option, so its OpenRouter calls go to the run's model gateway (the only address the box reaches).
const to = String(process.env.CODEGENIE_GATEWAY ?? "").replace(/\/$/, ""), from = "https://openrouter.ai/api/v1/", real = globalThis.fetch;
globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit | undefined) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!to || !url.startsWith(from)) return real(input, init);
  const dest = `${to}/${url.slice(from.length)}`;
  return real(input instanceof Request ? new Request(dest, input) : dest, init);
}, { preconnect: real.preconnect });
