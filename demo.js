import http from "node:http";
import { randomUUID } from "node:crypto";
export async function fixture() {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const b of req) raw += b;
    const body = JSON.parse(raw),
      { model, messages, tools } = body;
    seen.push({ path: req.url, body });
    const last = messages.at(-1),
      q = messages.find((x) => x.role === "user")?.content || "";
    if (req.url.startsWith("/groq") && q.startsWith("FAIL")) {
      res.writeHead(Number(q.slice(4)));
      res.end();
      return;
    }
    if (req.url.startsWith("/groq") && q === "TIMEOUT")
      await new Promise((r) => setTimeout(r, 1500));
    let message = { role: "assistant", content: "Fixture reply: " + q };
    if (q === "Return a sample contact")
      message.content = "Contact refunds@example.invalid";
    if (body.response_format)
      message.content =
        !last.content?.startsWith("Your output failed") || q === "never valid"
          ? "invalid"
          : '{"ok":true}';
    if (q.includes("Request:"))
      message.content =
        q.includes("14 days") || (q.includes("transit") && q.includes("7 days"))
          ? "DENY"
          : "APPROVE";
    if (tools) {
      const order_id = q.match(/T\d+/)?.[0];
      const observation =
        last.role === "tool" ? JSON.parse(last.content) : null;
      const name = !observation
        ? tools[0].function.name
        : observation.delivered && observation.days <= 7
          ? "issue_refund"
          : null;
      if (name)
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_" + randomUUID(),
              type: "function",
              function: { name, arguments: JSON.stringify({ order_id }) },
            },
          ],
        };
      else
        message.content = observation.receipt
          ? "Refund issued for ₹" + observation.inr
          : "Order is not eligible.";
    }
    const base = {
      id: "chatcmpl-" + randomUUID(),
      model,
      created: Math.floor(Date.now() / 1000),
    };
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
    const finish_reason = message.tool_calls ? "tool_calls" : "stop";
    if (body.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices, extra = {}) =>
        res.write(
          "data: " +
            JSON.stringify({
              ...base,
              object: "chat.completion.chunk",
              choices,
              ...extra,
            }) +
            "\n\n",
        );
      if (message.tool_calls) message.tool_calls[0].index = 0;
      send([{ index: 0, delta: message, finish_reason: null }]);
      await new Promise((r) => setTimeout(r, 25));
      send([{ index: 0, delta: {}, finish_reason }]);
      send([], { usage });
      res.end("data: [DONE]\n\n");
    } else
      res.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message, finish_reason }],
          usage,
        }),
      );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  Object.assign(process.env, {
    DEMO: "1",
    MOCK_URL: "http://127.0.0.1:" + server.address().port,
    ADMIN_TOKEN: "local-only",
    EVAL_HOOKS: "true",
    HOST: "127.0.0.1",
    DATA_DIR: process.env.DATA_DIR || "data/demo",
  });
  return { server, seen };
}
if (process.argv[1]?.endsWith("demo.js")) {
  await fixture();
  await import("./server.js");
}
