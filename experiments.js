import { hash, cacheDecision } from "./policy.js";
import { invoke } from "./providers.js";
import { randomUUID } from "node:crypto";

function sample(team, value, percent) {
  return (
    parseInt(hash([team, value]).slice(0, 8), 16) / 4294967296 < percent / 100
  );
}
export function experiment(team, key, list, t) {
  const percent = team.policy.ab_percent;
  if (!percent || list.length < 2) return list;
  const variant = sample(team.id, key || t.id, percent);
  t.arm = variant ? "B" : "A";
  t.assigned = list[variant ? 1 : 0].name;
  return variant ? [list[1], list[0]] : list;
}

// Shadow work starts after the caller's answer has been sent. Only side-effect-free
// single-turn requests can opt in. A shadow never falls back to its control.
let active = 0;
export function scheduleShadow({
  team,
  body,
  primary,
  answer,
  candidate,
  reserve,
  settle,
  record,
}) {
  if (
    !candidate ||
    !sample(team.id, primary.id, team.policy.shadow_percent || 0) ||
    body.stream ||
    body.tools ||
    body.response_format ||
    body.messages.length !== 1 ||
    body.messages[0].role !== "user" ||
    primary.redacted ||
    primary.fallback ||
    cacheDecision(answer.choices[0], false) !== "stored"
  )
    return;
  const comparison = {
    provider: primary.provider,
    ms: Date.now() - primary.at,
    inr: primary.inr,
  };
  const expected = hash(answer.choices[0].message.content.trim());
  const t = {
    id: randomUUID(),
    team: team.id,
    route: "shadow",
    parent: primary.id,
    comparison,
    at: Date.now(),
    status: 200,
    tokens: 0,
    inr: 0,
    attempts: [],
    cache: "Bypass",
    hit: false,
    fallback: false,
    upstream_ms: 0,
    assigned: candidate.name,
  };
  if (active >= 3) {
    record({ ...t, status: 429, error: "shadow_busy", ms: 0 });
    return;
  }
  active++;
  setImmediate(async () => {
    let release;
    try {
      release = reserve(team, [candidate], body, 1);
      const out = await invoke(body, [candidate], null, t);
      await settle(team, t, out.answer.usage, candidate);
      const msg = out.answer.choices[0].message;
      if (
        typeof msg.content !== "string" ||
        out.answer.choices[0].finish_reason !== "stop"
      )
        throw Error();
      comparison.agree = expected === hash(msg.content.trim());
    } catch (e) {
      t.status = e.status || 502;
      t.error = e.status ? e.code : "shadow_failed";
    } finally {
      release?.();
      active--;
      t.ms = Date.now() - t.at;
      record(t);
    }
  });
}

export function experimentReport(rows) {
  const groups = new Map();
  for (const t of rows) {
    if (!t.arm && !t.comparison) continue;
    const label = t.arm || "Shadow";
    const key = JSON.stringify([
      t.team,
      label,
      t.assigned,
      t.comparison?.provider,
    ]);
    if (!groups.has(key))
      groups.set(key, {
        team: t.team,
        label,
        provider: t.assigned,
        control: t.comparison?.provider,
        n: 0,
        errors: 0,
        fallbacks: 0,
        cost: 0,
        ms: 0,
        controlMs: 0,
        controlCost: 0,
        agree: 0,
      });
    const g = groups.get(key);
    g.n++;
    g.cost += t.inr;
    g.ms += t.ms;
    if (t.status !== 200) g.errors++;
    if (t.fallback) g.fallbacks++;
    if (t.comparison) {
      g.controlMs += t.comparison.ms;
      g.controlCost += t.comparison.inr;
      if (t.comparison.agree) g.agree++;
    }
  }
  return [...groups.values()].map((g) => ({
    ...g,
    ms: Math.round(g.ms / g.n),
    controlMs: Math.round(g.controlMs / g.n),
  }));
}
