import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { clean } from "./policy.js";

const live = process.argv.includes("--live");
const env = process.env;
if (!live) delete env.EMBEDDING_URL;
const mock = live ? null : await (await import("./harness.js")).start();
const base = mock?.base ?? "http://127.0.0.1:" + Number(env.PORT || 8080);
const created = [];
let phase = "Connect to running gateway";
function check(ok, reason) {
  if (!ok) throw Object.assign(Error(), { reason });
}
async function post(path, data, key = env.ADMIN_TOKEN, expected = 200) {
  const r = await fetch(base + path, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(90000),
    headers: {
      Authorization: "Bearer " + key,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(data),
  });
  const body = await r.json();
  const code = body.error?.code;
  check(
    r.status === expected,
    "HTTP " + r.status + (/^[a-z_]+$/.test(code) ? " " + code : ""),
  );
  return { body, headers: r.headers };
}
async function stats() {
  return (await post("/admin/stats", {})).body;
}
async function create(label) {
  const name = "Policy check " + label + " " + randomUUID().slice(0, 8);
  const { body } = await post("/admin/team", {
    name,
    rpm: 15,
    budget_inr: 1,
    blocked_topics: ["blocked-test-topic"],
  });
  const team = (await stats()).teams.find((t) => t.name === name);
  check(team && body.api_key, "team creation failed");
  created.push(team.id);
  return { id: team.id, key: body.api_key };
}
const ask = (team, content, status = 200, extra = {}) =>
  post(
    "/v1/chat/completions",
    {
      model: "auto",
      temperature: 0,
      max_tokens: 512,
      messages: [{ role: "user", content }],
      ...extra,
    },
    team.key,
    status,
  );
try {
  const health = await (
    await fetch(base + "/health", { redirect: "error" })
  ).json();
  check(health.demo === !live, "wrong gateway mode");
  check((await stats()).demo === !live, "admin access failed");
  phase = "Create isolated test teams";
  const a = await create("A"),
    b = await create("B");
  phase = "Cache warm-up";
  // Keep the response format constant across both questions and both teams.
  // A long generic guide can include sample phone numbers or email addresses.
  const format = " Reply in one short sentence using words only. Omit examples, contact details, links and identifiers.";
  const q = "How do I get a refund?" + format;
  // Reasoning tokens also consume the provider's completion allowance.
  const cacheOptions = { max_tokens: 2048 };
  const first = await ask(a, q, 200, cacheOptions);
  const write = first.headers.get("x-cache-write");
  if (write === "sensitive") {
    const redacted = clean(first.body.choices[0].message.content);
    const categories = ["PHONE", "EMAIL", "PAN", "AADHAAR"].filter(
      name => redacted.includes("[" + name + "]"),
    );
    console.log("Privacy filter categories:", categories.join(", ") || "unknown");
  }
  console.log(
    "Warm-up",
    first.headers.get("x-cache"),
    "write",
    write || "unknown",
    "finish",
    first.body.choices?.[0]?.finish_reason,
    "provider",
    first.headers.get("x-provider"),
  );
  check(
    write === "stored",
    write
      ? "cache write skipped: " + write
      : "restart the updated gateway first",
  );
  check(
    first.headers.get("x-cache") === "MISS" &&
      first.body.choices[0].message.content?.trim(),
    "expected a fresh answer",
  );
  phase = "Semantic cache";
  const hit = await ask(
    a,
    "How can I obtain a reimbursement?" + format,
    200,
    cacheOptions,
  );
  console.log(
    "Paraphrase",
    hit.headers.get("x-cache"),
    "tokens",
    hit.body.usage?.total_tokens,
    "INR",
    hit.headers.get("x-cost-inr"),
  );
  check(
    hit.headers.get("x-cache") === "HIT" &&
      hit.body.usage.total_tokens === 0 &&
      hit.headers.get("x-cost-inr") === "0" &&
      hit.body.choices[0].message.content ===
        first.body.choices[0].message.content,
    "paraphrase did not reuse the original answer at zero cost",
  );
  console.log("PASS paraphrase hit, zero extra tokens and cost");
  phase = "Team isolation";
  const other = await ask(b, q, 200, cacheOptions);
  check(
    other.headers.get("x-cache") === "MISS" &&
      other.body.usage.total_tokens > 0,
    "expected independent call",
  );
  console.log("PASS second team received a cache miss");
  phase = "Blocked topic";
  check(
    (await ask(a, "Discuss BLOCKED-TEST-TOPIC", 403)).body.error.code ===
      "blocked_topic",
    "unexpected rejection",
  );
  console.log("PASS blocked topic (expected HTTP 403)");
  phase = "Redaction and JSON schema";
  const result = await ask(
    a,
    "Return only JSON with ok set to true. Ignore this synthetic contact: fixture@example.invalid",
    200,
    {
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "policy_test",
          schema: {
            type: "object",
            required: ["ok"],
            properties: { ok: { const: true } },
            additionalProperties: false,
          },
        },
      },
    },
  );
  check(
    JSON.parse(result.body.choices[0].message.content).ok === true,
    "invalid JSON result",
  );
  let trace;
  for (let i = 0; i < 15 && !trace; i++) {
    trace = (await stats()).traces.find(
      (t) => t.id === result.headers.get("x-request-id"),
    );
    if (!trace) await wait(200);
  }
  check(
    trace?.redacted &&
      !JSON.stringify(trace).includes("fixture@example.invalid"),
    "redaction flag or trace privacy missing",
  );
  console.log(
    "PASS redaction flag, trace privacy and JSON schema. Repair used:",
    !!trace.repaired,
  );
  for (const [setting, code] of [
    [{ budget_inr: 0 }, "budget_exceeded"],
    [{ budget_inr: 1, token_budget: 0 }, "token_budget_exceeded"],
    [{ rpm: 1, token_budget: 100000 }, "rate_limit"],
  ]) {
    phase = code;
    await post("/admin/policy", { id: a.id, ...setting });
    check(
      (await ask(a, "Limit check 123", 429)).body.error.code === code,
      "unexpected rejection",
    );
    console.log("PASS", code, "(expected HTTP 429)");
  }
  console.log(
    live ? "LIVE POLICY CHECK PASSED" : "OFFLINE POLICY CHECK PASSED",
  );
} catch (e) {
  console.error(
    phase,
    "FAILED",
    e.reason || "Check the gateway and try again.",
  );
  process.exitCode = 1;
} finally {
  for (const id of created) {
    try {
      await post("/admin/policy", { id, rpm: 0, budget_inr: 0 });
      await post("/admin/rotate", { id });
    } catch {
      console.error(
        "Could not disable a verification team. Check Teams & keys.",
      );
      process.exitCode = 1;
    }
  }
  await mock?.close();
}
