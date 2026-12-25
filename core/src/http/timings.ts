// How long the listener took to answer, per route template: the `Server-Timing` header. A label is the registered pattern
// (`GET /api/home`, `GET /api/tasks/:id`), `static` or `other`, never a path a visitor chose. Time to the answer's headers: a
// stream's length is not in it.

/** `Server-Timing` for an answer: the whole time and the route it matched. */
export const serverTiming = (ms: number, label: string) => `total;dur=${ms.toFixed(1)}, route;desc="${label.replace(/[\\"]/g, "_")}"`;
