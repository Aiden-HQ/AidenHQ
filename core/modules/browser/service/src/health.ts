// The container's health check: the service answers the path it is given (a cheap read of its own).
import { authorization, PORT } from "./credential.ts";

const r = await fetch(`http://127.0.0.1:${PORT}${process.argv[2] ?? "/state"}`, { headers: { authorization: authorization() }, signal: AbortSignal.timeout(5_000) });
process.exit(r.ok ? 0 : 1);
