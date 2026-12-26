import { fail } from "./policy.js";
const env = process.env;
export const providers = [
  {
    name: "groq",
    model: env.GROQ_MODEL || "openai/gpt-oss-20b",
    url: "https://api.groq.com/openai/v1",
    quality: 1,
    input: 15,
    output: 32,
    ms: 350,
  },
  env.SECOND_PROVIDER === "gemini"
    ? {
        name: "gemini",
        model: env.GEMINI_MODEL || "gemini-3.1-flash-lite",
        url: "https://generativelanguage.googleapis.com/v1beta/openai",
        input: 22,
        output: 132,
        quality: 2,
        ms: 900,
      }
    : {
        name: "openai",
        model: env.OPENAI_MODEL || "gpt-4o-mini",
        url: "https://api.openai.com/v1",
        quality: 2,
        input: 13,
        output: 52,
        ms: 700,
      },
].map((p) => {
  const n = p.name.toUpperCase();
  return {
    ...p,
    input: Number(env[n + "_INPUT"] ?? p.input),
    output: Number(env[n + "_OUTPUT"] ?? p.output),
    secret: env[n + "_API_KEY"],
    url: env.DEMO ? env.MOCK_URL + "/" + p.name : p.url,
    failures: 0,
    open: 0,
    probe: false,
  };
});
export function route(model, policy) {
  const score = (p) =>
    policy === "quality"
      ? -p.quality
      : policy === "fastest"
        ? p.ms
        : p.input + p.output;
  return providers
    .slice()
    .sort(
      (a, b) =>
        Number(b.model === model) - Number(a.model === model) ||
        score(a) - score(b),
    );
}
export const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function stream(response, onChunk) {
  const decoder = new TextDecoder();
  let pending = "",
    usage,
    done = false;
  for await (const buf of response.body) {
    pending += decoder.decode(buf, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const value = line.slice(5).trim();
      if (value === "[DONE]") {
        done = true;
        continue;
      }
      if (!value) continue;
      const chunk = JSON.parse(value);
      if (chunk.error) throw Error();
      usage = chunk.usage || chunk.x_groq?.usage || usage;
      onChunk(chunk);
    }
  }
  if (!done && !usage) throw Error();
  return { usage };
}
export async function invoke(body, list, chaos, t, onChunk) {
  for (const [index, p] of list.entries()) {
    if (index) t.fallback = true;
    if (chaos === "fail-provider=" + p.name) {
      t.attempts.push(p.name + ":chaos");
      continue;
    }
    if (p.open > Date.now() || p.probe) {
      t.attempts.push(p.name + ":open");
      continue;
    }
    const probe = (p.probe = !!p.open);
    try {
      for (let i = 0; i < (probe ? 1 : 2); i++) {
        const start = performance.now();
        let status = 0;
        try {
          const payload = { ...body, model: p.model };
          if (body.stream && p.name !== "groq")
            payload.stream_options = { include_usage: true };
          const res = await fetch(p.url + "/chat/completions", {
            method: "POST",
            headers: {
              Authorization: "Bearer " + (env.DEMO ? "fixture" : p.secret),
              "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(Number(env.TIMEOUT_MS || 30000)),
          });
          status = res.status;
          if (!res.ok) {
            await res.body.cancel();
            if (status < 500 && status !== 429 && status !== 408)
              fail(400, "upstream_rejected");
            throw Error();
          }
          const answer = body.stream
            ? await stream(res, onChunk)
            : await res.json();
          if (!body.stream && !answer.choices?.[0]?.message) throw Error();
          p.ms = 0.8 * p.ms + 0.2 * (performance.now() - start);
          p.failures = p.open = 0;
          t.attempts.push(p.name + ":ok");
          t.provider = p.name;
          t.model = p.model;
          return { answer, p };
        } catch (e) {
          t.attempts.push(p.name + ":" + (status || "network"));
          if (e.status) throw e;
          if (++p.failures >= 3 || probe) p.open = Date.now() + 15000;
          if (t.sent) fail(502, "stream_interrupted");
          if (p.open || i) break;
          await delay(50 + Math.random() * 60);
        } finally {
          t.upstream_ms += performance.now() - start;
        }
      }
    } finally {
      p.probe = false;
    }
  }
  fail(503, "providers_unavailable");
}
