import http from "node:http";
import fs from "node:fs";
import { randomUUID, randomBytes } from "node:crypto";
import { providers, invoke, route } from "./providers.js";
import {
  clean,
  hash,
  lookup,
  validator,
  fail,
  cacheDecision,
} from "./policy.js";
import { render } from "./jobs.js";
import {
  db,
  admin,
  save,
  record,
  finish,
  create,
  stats,
  spend,
  readiness,
} from "./control.js";
import { experiment, scheduleShadow } from "./experiments.js";
import { rpc } from "./mcp.js";
const env = process.env,
  hooks = env.EVAL_HOOKS === "true";
if (
  !env.ADMIN_TOKEN ||
  (!env.DEMO &&
    (env.ADMIN_TOKEN.length < 20 ||
      providers.some((p) => !p.secret || !(p.input > 0 && p.output > 0))))
) {
  console.error(
    "Set ADMIN_TOKEN (20+ characters), provider keys and valid prices, or use npm run demo",
  );
  finish();
  process.exit(1);
}
const html = fs.readFileSync(new URL("./index.html", import.meta.url));
const reviewer = fs.readFileSync(new URL("./review.html", import.meta.url));
const windows = new Map(),
  holds = new Map(),
  cache = [];
function activeTeam(digest) {
  const team = db.teams[db.keys[digest]];
  return team && (!team.expiresAt || team.expiresAt > Date.now())
    ? team.id
    : undefined;
}
// Expire access immediately. Keep a grace period for outstanding requests
// and move settled spend into a cumulative ledger before reclaiming slots.
function reclaim() {
  const cutoff = Date.now() - 300000;
  for (const team of Object.values(db.teams)) {
    const id = team.id;
    if (
      !team.expiresAt ||
      team.expiresAt > cutoff ||
      holds.get(id)?.tokens ||
      db.jobs.some((j) => j.owner === id && j.pending)
    )
      continue;
    for (const [digest, owner] of Object.entries(db.keys)) {
      if (owner === id) {
        delete db.keys[digest];
        windows.delete(digest);
      }
    }
    holds.delete(id);
    db.retiredMicro = (db.retiredMicro || 0) + team.micro;
    delete db.teams[id];
  }
}
function send(res, obj, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}
async function read(req) {
  const chunks = [];
  let size = 0;
  for await (const b of req) {
    if ((size += b.length) > 131072) fail(413, "too_large");
    chunks.push(b);
  }
  try {
    const b = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    if (b && typeof b === "object" && !Array.isArray(b)) return b;
  } catch {}
  fail(400, "invalid_json");
}
function reserve(team, list, body, count) {
  const p = team.policy,
    h = holds.get(team.id) || { tokens: 0, micro: 0 };
  const input =
    Buffer.byteLength(JSON.stringify(body)) + 64 + 16 * body.messages.length;
  const repair = count === 2 ? 1400 : 0;
  const tokens = (input + body.max_tokens) * count + repair;
  const micro = Math.ceil(
    Math.max(
      ...list.map(
        (x) =>
          x.input * (input * count + repair) +
          x.output * body.max_tokens * count,
      ),
    ),
  );
  const spent = Object.values(db.teams).reduce(
    (sum, x) => sum + x.micro,
    db.retiredMicro || 0,
  );
  const reserved = [...holds.values()].reduce((sum, x) => sum + x.micro, 0);
  if (spent + reserved + micro > Number(env.GLOBAL_BUDGET_INR || 50) * 1e6)
    fail(429, "platform_budget_exceeded");
  if (team.tokens + h.tokens + tokens > p.token_budget)
    fail(429, "token_budget_exceeded");
  if (team.micro + h.micro + micro > p.budget_inr * 1e6)
    fail(429, "budget_exceeded");
  h.micro += micro;
  h.tokens += tokens;
  holds.set(team.id, h);
  return () => {
    h.micro -= micro;
    h.tokens -= tokens;
  };
}
async function settle(team, t, u, provider) {
  if (
    ![u?.prompt_tokens, u?.completion_tokens].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    )
  )
    fail(502, "missing_usage");
  const tokens = u.total_tokens ?? u.prompt_tokens + u.completion_tokens;
  if (!Number.isSafeInteger(tokens) || tokens < 0) fail(502, "invalid_usage");
  const micro = Math.round(
    u.prompt_tokens * provider.input + u.completion_tokens * provider.output,
  );
  team.micro += micro;
  team.tokens += tokens;
  t.tokens += tokens;
  t.inr += micro / 1e6;
  t.prompt_tokens = (t.prompt_tokens || 0) + u.prompt_tokens;
  t.completion_tokens = (t.completion_tokens || 0) + u.completion_tokens;
  await save();
}
async function chat(req, res, t, token) {
  if (!token) fail(401, "invalid_api_key");
  const k = hash(token),
    team = db.teams[activeTeam(k)];
  if (!team) fail(401, "invalid_api_key");
  t.team = team.id;
  const p = team.policy,
    now = Date.now(),
    times = (windows.get(k) || []).filter((x) => x > now - 60000);
  t.route = p.route;
  if (times.length >= p.rpm) {
    res.setHeader(
      "Retry-After",
      Math.max(1, Math.ceil(((times[0] ?? now) + 60000 - now) / 1000)),
    );
    fail(429, "rate_limit");
  }
  windows.set(k, [...times, now]);
  const b = await read(req);
  if (typeof b.model !== "string" || !b.model.trim())
    fail(400, "invalid_model");
  const job = db.jobs.find(
    (j) =>
      (j.owner || db.internal) === team.id &&
      j.id === req.headers["x-job"] &&
      j.pending,
  );
  if (job) t.job = job.id;
  if (job?.kind === "eval") {
    const version = Number(req.headers["x-eval-version"]);
    if (!job.indices.includes(version)) fail(400, "unknown_eval_version");
    t.version = version;
  }
  if (b.prompt === "refund") {
    t.version = db.live;
    try {
      b.messages = [
        {
          role: "user",
          content: render(db.versions[db.live - 1], b.variables || {}),
        },
      ];
    } catch {
      fail(400, "missing_variable");
    }
  }
  if (
    !Array.isArray(b.messages) ||
    !b.messages.length ||
    b.messages.some(
      (m) =>
        !m ||
        !["system", "developer", "user", "assistant", "tool"].includes(
          m.role,
        ) ||
        (typeof m.content !== "string" && !m.tool_calls),
    ) ||
    (b.n && b.n !== 1)
  )
    fail(400, "invalid_messages");
  const body = {
    temperature: 0,
    messages: b.messages,
    max_tokens: b.max_completion_tokens ?? b.max_tokens ?? 512,
    stream: b.stream === true,
  };
  if (
    !Number.isInteger(body.max_tokens) ||
    body.max_tokens < 1 ||
    body.max_tokens > 4096
  )
    fail(400, "invalid_max_tokens");
  for (const key of [
    "temperature",
    "top_p",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
    "stop",
    "seed",
    "response_format",
    "frequency_penalty",
    "presence_penalty",
  ])
    if (b[key] !== undefined) body[key] = b[key];
  const before = JSON.stringify(body);
  if (
    p.blocked_topics.some((x) =>
      JSON.stringify([body.messages, body.tools])
        .normalize("NFKC")
        .replace(/[\u200B-\u200D\uFEFF]/g, "")
        .toLowerCase()
        .includes(x.normalize("NFKC").toLowerCase()),
    )
  )
    fail(403, "blocked_topic");
  Object.assign(body, clean(body));
  if (JSON.stringify(body) !== before) t.redacted = true;
  const spec =
    body.response_format?.type === "json_schema"
      ? body.response_format.json_schema
      : null;
  if (body.response_format?.type === "json_schema" && !spec?.schema)
    fail(400, "missing_schema");
  const valid = validator(spec?.schema);
  const buffered = valid && body.stream;
  if (valid) {
    body.stream = false;
    body.response_format = { type: "json_object" };
    body.messages = [...body.messages];
    body.messages.unshift({
      role: "system",
      content:
        "Return JSON only matching this schema: " + JSON.stringify(spec.schema),
    });
  }
  const chaos = hooks ? req.headers["x-tomato-chaos"] : null;
  t.route = p.route;
  let list = route(b.model, p.route);
  const eligible =
    !job &&
    !chaos &&
    !list.some((x) => x.model === b.model) &&
    !body.tools &&
    !valid &&
    body.messages.length === 1 &&
    body.messages[0].role === "user";
  if (eligible) {
    list = experiment(team, req.headers["x-tomato-subject"], list, t);
    if (t.arm) res.setHeader("X-Tomato-Variant", t.arm);
  }
  if (job?.kind === "eval") list = list.filter((x) => x.model === b.model);
  const entry = await lookup(
    cache,
    team.id,
    { ...body, model: list[0].model },
    p,
    job || chaos || t.redacted || t.arm || (eligible && p.shadow_percent),
  );
  res.setHeader("X-Request-Id", t.id);
  t.cache = entry.hit ? "Hit" : entry.save ? "Miss" : "Bypass";
  res.setHeader("X-Cache", t.cache.toUpperCase());
  if (entry.hit) {
    t.hit = true;
    t.model = entry.hit.model;
    t.provider = "cache";
    res.setHeader("X-Cost-INR", "0");
    return send(res, {
      ...entry.hit,
      id: "chatcmpl-" + t.id,
      created: Math.floor(now / 1000),
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
  }
  // An explicit output limit is a caller contract. Only the default can
  // shrink to fit the remaining INR allowance, including fallback and repair.
  if (b.max_tokens == null && b.max_completion_tokens == null) {
    const available =
      p.budget_inr * 1e6 - team.micro - (holds.get(team.id)?.micro || 0);
    const rounds = valid ? 2 : 1;
    const input =
      Buffer.byteLength(JSON.stringify(body)) + 64 + 16 * body.messages.length;
    const room = Math.min(
      ...list.map((x) =>
        Math.floor(
          (available - x.input * (input * rounds + (valid ? 1400 : 0))) /
            (rounds * x.output),
        ),
      ),
    );
    if (room < 1) fail(429, "budget_exceeded");
    if (room < body.max_tokens) {
      body.max_tokens = room;
      res.setHeader("X-Tomato-Max-Tokens", String(room));
      t.outputCap = room;
    }
  }
  const release = reserve(team, list, body, valid ? 2 : 1);
  function chunk(obj) {
    if (!t.sent) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "X-Accel-Buffering": "no",
      });
      t.sent = true;
    }
    if (!res.destroyed) res.write("data: " + JSON.stringify(obj) + "\n\n");
  }
  try {
    for (let round = 0; round < 2; round++) {
      const { answer, p: provider } = await invoke(body, list, chaos, t, chunk);
      const u = answer.usage;
      await settle(team, t, u, provider);
      if (body.stream) return res.end("data: [DONE]\n\n");
      res.setHeader("X-Cost-INR", String(t.inr));
      res.setHeader("X-Provider", provider.name);
      const msg = answer.choices[0].message;
      if (valid) {
        let ok = false;
        try {
          ok = valid(JSON.parse(msg.content));
        } catch {}
        if (!ok) {
          if (round) fail(502, "invalid_output");
          t.repaired = true;
          body.messages.push({
            role: "user",
            content:
              "Your output failed validation. Regenerate valid JSON matching the schema exactly. Invalid answer excerpt: " +
              clean(String(msg.content)).slice(0, 240),
          });
          continue;
        }
      }
      if (buffered) {
        const base = {
          id: answer.id,
          model: answer.model,
          created: answer.created,
          object: "chat.completion.chunk",
        };
        chunk({
          ...base,
          choices: [{ index: 0, delta: msg, finish_reason: null }],
        });
        chunk({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        });
        if (b.stream_options?.include_usage)
          chunk({ ...base, choices: [], usage: u });
        return res.end("data: [DONE]\n\n");
      }
      if (entry.save) {
        t.cacheWrite = cacheDecision(answer.choices[0], t.fallback);
        if (t.cacheWrite === "stored") {
          // Keep only the visible answer, never extra provider or reasoning fields.
          entry.save({
            object: "chat.completion",
            model: answer.model || provider.model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: msg.content },
                finish_reason: "stop",
              },
            ],
          });
        }
        res.setHeader("X-Cache-Write", t.cacheWrite);
      }
      send(res, answer);
      if (eligible && p.shadow_percent)
        scheduleShadow({
          team,
          body,
          primary: t,
          answer,
          candidate: list[1],
          reserve,
          settle,
          record,
        });
      return;
    }
  } finally {
    release();
  }
}
const sessions = new Map();
const lifetime = 8 * 60 * 60;
function cookie(res, id) {
  const secure =
    !env.HOST || ["localhost", "127.0.0.1", "::1"].includes(env.HOST)
      ? ""
      : "; Secure";
  res.setHeader(
    "Set-Cookie",
    "tomato_admin=" +
      id +
      "; HttpOnly; SameSite=Strict; Path=/admin/; Max-Age=" +
      (id ? lifetime : 0) +
      secure,
  );
}
function authorizeConsole(req, res, path, token) {
  const id = req.headers.cookie?.match(
    /(?:^|;\s*)tomato_admin=([a-f0-9]{64})(?:;|$)/,
  )?.[1];
  const browser =
    req.headers["x-tomato-console"] === "1" &&
    (!req.headers["sec-fetch-site"] ||
      req.headers["sec-fetch-site"] === "same-origin");
  if (path === "/admin/login" || path === "/admin/logout") {
    if (!browser) fail(403, "same_origin_required");
    if (path === "/admin/login" && token !== env.ADMIN_TOKEN)
      fail(401, "invalid_admin_token");
    sessions.delete(id);
    let next = "";
    if (path === "/admin/login") {
      const now = Date.now();
      for (const [key, expiry] of sessions)
        if (expiry <= now) sessions.delete(key);
      if (sessions.size >= 128) sessions.delete(sessions.keys().next().value);
      next = randomBytes(32).toString("hex");
      sessions.set(next, now + lifetime * 1000);
    }
    cookie(res, next);
    send(res, { ok: true });
    return false;
  }
  if (token === env.ADMIN_TOKEN) return true;
  if (!browser || !(sessions.get(id) > Date.now())) fail(401, "unauthorized");
  return true;
}
export const server = http.createServer(async (req, res) => {
  const path = req.url,
    post = req.method === "POST",
    token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
  res.setHeader("Cache-Control", "no-store");
  let t;
  try {
    if (path === "/" || (hooks && path === "/review")) {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "X-Frame-Options": "DENY",
      });
      return res.end(path === "/" ? html : reviewer);
    }
    if (path === "/ready" || path === "/health") {
      const state = readiness();
      return send(
        res,
        {
          ...state,
          demo: !!env.DEMO,
          release: "1.2.0",
          review: hooks,
        },
        state.ok ? 200 : 503,
      );
    }
    if (hooks && path === "/api/eval/refund") {
      const id = token && activeTeam(hash(token));
      if (!id) fail(401, "invalid_api_key");
      if (post) {
        const { order } = await read(req);
        return send(
          res,
          await admin(
            "agent",
            { order },
            "http://127.0.0.1:" + server.address().port,
            { id, key: token },
          ),
          202,
        );
      }
      const job = db.jobs.find((j) => j.owner === id && j.kind === "agent");
      if (!job) fail(404, "no_refund_job");
      return send(res, job);
    }
    if (path === "/mcp" || path === "/v1/team/metrics") {
      const root = token === env.ADMIN_TOKEN,
        teamId = token && activeTeam(hash(token));
      if (!root && !teamId) fail(401, "invalid_api_key");
      if (path === "/v1/team/metrics") {
        if (!teamId) fail(403, "team_key_required");
        if (req.method !== "GET") fail(405, "method_not_allowed");
        return send(res, await stats(teamId));
      }
      if (
        req.headers.origin &&
        ![
          "https://" + req.headers.host,
          ...(env.DEMO ? ["http://" + req.headers.host] : []),
        ].includes(req.headers.origin)
      )
        fail(403, "invalid_origin");
      if (!post) {
        res.setHeader("Allow", "POST");
        fail(405, "method_not_allowed");
      }
      const reply = await rpc(
        await read(req),
        (range) => spend(root ? null : teamId, range),
        root,
      );
      if (reply === null) {
        res.writeHead(202);
        return res.end();
      }
      return send(res, reply);
    }
    if (post && path === "/v1/chat/completions") {
      t = {
        id: randomUUID(),
        at: Date.now(),
        status: 200,
        tokens: 0,
        inr: 0,
        hit: false,
        cache: "Bypass",
        fallback: false,
        attempts: [],
        upstream_ms: 0,
      };
      return await chat(req, res, t, token);
    }
    if (hooks && post && path === "/api/eval/team") {
      const input = await read(req);
      reclaim();
      if (Object.keys(db.teams).length >= Number(env.MAX_TEAMS || 200))
        fail(429, "team_capacity");
      return send(
        res,
        await create(
          input,
          Date.now() + (input.playground === true ? 1 : 168) * 3600000,
        ),
      );
    }
    if (hooks && req.method === "GET" && path === "/api/eval/providers")
      return send(res, { providers: providers.map((p) => p.name) });
    if (post && path.startsWith("/admin/")) {
      if (!authorizeConsole(req, res, path, token)) return;
      return send(
        res,
        await admin(
          path.slice(7),
          await read(req),
          "http://127.0.0.1:" + server.address().port,
        ),
      );
    }
    fail(404, "not_found");
  } catch (e) {
    const status = e.status || 500,
      code = e.status ? e.code : "internal_error";
    if (t) {
      t.status = status;
      t.error = code;
    }
    if (res.headersSent)
      res.end("data: " + JSON.stringify({ error: { code } }) + "\n\n");
    else
      send(
        res,
        {
          error: {
            message: code,
            type: status === 429 ? "rate_limit_error" : "request_error",
            code,
          },
        },
        status,
      );
  } finally {
    if (t) {
      t.ms = Date.now() - t.at;
      t.overhead_ms = Math.max(0, t.ms - t.upstream_ms);
      record(t);
    }
  }
});
server.listen(Number(env.PORT ?? 8080), env.HOST || "127.0.0.1", () =>
  console.log(
    "Tomato http://localhost:" +
      server.address().port +
      (env.DEMO ? " | simulated providers | admin token local-only" : ""),
  ),
);
server.on("close", finish);
