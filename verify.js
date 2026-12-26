import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { hash } from "./policy.js";

const live = process.argv.includes("--live");
const env = process.env;
if (
  live &&
  (!env.DATABASE_URL ||
    env.DEMO ||
    env.MOCK_URL ||
    env.EVAL_HOOKS !== "true" ||
    !env.ADMIN_TOKEN ||
    !env.GROQ_API_KEY ||
    env.SECOND_PROVIDER !== "gemini" ||
    !env.GEMINI_API_KEY)
) {
  console.error(
    "Check Supabase, Groq, Gemini, admin token and EVAL_HOOKS in .env.",
  );
  process.exit(1);
}
let base, close, token, control;
let phase = "startup";
const ids = [];
function expect(ok, code) {
  if (!ok) throw Object.assign(new Error(), { diagnostic: code });
}
async function post(path, body, key = env.ADMIN_TOKEN, headers = {}) {
  const res = await fetch(base + path, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(85000),
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + key,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const id = res.headers.get("x-request-id");
  if (id) ids.push(id);
  if (!res.ok) {
    const code = (await res.json()).error?.code;
    expect(
      false,
      "HTTP " +
        res.status +
        " " +
        (/^[a-z_]+$/.test(code) ? code : "request_failed"),
    );
  }
  return res;
}
const stats = async () => (await post("/admin/stats", {})).json();
try {
  if (live) {
    env.PORT = "0";
    env.HOST = "127.0.0.1";
    const { server } = await import("./server.js");
    if (!server.listening) await once(server, "listening");
    base = "http://127.0.0.1:" + server.address().port;
    close = () => server.close();
    console.log("Supabase gateway storage initialized");
  } else {
    env.SECOND_PROVIDER = "gemini";
    delete env.EMBEDDING_URL;
    const sandbox = await (await import("./harness.js")).start();
    base = sandbox.base;
    close = sandbox.close;
    console.log("Offline simulation only");
  }
  control = await import("./control.js");
  phase = "test team";
  token = (
    await (
      await post("/api/eval/team", {
        name: "Verification",
        budget_inr: 1,
        rpm: 10,
        ttl: 0,
      })
    ).json()
  ).api_key;
  expect(token, "missing_key");
  for (const provider of ["groq", "gemini"]) {
    const disabled = provider === "groq" ? "gemini" : "groq";
    for (const stream of [false, true]) {
      phase = provider + (stream ? " SSE" : " JSON");
      const r = await post(
        "/v1/chat/completions",
        {
          model: "auto",
          stream,
          max_tokens: 512,
          messages: [{ role: "user", content: "Reply with just the word OK." }],
        },
        token,
        { "X-Tomato-Chaos": "fail-provider=" + disabled },
      );
      if (stream) {
        const data = await r.text();
        expect(data.includes("data: [DONE]"), "stream_incomplete");
        const chunks = data
          .split("\n")
          .filter((x) => x.startsWith("data: {"))
          .map((x) => JSON.parse(x.slice(6)));
        expect(
          chunks.some((x) => x.choices?.[0]?.delta?.content?.trim()),
          "empty_stream",
        );
      } else {
        const answer = await r.json();
        expect(answer.choices?.[0]?.message?.content?.trim(), "empty_answer");
        expect(answer.usage?.total_tokens > 0, "missing_usage");
      }
      const trace = (await stats()).traces.find((t) => t.id === ids.at(-1));
      expect(
        trace?.provider === provider &&
          trace.status === 200 &&
          trace.tokens > 0,
        "trace_mismatch",
      );
      if (disabled === "groq") expect(trace.fallback, "fallback_missing");
      console.log(phase, "OK", trace.tokens, "tokens", trace.ms, "ms");
    }
  }
  phase = "refund agent";
  await post("/admin/agent", { order: "T101" });
  let job, details;
  for (let i = 0; i < 180; i++) {
    await pause(500);
    details = await stats();
    job = details.jobs.find((j) => j.kind === "agent");
    if (job && !job.pending) break;
  }
  expect(job && !job.pending, "agent_timeout");
  const agentTraces = details.traces.filter((t) => t.job === job.id);
  expect(
    job.result?.receipt?.inr === 499 &&
      job.result.steps.some((s) => s.name === "lookup_order") &&
      job.result.steps.some((s) => s.name === "issue_refund") &&
      job.result.reply?.trim(),
    "agent_incomplete",
  );
  expect(agentTraces.length >= 2, "agent_traces_missing");
  ids.push(...agentTraces.map((t) => t.id));
  console.log("Refund agent OK (mock order T101)");
  if (live) {
    phase = "Supabase trace persistence";
    for (let i = 0; i < 30; i++) {
      if ((await control.countStoredTraces(ids)) === ids.length) break;
      await pause(300);
    }
    expect(
      (await control.countStoredTraces(ids)) === ids.length,
      "missing_trace_rows",
    );
    console.log("Supabase OK", ids.length, "traces stored");
  }
  console.log(live ? "LIVE CHECK PASSED" : "OFFLINE CHECK PASSED");
} catch (e) {
  console.error(
    phase,
    "FAILED",
    e.diagnostic || "connection_or_configuration_error",
  );
  if (base && control)
    try {
      for (const t of (await stats()).traces.slice(0, 3))
        console.log(
          "Trace",
          t.status,
          t.error || "ok",
          t.attempts.join(" -> "),
        );
    } catch {}
  process.exitCode = 1;
} finally {
  if (token && control) {
    delete control.db.keys[hash(token)];
    await control.save();
  }
  await close?.();
}
