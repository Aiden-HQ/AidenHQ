import type { Http } from "../http/index.ts";
import { probeAuthorized } from "../modhost/index.ts";

/** `GET /v1/http-timings`: how long each route took to answer, as Prometheus text, for the updater alone (the probe key). The updater republishes it to monitoring's textfile volume. */
export function mountHttpTimings(http: Http, o: { probeKey: string | undefined }): void {
  http.route("GET", "/v1/http-timings", (req) => (probeAuthorized(req, o.probeKey) ? new Response(http.metrics(), { headers: { "content-type": "text/plain; version=0.0.4", "cache-control": "no-store" } }) : new Response("not found", { status: 404 })));
}
