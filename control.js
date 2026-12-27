import fs from "node:fs";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { hash, key, policy, fail, clean } from "./policy.js";
import { providers } from "./providers.js";
import { versions, dataset } from "./jobs.js";
const env = process.env;
export const dir = env.DATA_DIR || "data/live";
fs.mkdirSync(dir, { recursive: true });
const file = dir + "/state.json";
import { connect, initialize, writer } from "./database.js";
const remote = !!env.DATABASE_URL && !env.DEMO;
let client, persist, restored;
if (remote) {
  try {
    client = await connect(env.DATABASE_URL);
    restored = await initialize(client);
    persist = writer(client);
  } catch {
    console.error(
      "Cannot start Supabase storage. Run npm run check and verify only one gateway is active.",
    );
    process.exit(1);
  }
} else if (fs.existsSync(file)) restored = JSON.parse(fs.readFileSync(file));
export const db = restored ?? {
  teams: {},
  keys: {},
  versions,
  dataset,
  live: 1,
  refunds: {},
  jobs: [],
};
export async function save() {
  if (persist) {
    try {
      await persist(db);
      return;
    } catch {
      console.error("Durable save failed. Stopping to protect balances.");
      process.exit(1);
    }
  }
  fs.writeFileSync(file + ".tmp", JSON.stringify(db), { mode: 0o600 });
  fs.renameSync(file + ".tmp", file);
}
async function issue(id) {
  const api_key = key();
  db.keys[hash(api_key)] = id;
  await save();
  return { api_key };
}
export function create(input, expiresAt) {
  const id = randomUUID();
  db.teams[id] = {
    ...(expiresAt ? { expiresAt } : {}),
    id,
    name: clean(
      String(input.name || "Team " + (Object.keys(db.teams).length + 1)),
    ).slice(0, 60),
    policy: policy(input),
    tokens: 0,
    micro: 0,
  };
  return issue(id);
}
if (!db.internal) {
  await create({
    name: "Refund lab",
    budget_inr: 25,
    token_budget: 500000,
    rpm: 120,
  });
  db.internal = Object.keys(db.teams)[0];
  await save();
}
for (const team of Object.values(db.teams)) team.policy = policy(team.policy);
const internalKey = key();
for (const [k, v] of Object.entries(db.keys))
  if (v === db.internal && k === db.workerHash) delete db.keys[k];
db.workerHash = hash(internalKey);
db.keys[db.workerHash] = db.internal;
for (const j of db.jobs)
  if (j.pending) {
    j.pending = false;
    j.error = "Interrupted by restart";
  }
await save();
const childEnv = {
  DATA_DIR: dir,
  SystemRoot: env.SystemRoot || "",
  PATH: env.PATH,
};

const workers = [];
let trace,
  stopping = false;
const live = new Set();
const kinds = ["agent", "eval", "trace"];
export function readiness() {
  const missing = kinds.filter((kind) => !live.has(kind));
  return { ok: !missing.length, missing };
}
function spawnWorker(kind, attempt = 0) {
  if (stopping) return;
  const isTrace = kind === "trace";
  const child = fork(
    new URL(isTrace ? "./traces.js" : "./jobs.js", import.meta.url),
    [],
    {
      env: !isTrace
        ? { ...childEnv, JOB_WORKER: "1" }
        : remote
          ? {
              ...childEnv,
              DATABASE_URL: env.DATABASE_URL,
              SUPABASE_CA_BASE64: env.SUPABASE_CA_BASE64 || "",
            }
          : childEnv,

      execArgv: [],
    },
  );
  if (isTrace) trace = child;
  else workers[kinds.indexOf(kind)] = child;
  const started = Date.now();
  child.on("message", (m) => {
    if (m.ready) {
      live.add(kind);
      return;
    }
    if (isTrace) waiting.get(m.query)?.(m.stats);
    else void onJob(child, m);
  });
  child.on("error", () => {
    if (child.connected) child.kill();
  });
  child.once("close", () => {
    live.delete(kind);
    if (stopping) return;
    if (!isTrace) {
      const job = db.jobs.find((j) => j.pending && j.kind === kind);
      if (job) {
        job.pending = false;
        job.error = "Worker stopped. Check receipt before retrying.";
        void save();
      }
    } else {
      for (const finishQuery of waiting.values()) finishQuery(null);
    }
    const n = Date.now() - started > 30000 ? 0 : Math.min(attempt, 6);
    setTimeout(
      () => spawnWorker(kind, n + 1),
      Math.min(10000, 250 * 2 ** n),
    ).unref();
  });
  return child;
}
const waiting = new Map();
export async function countStoredTraces(ids) {
  if (!client) return null;
  const result = await client.query(
    "SELECT count(*)::int AS n FROM tomato.trace_events WHERE request_id = ANY($1::uuid[])",
    [ids],
  );
  return result.rows[0].n;
}
let dropped = 0,
  queued = 0;
export function record(t) {
  if (!trace.connected || queued >= 2000) {
    dropped++;
    return;
  }
  queued++;
  trace.send(t, (e) => {
    queued--;
    if (e) dropped++;
  });
}

export function stats(teamId, range) {
  if (!trace.connected) fail(503, "trace_worker_offline");
  return new Promise((resolve, reject) => {
    const query = randomUUID();
    const timer = setTimeout(() => {
      waiting.delete(query);
      reject(Error());
    }, 3000);
    waiting.set(query, (s) => {
      clearTimeout(timer);
      waiting.delete(query);
      if (s) resolve(s);
      else
        reject(
          Object.assign(Error(), { status: 503, code: "trace_worker_offline" }),
        );
    });
    trace.send({ query, teamId, range }, (err) => {
      if (err) waiting.get(query)?.(null);
    });
  });
}
export async function spend(teamId, range) {
  const { totals } = await stats(teamId, range);
  if (!totals) fail(503, "spend_unavailable");
  return totals.map((x) => ({
    team: db.teams[x.team]?.name || "Unknown",
    id: x.team,
    estimated_inr: Number(x.inr),
    requests: Number(x.requests),
  }));
}
async function onJob(w, m) {
  if (m.rid) {
    db.refunds[m.id] ??= { receipt: randomUUID(), inr: m.inr };
    await save();
    if (w.connected) w.send({ rid: m.rid, receipt: db.refunds[m.id] });
    return;
  }
  const job = db.jobs.find((j) => j.id === m.id);
  if (job) {
    Object.assign(job, m, { pending: false });
    await save();
  }
}
for (const kind of kinds) spawnWorker(kind);
export function finish() {
  stopping = true;
  for (const w of [...workers, trace]) w.kill();
  client?.end();
}
export async function admin(path, b, url, owner) {
  const team = Object.hasOwn(db.teams, b.id) ? db.teams[b.id] : null;
  switch (path) {
    case "stats":
      return {
        ...(await stats()),
        dropped,
        demo: !!env.DEMO,
        teams: Object.values(db.teams),
        versions: db.versions,
        live: db.live,
        dataset: db.dataset,
        jobs: db.jobs,
        providers: providers.map(({ name, model, ms, open, failures }) => ({
          name,
          model,
          ms,
          open,
          failures,
        })),
      };
    case "team":
      return create(b);
    case "policy":
      if (!team) fail(404, "unknown_team");
      team.policy = policy(b, team.policy);
      break;
    case "rotate":
      if (!team || team.id === db.internal) fail(400, "invalid_team");
      for (const [k, v] of Object.entries(db.keys))
        if (v === team.id) delete db.keys[k];
      return issue(team.id);
    case "version":
      if (typeof b.template !== "string" || !b.template.includes("{{request}}"))
        fail(400, "include_request_variable");
      db.versions.push(clean(b.template));
      break;
    case "promote":
      if (!Number.isInteger(b.version) || !db.versions[b.version - 1])
        fail(400, "unknown_version");
      db.live = b.version;
      break;
    case "dataset":
      if (
        !Array.isArray(b.rows) ||
        !b.rows.length ||
        b.rows.length > 50 ||
        b.rows.some(
          (r) =>
            typeof r?.request !== "string" || typeof r.expected !== "string",
        )
      )
        fail(400, "invalid_dataset");
      db.dataset = clean(b.rows);
      break;
    case "agent":
    case "eval": {
      if (db.jobs.some((j) => j.pending && j.kind === path))
        fail(409, "already_running");
      if (
        path === "agent" &&
        (typeof b.order !== "string" || !/^T10[123]$/.test(b.order))
      )
        fail(400, "unknown_order");
      const indices = [b.a ?? 1, b.b ?? 2];
      if (indices.some((n) => !Number.isInteger(n) || !db.versions[n - 1]))
        fail(400, "unknown_version");
      const job = {
        id: randomUUID(),
        kind: path,
        pending: true,
        ...(owner ? { owner: owner.id } : {}),
        order: b.order,
        indices,
      };
      const w = workers[path === "agent" ? 0 : 1];
      if (!w.connected) fail(503, "worker_offline");
      db.jobs.unshift(job);
      db.jobs.length = Math.min(30, db.jobs.length);
      w.send({
        ...job,
        url,
        key: owner?.key || internalKey,
        versions: indices.map((n) => db.versions[n - 1]),
        dataset: db.dataset,
        models: providers.map((p) => p.model),
      });
      await save();
      return { ok: true, id: job.id };
    }
    default:
      fail(404, "not_found");
  }
  await save();
  return { ok: true };
}
