import { test, after } from "node:test";
import assert from "node:assert/strict";
import { start } from "./harness.js";
import { setTimeout as wait } from "node:timers/promises";
import fs from "node:fs";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { once } from "node:events";
const originalFork = cp.fork;
let traceChild;
cp.fork = (path, ...args) => {
  const child = originalFork(path, ...args);
  if (String(path).endsWith("/traces.js")) traceChild = child;
  return child;
};
syncBuiltinESMExports();
const { base, call, json, team, chat, close, stats, seen, dir } = await start();
cp.fork = originalFork;
syncBuiltinESMExports();
after(close);
const secondary =
  process.env.SECOND_PROVIDER === "gemini" ? "gemini" : "openai";
const k = await team();
test("contract, authentication, unknown model, chaos", async () => {
  assert.deepEqual((await json("/api/eval/providers")).providers, [
    "groq",
    secondary,
  ]);
  assert.equal((await call("/v1/chat/completions", {}, "")).status, 401);
  assert.equal((await chat("bad", "hi")).status, 401);
  assert.equal((await call("/admin/stats", {}, k)).status, 401);
  for (const name of ["groq", secondary]) {
    const r = await chat(
      k,
      "hello",
      { model: "unknown" },
      { "X-Tomato-Chaos": "fail-provider=" + name },
    );
    assert.equal(r.status, 200);
    assert.notEqual(r.headers.get("x-provider"), name);
  }
});
test("PII removed before upstream and absent from traces, blocked topics never sent", async () => {
  const key = await team({ blocked_topics: ["betting"] });
  const n = seen.length;
  assert.equal((await chat(key, "BETTING")).status, 403);
  assert.equal(seen.length, n);
  await chat(key, "फोन ९८७६५४३२१०, abc@gmail.com, 2345 6789 1234, ABCDE1234F");
  assert.equal(
    seen.at(-1).body.messages[0].content,
    "फोन [PHONE], [EMAIL], [AADHAAR], [PAN]",
  );
  const log = dir + "/traces.ndjson";
  for (let retry = 0; retry < 150; retry++) {
    if (
      fs.existsSync(log) &&
      fs.readFileSync(log, "utf8").includes('"redacted":true')
    )
      break;
    await wait(20);
  }
  assert.match(fs.readFileSync(log, "utf8"), /"redacted":true/);
  assert.doesNotMatch(
    fs.readFileSync(dir + "/traces.ndjson", "utf8"),
    /gmail|ABCDE|९८७६/,
  );
});
test("RPM, ₹, token budgets, provider accounting and concurrent reservations", async () => {
  for (const config of [{ rpm: 0 }, { budget_inr: 0 }, { token_budget: 1 }])
    assert.equal((await chat(await team(config), "x")).status, 429);
  const x = await team({ rpm: 1 });
  assert.equal((await chat(x, "test")).status, 200);
  assert.equal((await chat(x, "test")).status, 429);
  const t = (await stats()).teams.at(-1);
  assert.equal(t.tokens, 15);
  assert.equal(t.micro, 310);
  const y = await team({ token_budget: 800 });
  const results = await Promise.all(
    [1, 2].map(() => chat(y, "x", { stream: true })),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 429]);
  await Promise.all(results.map((r) => r.text()));
});
test("concept cache isolates teams, numbers, polarity and settings", async () => {
  const ask = async (q, key = k, temperature = 0) =>
    (await chat(key, q, { temperature })).headers.get("x-cache");
  assert.equal(await ask("How do I get a refund?"), "MISS");
  assert.equal(await ask("How can I obtain a reimbursement?"), "HIT");
  assert.equal(await ask("How do I get a refund?", await team()), "MISS");
  assert.equal(await ask("How do I not get a refund?"), "MISS");
  assert.equal(await ask("How do I get a refund 2?"), "BYPASS");
  assert.equal(await ask("How do I get a refund?", k, 0.8), "BYPASS");
  const strict = await team({ threshold: 1 });
  await ask("How do I get a refund?", strict);
  assert.equal(await ask("How can I obtain a reimbursement?", strict), "MISS");
  const x = await team({ ttl: 0.02 });
  await ask("refund", x);
  await wait(40);
  assert.equal(await ask("refund", x), "MISS");
});
test("cache accepts typography but excludes sensitive, partial and fallback answers", async () => {
  const { cacheDecision } = await import("./policy.js");
  const decide = (content, finish_reason = "stop", fallback = false) =>
    cacheDecision({ message: { content }, finish_reason }, fallback);
  assert.equal(decide("Refund\u00a0policy\u2026"), "stored");
  assert.equal(decide("Email buyer@example.invalid"), "sensitive");
  assert.equal(decide("Phone ９８７６５４３２１０"), "sensitive");
  assert.equal(decide("Partial", "length"), "truncated");
  assert.equal(decide("Secondary", "stop", true), "fallback");
  const key = await team();
  const first = await chat(key, "How do I get a refund?", { max_tokens: 2048 });
  assert.equal(first.headers.get("x-cache-write"), "stored");
  const hit = await chat(key, "How can I obtain a reimbursement?", {
    max_tokens: 2048,
  });
  assert.equal(hit.headers.get("x-cache"), "HIT");
  assert.equal(hit.headers.get("x-cost-inr"), "0");
  const cached = await hit.json();
  assert.equal(cached.usage.total_tokens, 0);
  assert.equal(
    cached.choices[0].message.content,
    (await first.json()).choices[0].message.content,
  );
});
test("a sensitive provider answer is never replayed from cache", async () => {
  const key = await team();
  const count = seen.length;
  for (let i = 0; i < 2; i++) {
    const r = await chat(key, "Return a sample contact");
    assert.equal(r.headers.get("x-cache"), "MISS");
    assert.equal(r.headers.get("x-cache-write"), "sensitive");
    await r.text();
  }
  assert.equal(seen.length, count + 2);
});
test("tool call deltas and usage end with SSE DONE", async () => {
  const r = await chat(k, "T101", {
    stream: true,
    tools: [{ type: "function", function: { name: "lookup_order" } }],
  });
  assert.match(r.headers.get("content-type"), /text\/event-stream/);
  const data = await r.text();
  assert.match(data, /tool_calls/);
  assert.match(data, /total_tokens/);
  assert.match(data, /\[DONE\]\n\n$/);
});
test("schema repair runs once and bills both calls", async () => {
  const b = {
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "answer",
        schema: {
          type: "object",
          required: ["ok"],
          properties: { ok: { type: "boolean" } },
        },
      },
    },
  };
  const n = seen.length;
  const r = await chat(k, "return json", b);
  assert.equal(r.headers.get("x-cost-inr"), "0.00062");
  assert.equal((await r.json()).choices[0].message.content, '{"ok":true}');
  assert.equal((await chat(k, "never valid", b)).status, 502);
  assert.equal(seen.length, n + 4);
});
test("promotion, eval matrix and refund tool loop with idempotent receipt", async () => {
  await json("/admin/promote", { version: 2 });
  await chat(k, "", { prompt: "refund", variables: { request: "hello" } });
  assert.match(seen.at(-1).body.messages[0].content, /7 days/);
  async function job(kind, b) {
    assert.equal((await call("/admin/" + kind, b)).status, 200);
    for (let i = 0; i < 80; i++) {
      await wait(50);
      const j = (await stats()).jobs[0];
      if (!j.pending) {
        assert.ok(j.result, j.error);
        return j.result;
      }
    }
    assert.fail("job timeout");
  }
  const rows = (await job("eval", {})).rows;
  assert.equal(rows.length, 4);
  assert.ok(rows.every((r) => r.errors === 0 && r.inr > 0));
  const a = await job("agent", { order: "T101" });
  assert.equal(a.receipt.inr, 499);
  assert.deepEqual((await job("agent", { order: "T101" })).receipt, a.receipt);
  assert.equal((await job("agent", { order: "T102" })).receipt, undefined);
});
test("429, 5xx, open circuit, half-open probe and timeout", async () => {
  const { providers } = await import("./providers.js");
  const p = providers[0];
  for (const q of ["FAIL429", "FAIL503"])
    assert.equal((await chat(k, q)).headers.get("x-provider"), secondary);
  assert.ok(p.open > Date.now());
  const n = seen.length;
  await chat(k, "hello");
  assert.equal(seen.length, n + 1);
  p.open = Date.now() - 1;
  await chat(k, "hello");
  assert.equal(p.open, 0);
  assert.equal((await chat(k, "TIMEOUT")).headers.get("x-provider"), secondary);
});
test("console HTML and four page renderers using the stats API", async () => {
  const page = await (await call("/")).text();
  const script = page.split("<script>")[1].split("</script>")[0];
  const document = { getElementById: () => ({}) };
  const pages = new Function(
    "document",
    "fetch",
    "snapshot",
    script + ";s=snapshot;return [overview(),teams(),lab(),agent()]",
  )(
    document,
    () => Promise.resolve({ json: () => ({ demo: true }) }),
    await stats(),
  );
  for (const [i, title] of [
    "Request traces",
    "Save policy",
    "Compare on both models",
    "Request refund",
  ].entries())
    assert.ok(pages[i].includes(title));
});
test("rotate revokes old key and quality policy chooses preferred provider", async () => {
  const key = await team({ route: "quality" });
  const id = (await stats()).teams.at(-1).id;
  assert.equal(
    (await chat(key, "policy")).headers.get("x-provider"),
    secondary,
  );
  const rotated = await json("/admin/rotate", { id });
  assert.equal((await chat(key, "old")).status, 401);
  assert.equal((await chat(rotated.api_key, "new")).status, 200);
});
test("Supabase settings enforce session mode and TLS, state snapshots preserve write order", async () => {
  const { options, initialize, writer } = await import("./database.js");
  const fixture =
    "postgresql://postgres.fixture:example%40value@fixture.pooler.supabase.com:5432/postgres";
  assert.equal(options(fixture).password, "example@value");
  assert.equal(
    options(fixture + "?sslmode=disable").ssl.rejectUnauthorized,
    true,
  );
  assert.throws(() => options(fixture.replace("5432", "6543")));
  await assert.rejects(
    initialize({ query: async () => ({ rows: [{ acquired: false }] }) }),
  );
  const writes = [];
  const save = writer({
    query: async (sql, args) => {
      assert.match(sql, /ON CONFLICT/);
      writes.push(JSON.parse(args[0]));
    },
  });
  const snapshot = { n: 1 };
  const one = save(snapshot);
  snapshot.n = 2;
  await Promise.all([one, save(snapshot)]);
  assert.deepEqual(writes, [{ n: 1 }, { n: 2 }]);
  await Promise.all([save({ n: 3 }), save({ n: 4 }), save({ n: 5 })]);
  assert.deepEqual(writes.slice(2), [{ n: 3 }, { n: 5 }]);
  const broken = writer({
    query: async () => {
      throw Error("offline");
    },
  });
  const results = await Promise.allSettled([broken({}), broken({})]);
  assert.ok(results.every((x) => x.status === "rejected"));
  await assert.rejects(broken({}), /offline/);
});
test("dense vector lookup rejects wrong intents even when embedding vectors coincide", async () => {
  const { lookup, policy } = await import("./policy.js");
  const http = await import("node:http");
  const mock = http.createServer((_, r) =>
    r.end(JSON.stringify(Array(384).fill(1))),
  );
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  const old = process.env.EMBEDDING_URL;
  try {
    process.env.EMBEDDING_URL = "http://127.0.0.1:" + mock.address().port;
    const cache = [];
    const ask = (text) =>
      lookup(
        cache,
        "team",
        { messages: [{ role: "user", content: text }], temperature: 0 },
        policy(),
        false,
      );
    (await ask("How do I get a refund?")).save("ok");
    assert.equal(
      (await ask("What is the process for getting a refund?")).hit,
      "ok",
    );
    assert.equal((await ask("How long does a refund take?")).hit, undefined);
    assert.equal((await ask("How do I not get a refund?")).hit, undefined);
  } finally {
    mock.close();
    if (old) process.env.EMBEDDING_URL = old;
    else delete process.env.EMBEDDING_URL;
  }
});
test("dashboard separates bypass from misses and uses persisted provider measurements", async () => {
  const { summarize } = await import("./metrics.js");
  const rows = [500, 504, 1017, 812, 592, 436, 595].map((ms, i) => ({
    ms,
    status: 200,
    attempts: i < 4 ? ["groq:chaos"] : ["groq:ok"],
    job: i >= 4 ? "agent" : null,
    provider: i === 2 || i === 3 ? "gemini" : "groq",
    fallback: i === 2 || i === 3,
  }));
  const stats = summarize(rows);
  assert.equal(stats.hits, null);
  assert.equal(stats.recovered, 2);
  assert.equal(stats.p50, 592);
  assert.equal(stats.p95, 1017);
  assert.equal(stats.measured.groq.p95, 595);
  assert.equal(stats.measured.gemini.count, 2);
  assert.ok(stats.traces.every((t) => t.cache === "Bypass"));
  assert.equal(
    summarize([
      ...rows,
      { ...rows[0], cache: "Miss" },
      { ...rows[0], cache: "Hit", hit: true },
    ]).hits,
    0.5,
  );
});
test("console session restores the promoted prompt after refresh and sign-out revokes it", async () => {
  const header = { "X-Tomato-Console": "1" };
  assert.equal((await call("/admin/login", {}, "bad", header)).status, 401);
  const login = await call("/admin/login", {}, "local-only", header);
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie");
  assert.match(
    cookie,
    /HttpOnly; SameSite=Strict; Path=\/admin\/; Max-Age=28800/,
  );
  const Cookie = cookie.split(";")[0];
  const session = { ...header, Cookie };
  assert.equal((await call("/admin/stats", {}, "", { Cookie })).status, 401);
  assert.equal(
    (
      await call("/admin/stats", {}, "", {
        ...session,
        "sec-fetch-site": "cross-site",
      })
    ).status,
    401,
  );
  assert.equal(
    (await call("/admin/promote", { version: 2 }, "", session)).status,
    200,
  );
  const script = (await (await call("/")).text())
    .split("<script>")[1]
    .split("</script>")[0];
  async function reload() {
    const nodes = {};
    const document = { getElementById: (id) => (nodes[id] ??= { style: {} }) };
    const fetch = (url, opts) =>
      opts
        ? call(url, JSON.parse(opts.body), "", { ...opts.headers, Cookie })
        : call(url);
    new Function("document", "fetch", "globalThis", script)(document, fetch, {
      location: { hash: "#prompts" },
    });
    for (let i = 0; i < 100 && nodes.login.hidden === undefined; i++)
      await wait(10);
    return nodes;
  }
  const page = await reload();
  assert.equal(page.login.hidden, true);
  assert.match(page.view.innerHTML, /Prompt lab/);
  assert.match(page.view.innerHTML, /live v2/);
  const logout = await call("/admin/logout", {}, "", session);
  assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await call("/admin/stats", {}, "", session)).status, 401);
  assert.equal((await reload()).login.hidden, false);
  assert.equal((await stats()).live, 2);
});
test("review page drives refund tools, chaos, privacy, cache and charged shadow comparisons", async () => {
  const script = (await (await call("/review")).text())
    .split("<script>")[1]
    .split("</script>")[0];
  const document = {
    querySelectorAll: () => [],
    getElementById: () => ({ replaceChildren() {} }),
    createElement: () => ({ insertRow: () => ({ insertCell: () => ({}) }) }),
  };
  const { run, report } = new Function(
    "document",
    "fetch",
    script + ";return {run,report}",
  )(document, (path, opts) => fetch(base + path, opts));
  assert.match(await run("refund"), /T101|499/);
  assert.equal((await call("/api/eval/refund", undefined, k)).status, 404);
  await run("fallback");
  assert.equal((await report()).recovered, 1);
  assert.match(await run("privacy"), /^Redaction recorded/);
  assert.doesNotMatch(seen.at(-1).body.messages[0].content, /नौ आठ/);
  await run("cache");
  assert.equal((await report()).traces[0].hit, true);
  assert.equal((await run("streams")).split("\n").length, 4);
  await run("shadow");
  const s = await report();
  assert.equal(s.requests, 1);
  assert.equal(s.traces[0].parent, s.traces[1].id);
  assert.notEqual(s.traces[0].provider, s.traces[1].provider);
  assert.equal(s.experiments[0].errors, 0);
  assert.ok(s.experiments[0].cost > 0);
  const data = JSON.parse(await run("spend"));
  assert.equal(data.teams.length, 1);
  assert.equal(Number(data.teams[0].requests), 2);
  await run("ab");
  assert.equal(
    (await report()).experiments.reduce((a, g) => a + g.n, 0),
    2,
  );
});
test("A/B sticky assignment, isolation, MCP negotiation and IST boundaries", async () => {
  const id = await team({ ab_percent: 100 });
  for (let i = 0; i < 2; i++) {
    const r = await chat(id, "question", {}, { "X-Tomato-Subject": "subject" });
    assert.equal(r.headers.get("x-tomato-variant"), "B");
    assert.equal(r.headers.get("x-provider"), secondary);
  }
  const other = await team();
  assert.equal((await json("/v1/team/metrics", undefined, other)).requests, 0);
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  assert.equal((await call("/mcp", rpc, "invalid")).status, 401);
  assert.equal(
    (await json("/mcp", rpc, id)).result.tools[0].name,
    "team_spend",
  );
  assert.equal(
    (
      await call(
        "/mcp",
        { jsonrpc: "2.0", method: "notifications/initialized" },
        id,
      )
    ).status,
    202,
  );
  const { dayRange } = await import("./mcp.js");
  assert.equal(
    new Date(
      dayRange("yesterday", Date.parse("2026-12-27T18:30:00Z"))[0],
    ).toISOString(),
    "2026-12-26T18:30:00.000Z",
  );
});

test("metadata bypass and FAQ meaning boundaries", async () => {
  const key = await team();
  const ask = async (q) => (await chat(key, q)).headers.get("x-cache");
  for (const name of ["A", "B"]) {
    const r = await chat(key, "unused", {
      messages: [{ role: "user", name, content: "What is my name?" }],
    });
    assert.equal(r.headers.get("x-cache"), "BYPASS");
  }
  for (const [a, b] of [
    ["How do I get a refund?", "What is the process for getting a refund?"],
    ["How long does a refund take?", "What is the refund processing time?"],
    ["Can I return this order?", "Can I send this order back?"],
  ]) {
    assert.equal(await ask(a), "MISS");
    assert.equal(await ask(b), "HIT");
  }
  for (const text of [
    "Can I return this order? Answer in French",
    "Can I return this order? Answer in German",
    "How do I avoid a refund?",
    "Can I return this damaged order?",
  ])
    assert.equal(await ask(text), "MISS");
});
test("small INR budgets constrain defaults without changing explicit caps", async () => {
  for (const amount of [0.01, 0.05]) {
    const key = await team({ budget_inr: amount });
    const r = await chat(key, "Say OK");
    assert.equal(r.status, 200);
    const cap = Number(r.headers.get("x-tomato-max-tokens") ?? 512);
    const { providers } = await import("./providers.js");
    const { model, ...payload } = seen.at(-1).body;
    const bytes =
      Buffer.byteLength(JSON.stringify({ ...payload, max_tokens: 512 })) + 80;
    assert.ok(cap > 0 && cap <= 512);
    assert.ok(
      providers.every((p) => p.input * bytes + p.output * cap <= amount * 1e6),
    );
    assert.ok(
      cap === 512 ||
        providers.some(
          (p) => p.input * bytes + p.output * (cap + 1) > amount * 1e6,
        ),
    );
    assert.equal(seen.at(-1).body.max_tokens, cap);
    assert.equal(
      (await chat(key, "Other query", { max_tokens: 2048 })).status,
      429,
    );
  }
});
test("expired keys lose access and cleanup preserves billed spend", async () => {
  const { db } = await import("./control.js");
  const { hash } = await import("./policy.js");
  const key = await team({ playground: true });
  const t = db.teams[db.keys[hash(key)]];
  assert.ok(t.expiresAt - Date.now() <= 3600000);
  await chat(key, "hello");
  const spent = t.micro;
  t.expiresAt = Date.now() - 301000;
  assert.equal((await chat(key, "again")).status, 401);
  assert.equal((await call("/v1/team/metrics", undefined, key)).status, 401);
  await team();
  assert.equal(db.teams[t.id], undefined);
  assert.equal(db.retiredMicro, spent);
});
test("trace failure degrades readiness, preserves inference and self-heals", async () => {
  const stopped = once(traceChild, "close");
  traceChild.kill();
  await stopped;
  assert.equal((await call("/health")).status, 503);
  assert.equal((await chat(k, "probe")).status, 200);
  for (let i = 0; i < 150; i++) {
    if ((await call("/ready")).ok) break;
    await wait(50);
  }
  assert.equal((await call("/ready")).status, 200);
  assert.equal((await call("/admin/stats", {})).status, 200);
});

test("40 teams isolate FAQ hits, usage and traces across 50 simultaneous streams", async () => {
  const keys = await Promise.all(
    Array.from({ length: 40 }, () => team({ rpm: 5 })),
  );
  assert.equal(new Set(keys).size, 40);
  for (const [text, state] of [
    ["How do I get a refund?", "MISS"],
    ["How can I obtain a reimbursement?", "HIT"],
  ]) {
    await Promise.all(
      keys.map(async (key) => {
        const res = await chat(key, text);
        assert.equal(res.headers.get("x-cache"), state);
        await res.text();
      }),
    );
  }
  await Promise.all(
    Array.from({ length: 50 }, async (_, i) => {
      const res = await chat(
        keys[i % 40],
        "ping",
        { stream: true },
        { "X-Tomato-Chaos": "fail-provider=" + (i % 2 ? secondary : "groq") },
      );
      assert.equal(res.status, 200);
      const data = await res.text();
      assert.ok(data.includes("[DONE]") && data.includes("total_tokens"));
    }),
  );
  const groups = await Promise.all(
    keys.map(
      async (key) => (await json("/v1/team/metrics", undefined, key)).traces,
    ),
  );
  assert.equal(groups.flat().length, 130);
  assert.equal(new Set(groups.flat().map((r) => r.team)).size, 40);
  for (const rows of groups)
    assert.equal(new Set(rows.map((r) => r.team)).size, 1);
  assert.equal(
    groups.flat().reduce((sum, r) => sum + r.tokens, 0),
    1350,
  );
});
