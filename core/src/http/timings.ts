// How long the listener took to answer, per route template: the numbers behind `Server-Timing` and the series the updater republishes
// for monitoring (`GET /v1/http-timings`). A label is the registered pattern (`GET /api/home`, `GET /api/tasks/:id`), `static` or `other`,
// never a path a visitor chose, so the series are bounded by the route tables. Time to the answer's headers: a stream's length is not in it.

const BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000] as const;
type Series = { counts: number[]; sum: number; count: number };

// The route template a request matched, set by the handler that found it (the Board's gate labels its own routes).
const labels = new WeakMap<Request, string>();
export const labelRoute = (req: Request, template: string) => void labels.set(req, template);
export const routeOf = (req: Request): string | undefined => labels.get(req);

type Timings = {
  record(label: string, ms: number): void;
  /** Prometheus text: `aidenhq_http_request_duration_seconds` as a histogram per route label. */
  render(): string;
};

export function timings(): Timings {
  const series = new Map<string, Series>();
  return {
    record(label, ms) {
      let s = series.get(label);
      if (!s) series.set(label, (s = { counts: BUCKETS_MS.map(() => 0), sum: 0, count: 0 }));
      BUCKETS_MS.forEach((b, i) => {
        if (ms <= b) s.counts[i] = (s.counts[i] ?? 0) + 1;
      });
      s.sum += ms;
      s.count += 1;
    },
    render() {
      const name = "aidenhq_http_request_duration_seconds";
      const lines = [`# HELP ${name} Time to the answer's headers, by route template.`, `# TYPE ${name} histogram`];
      for (const [label, s] of [...series].sort(([a], [b]) => a.localeCompare(b))) {
        const l = `route="${label.replace(/[\\"\n]/g, "_")}"`;
        BUCKETS_MS.forEach((b, i) => lines.push(`${name}_bucket{${l},le="${b / 1000}"} ${s.counts[i]}`));
        lines.push(`${name}_bucket{${l},le="+Inf"} ${s.count}`, `${name}_sum{${l}} ${s.sum / 1000}`, `${name}_count{${l}} ${s.count}`);
      }
      return `${lines.join("\n")}\n`;
    },
  };
}

/** `Server-Timing` for an answer: the whole time and the route it matched. */
export const serverTiming = (ms: number, label: string) => `total;dur=${ms.toFixed(1)}, route;desc="${label.replace(/[\\"]/g, "_")}"`;
