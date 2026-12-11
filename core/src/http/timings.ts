// How long the listener took to answer, per route template: the `Server-Timing` header. A label is the registered pattern
// (`GET /api/home`, `GET /api/tasks/:id`), `static` or `other`, never a path a visitor chose. Time to the answer's headers: a
// stream's length is not in it.

// The route template a request matched, set by the handler that found it (the Board's gate labels its own routes).
const labels = new WeakMap<Request, string>();
export const labelRoute = (req: Request, template: string) => void labels.set(req, template);
export const routeOf = (req: Request): string | undefined => labels.get(req);

/** `Server-Timing` for an answer: the whole time and the route it matched. */
export const serverTiming = (ms: number, label: string) => `total;dur=${ms.toFixed(1)}, route;desc="${label.replace(/[\\"]/g, "_")}"`;
