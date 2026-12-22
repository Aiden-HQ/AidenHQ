// The container's health check: the bridge answers.
import { authorization, PORT } from "./credential.ts";

const r = await fetch(`http://127.0.0.1:${PORT}/state`, { headers: { authorization: authorization() }, signal: AbortSignal.timeout(5_000) });
process.exit(r.ok ? 0 : 1);
