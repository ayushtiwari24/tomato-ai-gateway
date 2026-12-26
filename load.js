import { start } from "./harness.js";
const { chat, team, stats, close } = await start();
try {
  const k = await team({ rpm: 500, token_budget: 1000000 });
  async function batch() {
    await Promise.all(
      Array.from({ length: 50 }, async () => {
        const r = await chat(k, "ping", { stream: true });
        if (!r.ok || !(await r.text()).includes("[DONE]"))
          throw Error("failed stream");
      }),
    );
  }
  await batch();
  await batch();
  await new Promise((r) => setTimeout(r, 100));
  const rows = (await stats()).traces.slice(0, 50);
  if (rows.length !== 50 || rows.some((t) => t.status !== 200))
    throw Error("incomplete traces");
  for (const col of ["ms", "upstream_ms", "overhead_ms"]) {
    const values = rows.map((t) => t[col]).sort((a, b) => a - b);
    console.log(
      col,
      "p50",
      values[24].toFixed(2),
      "p95",
      values[47].toFixed(2),
    );
  }
} finally {
  await close();
}
