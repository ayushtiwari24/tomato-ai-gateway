// Explicit opt-in. These calls may spend money.
import assert from "node:assert/strict";
const base = process.env.GATEWAY_URL || "http://127.0.0.1:8080";
if (process.env.ALLOW_LIVE_CALLS !== "yes")
  throw Error("Set ALLOW_LIVE_CALLS=yes to authorize live provider use.");
const health = await (await fetch(base + "/health")).json();
assert.equal(health.demo, false);
const { api_key } = await (
  await fetch(base + "/api/eval/team", { method: "POST", body: "{}" })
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
        max_tokens: 64,
        messages: [{ role: "user", content: "Reply with just OK." }],
      }),
    });
    assert.equal(r.status, 200);
    if (stream) {
      const data = await r.text();
      assert.match(data, /\[DONE\]/);
      assert.match(data, /prompt_tokens/);
    } else {
      const j = await r.json();
      assert.ok(j.usage.total_tokens > 0);
      assert.ok(providers.includes(r.headers.get("x-provider")));
      assert.notEqual(r.headers.get("x-provider"), name);
    }
    console.log("passed", name, "disabled", stream ? "SSE" : "JSON");
  }
}
