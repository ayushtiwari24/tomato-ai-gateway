import { connect } from "./database.js";
import { providers } from "./providers.js";
const env = process.env;
if (env.DEMO || env.MOCK_URL)
  throw Error("Unset DEMO and MOCK_URL for real checks");
async function check(label, action) {
  try {
    const detail = await action();
    console.log(label, "OK", detail || "");
  } catch (e) {
    const code = e.cause?.code || e.code || "CONFIG_OR_CONNECTION_ERROR";
    const safe = /^[A-Z0-9_]{3,40}$/.test(code) ? code : "FAILED";
    console.log(label, "FAILED", safe);
    if (label === "Supabase" && safe === "SELF_SIGNED_CERT_IN_CHAIN")
      console.log("Save the project CA from Supabase Database Settings > SSL Configuration as prod-ca-2021.crt beside package.json.");
    process.exitCode = 1;
  }
}
await Promise.all([
  check("Supabase", async () => {
    const c = await connect(env.DATABASE_URL);
    try {
      await c.query("SELECT 1");
      return "read-only query succeeded";
    } finally {
      await c.end();
    }
  }),
  ...providers.map((p) =>
    check(p.name, async () => {
      if (!p.secret) throw Error();
      const r = await fetch(p.url + "/models", {
        headers: { Authorization: "Bearer " + p.secret },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw Object.assign(Error(), { code: "HTTP_" + r.status });
      const list = await r.json();
      if (
        !list.data?.some(
          (x) => x.id === p.model || x.id === "models/" + p.model,
        )
      ) {
        if (p.name === "groq") {
          const available = (list.data || []).map(x => x.id).filter(id => /^openai\/gpt-oss-(20|120)b$/.test(id));
          console.log("Groq GPT OSS options:", available.join(", ") || "none listed");
        }
        throw Object.assign(Error(), { code: "MODEL_NOT_LISTED" });
      }
      return "model listed";
    }),
  ),
]);
