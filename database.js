import pg from "pg";
import fs from "node:fs";
import { X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";

export function databaseTLS(
  path = new URL("./prod-ca-2021.crt", import.meta.url),
) {
  const supplied = process.env.SUPABASE_CA_BASE64;
  if (!supplied && !fs.existsSync(path)) return { rejectUnauthorized: true };
  const cert = new X509Certificate(
    supplied ? Buffer.from(supplied, "base64") : fs.readFileSync(path),
  );
  if (
    !cert.ca ||
    !/supabase/i.test(cert.subject) ||
    Date.parse(cert.validFrom) > Date.now() ||
    Date.parse(cert.validTo) < Date.now()
  ) {
    throw Object.assign(Error("Invalid Supabase CA"), {
      code: "INVALID_SUPABASE_CA",
    });
  }
  return {
    rejectUnauthorized: true,
    ca: [...rootCertificates, cert.toString()],
  };
}

export function options(value) {
  const uri = new URL(value);
  if (
    !["postgresql:", "postgres:"].includes(uri.protocol) ||
    uri.port !== "5432" ||
    !uri.hostname.endsWith(".pooler.supabase.com") ||
    !uri.username.startsWith("postgres.") ||
    !uri.password ||
    uri.pathname !== "/postgres"
  )
    throw Error("Expected Supabase session pooler URL");
  return {
    host: uri.hostname,
    port: 5432,
    user: decodeURIComponent(uri.username),
    password: decodeURIComponent(uri.password),
    database: "postgres",
    ssl: databaseTLS(),
    connectionTimeoutMillis: 10000,
    query_timeout: 12000,
    keepAlive: true,
    application_name: "tomato",
  };
}
export async function connect(value) {
  const client = new pg.Client(options(value));
  client.on("error", () => {
    console.error("Database connection lost. Restart required.");
    process.exit(1);
  });
  await client.connect();
  return client;
}
export async function initialize(client) {
  const { rows } = await client.query(
    "SELECT pg_try_advisory_lock(778100, 914) AS acquired",
  );
  if (!rows[0].acquired) throw Error("Another gateway is already running");
  await client.query(
    fs.readFileSync(new URL("./schema.sql", import.meta.url), "utf8"),
  );
  const state = await client.query(
    "SELECT snapshot FROM tomato.gateway_state WHERE singleton=true",
  );
  return state.rows[0]?.snapshot;
}
export function writer(client) {
  // One write in flight. Each full snapshot includes all earlier ledger changes.
  let running = false,
    queued,
    failed;
  async function drain() {
    running = true;
    while (queued) {
      const batch = queued;
      queued = null;
      try {
        await client.query(
          "INSERT INTO tomato.gateway_state(singleton,snapshot) VALUES(true,$1::jsonb) ON CONFLICT(singleton) DO UPDATE SET snapshot=excluded.snapshot, updated_at=now()",
          [batch.json],
        );
        batch.resolve();
      } catch (error) {
        failed = error;
        batch.reject(error);
        queued?.reject(error);
        queued = null;
      }
    }
    running = false;
  }
  return (snapshot) => {
    if (failed) return Promise.reject(failed);
    const json = JSON.stringify(snapshot);
    if (!queued) {
      const batch = {};
      batch.done = new Promise((resolve, reject) =>
        Object.assign(batch, { resolve, reject }),
      );
      queued = batch;
    }
    queued.json = json;
    const done = queued.done;
    if (!running) void drain();
    return done;
  };
}
