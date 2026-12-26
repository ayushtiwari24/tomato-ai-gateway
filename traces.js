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
process.on("message", (m) => {
  if (m.query) {
    process.send({
      query: m.query,
      stats: {
        traceWriteFailures: lost,
        ...summarize(recent),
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
