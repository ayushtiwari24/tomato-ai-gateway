import { experimentReport } from "./experiments.js";
function latency(rows) {
  const times = rows.map((t) => t.ms).sort((a, b) => a - b);
  const at = (q) => times[Math.ceil(times.length * q) - 1] ?? null;
  return { p50: at(0.5), p95: at(0.95) };
}

// Legacy traces only recorded hits. Infer bypass only with clear evidence.
function cacheState(t) {
  if (t.cache) return t.cache;
  if (t.hit) return "Hit";
  if (t.job || t.redacted || t.attempts.some((a) => a.endsWith(":chaos")))
    return "Bypass";
  return "Unknown";
}

export function summarize(recent) {
  const rows = recent
    .filter((t) => !t.comparison)
    .map((t) => ({ ...t, cache: cacheState(t) }));
  const hits = rows.filter((t) => t.cache === "Hit").length;
  const lookups = hits + rows.filter((t) => t.cache === "Miss").length;
  const success = rows.filter((t) => t.status === 200 && t.provider && !t.hit);
  const measured = Object.fromEntries(
    [...new Set(success.map((t) => t.provider))].map((name) => {
      const subset = success.filter((t) => t.provider === name);
      return [name, { count: subset.length, ...latency(subset) }];
    }),
  );
  return {
    ...latency(rows),
    measured,
    requests: rows.length,
    lookups,
    hits: lookups ? hits / lookups : null,
    errors: rows.filter((t) => t.status >= 400).length / (rows.length || 1),
    recovered: rows.filter((t) => t.fallback && t.status === 200).length,
    experiments: experimentReport(recent),
    traces: recent
      .slice(-100)
      .reverse()
      .map((t) => ({ ...t, cache: cacheState(t) })),
  };
}
