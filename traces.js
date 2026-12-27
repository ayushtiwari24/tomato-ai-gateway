import fs from "node:fs";
import readline from "node:readline";
import { summarize } from "./metrics.js";
const path = process.env.DATA_DIR + "/traces.ndjson";
const recent = [];
function push(t) {
  recent.push(t);
  if (recent.length > 5000) recent.shift();
}
import { connect } from "./database.js";
const client = process.env.DATABASE_URL
  ? await connect(process.env.DATABASE_URL)
  : null;
if (client) {
  const { rows } = await client.query(
    "SELECT event FROM tomato.trace_events ORDER BY received_at DESC LIMIT 5000",
  );
  for (const row of rows.reverse()) push(row.event);
} else if (fs.existsSync(path)) {
  for await (const line of readline.createInterface({
    input: fs.createReadStream(path),
  })) {
    try {
      push(JSON.parse(line));
    } catch {}
  }
}
let inFlight = 0,
  lost = 0;
const out = client ? null : fs.createWriteStream(path, { flags: "a" });
process.on("message", async (m) => {
  if (m.query) {
    const rows = m.teamId ? recent.filter((t) => t.team === m.teamId) : recent;
    if (m.range) {
      let totals;
      try {
        const [start, end] = m.range;
        if (client) {
          totals = (
            await client.query(
              `SELECT event->>'team' AS team,
            sum((event->>'inr')::numeric) AS inr,count(*) AS requests
            FROM tomato.trace_events WHERE (event->>'at')::bigint >= $1 AND (event->>'at')::bigint < $2
            AND event->>'team' IS NOT NULL AND ($3::text IS NULL OR event->>'team'=$3)
            GROUP BY event->>'team' ORDER BY inr DESC LIMIT 40`,
              [start, end, m.teamId || null],
            )
          ).rows;
        } else {
          const byTeam = new Map();
          for (const row of rows) {
            if (!row.team || row.at < start || row.at >= end) continue;
            const result = byTeam.get(row.team) || {
              team: row.team,
              inr: 0,
              requests: 0,
            };
            result.inr += row.inr;
            result.requests++;
            byTeam.set(row.team, result);
          }
          totals = [...byTeam.values()]
            .sort((a, b) => b.inr - a.inr)
            .slice(0, 40);
        }
      } catch {
        totals = null;
      }
      process.send({ query: m.query, stats: { totals } });
      return;
    }
    process.send({
      query: m.query,
      stats: {
        traceWriteFailures: m.teamId ? undefined : lost,
        ...summarize(rows),
      },
    });
  } else {
    push(m);
    if (client) {
      if (inFlight >= 2000) {
        lost++;
        return;
      }
      inFlight++;
      client
        .query(
          "INSERT INTO tomato.trace_events(request_id,event) VALUES($1,$2::jsonb) ON CONFLICT DO NOTHING",
          [m.id, JSON.stringify(m)],
        )
        .catch(() => lost++)
        .finally(() => inFlight--);
    } else out.write(JSON.stringify(m) + "\n");
  }
});

process.send({ ready: true });
