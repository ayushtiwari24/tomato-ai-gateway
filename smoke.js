// Explicit opt-in. These calls may spend money.
import assert from "node:assert/strict";
const base = process.env.GATEWAY_URL || "http://127.0.0.1:8080";
if (process.env.ALLOW_LIVE_CALLS !== "yes")
  throw Error("Set ALLOW_LIVE_CALLS=yes to authorize live provider use.");
const health = await (await fetch(base + "/health")).json();
assert.equal(health.demo, false);
const { api_key } = await (
  await fetch(base + "/api/eval/team", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({name:"Deployment check", rpm:4, budget_inr:1, ttl:0}),
  })
).json();
assert.ok(api_key);
const { providers } = await (await fetch(base + "/api/eval/providers")).json();
assert.ok(providers.length >= 2);
for (const name of providers) {
  for (const stream of [false, true]) {
    const r = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + api_key,
        "X-Tomato-Chaos": "fail-provider=" + name,
      },
      body: JSON.stringify({
        model: "auto",
        stream,
        max_tokens: 512,
        messages: [{ role: "user", content: "Reply with just OK." }],
      }),
    });
    assert.equal(r.status, 200);
    if (stream) {
      const data = await r.text();
      assert.ok(data.includes("data: [DONE]"), "Incomplete SSE stream");
      const chunks = data.split("\n")
        .filter(line => line.startsWith("data: {"))
        .map(line => JSON.parse(line.slice(6)));
      assert.ok(chunks.some(chunk => chunk.choices?.[0]?.delta?.content?.trim()),
        "Stream has no visible answer");
      assert.ok(chunks.some(chunk => (chunk.usage ?? chunk.x_groq?.usage)?.total_tokens > 0),
        "Missing stream token counts");
    } else {
      const j = await r.json();
      assert.ok(j.choices?.[0]?.message?.content?.trim(), "Empty JSON answer");
      assert.ok(j.usage.total_tokens > 0);
      assert.ok(providers.includes(r.headers.get("x-provider")));
      assert.notEqual(r.headers.get("x-provider"), name);
    }
    console.log("passed", name, "disabled", stream ? "SSE" : "JSON");
  }
}
console.log("DEPLOYMENT CHECK PASSED");
