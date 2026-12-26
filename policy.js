import Ajv from "ajv";
import { createHash, randomBytes } from "node:crypto";
export const hash = (x) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");
export const key = () => "tm_" + randomBytes(24).toString("hex");
export function fail(status, code) {
  throw Object.assign(new Error(code), { status, code });
}
function normalizeText(x) {
  return x
    .normalize("NFKC")
    .replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 2406));
}
export function clean(x) {
  if (typeof x === "string")
    return normalizeText(x)
      .replace(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi, "[EMAIL]")
      .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/gi, "[PAN]")
      .replace(/(?<!\d)(?:\+?91[ .-]?)?[6-9]\d{4}[ .-]?\d{5}(?!\d)/g, "[PHONE]")
      .replace(/(?<!\d)\d{4}[ -]?\d{4}[ -]?\d{4}(?!\d)/g, "[AADHAAR]")
      .replace(/(?<!\d)\+?\d(?:[ ().-]*\d){9,14}(?!\d)/g, "[PHONE]");
  if (Array.isArray(x)) return x.map(clean);
  if (x && typeof x === "object")
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, clean(v)]));
  return x;
}
export function cacheDecision(choice, fallback) {
  if (fallback) return "fallback";
  if (choice.finish_reason === "length") return "truncated";
  if (choice.finish_reason !== "stop" || choice.message.tool_calls?.length)
    return "incomplete";
  const content = choice.message.content;
  if (typeof content !== "string" || !content.trim()) return "empty";
  // Ignore typography-only normalization, but reject actual redactions.
  if (clean(content) !== normalizeText(content)) return "sensitive";
  return "stored";
}
export function validator(schema) {
  if (!schema) return null;
  if (
    JSON.stringify(schema).length > 8192 ||
    /"(?:pattern|patternProperties|\$ref)"\s*:/.test(JSON.stringify(schema))
  )
    fail(400, "unsupported_schema");
  try {
    return new Ajv({ strict: false, addUsedSchema: false }).compile(schema);
  } catch {
    fail(400, "invalid_schema");
  }
}
export function policy(input = {}, old = {}) {
  const p = {
    rpm: 60,
    budget_inr: 5,
    token_budget: 100000,
    blocked_topics: [],
    route: "cheapest",
    threshold: 0.96,
    ttl: 300,
    ...old,
  };
  for (const k of Object.keys(p)) if (Object.hasOwn(input, k)) p[k] = input[k];
  for (const k of ["rpm", "budget_inr", "token_budget", "threshold", "ttl"])
    if (!Number.isFinite(p[k]) || p[k] < 0) fail(400, "invalid_" + k);
  if (
    p.threshold > 1 ||
    !Number.isInteger(p.rpm) ||
    !["cheapest", "fastest", "quality"].includes(p.route) ||
    !Array.isArray(p.blocked_topics) ||
    p.blocked_topics.some((x) => typeof x !== "string" || !x.trim())
  )
    fail(400, "invalid_policy");
  return p;
}
// Sparse domain concept embeddings. Keep unknown words, numbers and polarity.
const groups = [
  "refund reimbursement repayment",
  "get obtain receive",
  "request ask",
  "cancel revoke",
  "order purchase",
  "status progress",
  "shipping delivery",
  "rules policy guidelines",
  "explain describe",
  "price cost",
  "return sendback",
  "time duration",
  "track locate",
];
const vocab = new Map(
  groups.flatMap((g) => g.split(" ").map((w) => [w, g.split(" ")[0]])),
);
function embed(s) {
  const words = s.toLowerCase().match(/[\p{L}\p{M}\d]+/gu) || [];
  const axes = words
    .filter(
      (w) => !["a", "an", "the", "please", "my", "i", "can", "do"].includes(w),
    )
    .map((w) => vocab.get(w) || w);
  const v = new Map();
  for (const w of axes) v.set(w, (v.get(w) || 0) + 1);
  for (const w of words)
    v.set("surface:" + w, (v.get("surface:" + w) || 0) + 0.12);
  return { v, n: Math.hypot(...v.values()), axes };
}
import { vector, intent } from "./dense.js";
export async function lookup(cache, team, body, p, skip) {
  if (
    skip ||
    !p.ttl ||
    body.messages.length !== 1 ||
    body.messages[0].role !== "user" ||
    body.tools ||
    body.response_format ||
    body.stream ||
    body.temperature !== 0
  )
    return {};
  const { messages, ...settings } = body,
    s = messages[0].content;
  if (
    typeof s !== "string" ||
    s.length > 512 ||
    !s.trim() ||
    /\[|today|now|latest|current|balance|\d/i.test(s)
  )
    return {};
  const scope = hash([team, p, settings]),
    e = embed(s);
  if (!e.n || !e.axes.length) return {};
  const dense = await vector(s),
    faq = intent(s);
  for (const row of cache) {
    if (row.scope !== scope || row.until < Date.now()) continue;
    const neural = dense && row.dense;
    const sim = neural
      ? dense.reduce((sum, x, i) => sum + x * row.dense[i], 0)
      : [...e.v].reduce((a, [k, x]) => a + x * (row.e.v.get(k) || 0), 0) /
        (e.n * row.e.n);
    // Never match by bag alone. Preserve ordered content and negations.
    if (
      sim + 1e-9 >= p.threshold &&
      (s === row.s ||
        (neural
          ? faq && faq === row.faq
          : JSON.stringify(e.axes) === JSON.stringify(row.e.axes)))
    )
      return { hit: row.answer };
  }
  return {
    save(answer) {
      cache.unshift({
        scope,
        e,
        dense,
        faq,
        s,
        answer,
        until: Date.now() + 1000 * p.ttl,
      });
      if (cache.length > 500) cache.pop();
    },
  };
}
