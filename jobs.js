import { randomUUID } from "node:crypto";
export const versions = [
  "Classify this refund request as APPROVE or DENY. Reply with the label alone. Request: {{request}}",
  "Approve only delivered orders within 7 days. Otherwise deny. Output exactly APPROVE or DENY. Request: {{request}}",
];
export const dataset = [
  { request: "Delivered 3 days ago", expected: "APPROVE" },
  { request: "Delivered 14 days ago", expected: "DENY" },
  { request: "Order still in transit", expected: "DENY" },
];
export function render(template, vars) {
  return template.replace(/{{(\w+)}}/g, (_, k) => {
    if (!Object.hasOwn(vars, k)) throw Error("missing variable");
    return String(vars[k]);
  });
}
const orders = {
  T101: { delivered: true, days: 3, inr: 499 },
  T102: { delivered: true, days: 14, inr: 299 },
  T103: { delivered: false, inr: 649 },
};
const tools = ["lookup_order", "issue_refund"].map((name) => ({
  type: "function",
  function: {
    name,
    description:
      name === "lookup_order"
        ? "Read order details"
        : "Request an eligible refund",
    parameters: {
      type: "object",
      properties: { order_id: { type: "string" } },
      required: ["order_id"],
      additionalProperties: false,
    },
  },
}));
async function agent(job, chat) {
  const id = job.order;
  const messages = [
    {
      role: "system",
      content:
        "First call lookup_order. Then call issue_refund only for delivered orders within 7 days. Report tool results faithfully.",
    },
    { role: "user", content: "Refund order " + id },
  ];
  const steps = [];
  let read = false,
    receipt;
  for (let i = 0; i < 5; i++) {
    const msg = await chat({ model: "auto", messages, tools, temperature: 0 });
    messages.push(msg);
    if (!msg.tool_calls?.length) {
      if (!read) throw Error();
      return { steps, receipt, reply: msg.content };
    }
    for (const c of msg.tool_calls) {
      const name = c.function.name;
      if (JSON.parse(c.function.arguments).order_id !== id) throw Error();
      const order = orders[id];
      let result;
      if (name === "lookup_order") {
        read = true;
        result = order || { error: "unknown order" };
      } else if (
        name === "issue_refund" &&
        read &&
        order?.delivered &&
        order.days <= 7
      ) {
        receipt = await new Promise((resolve) => {
          const rid = randomUUID();
          const handler = (m) => {
            if (m.rid === rid) {
              process.off("message", handler);
              resolve(m.receipt);
            }
          };
          process.on("message", handler);
          process.send({ rid, id, inr: order.inr });
        });
        result = receipt;
      } else result = { error: "denied" };
      steps.push({ name, result });
      messages.push({
        role: "tool",
        tool_call_id: c.id,
        content: JSON.stringify(result),
      });
    }
  }
  throw Error();
}
async function evaluate(job, chat) {
  const rows = [];
  for (const [i, template] of job.versions.entries())
    for (const model of job.models) {
      const row = {
        version: job.indices[i],
        model,
        correct: 0,
        errors: 0,
        inr: 0,
        ms: 0,
        total: job.dataset.length,
      };
      for (const item of job.dataset) {
        const start = performance.now();
        try {
          const msg = await chat(
            {
              model,
              messages: [{ role: "user", content: render(template, item) }],
              temperature: 0,
            },
            row,
          );
          if (
            msg.content.trim().toUpperCase() ===
            item.expected.trim().toUpperCase()
          )
            row.correct++;
        } catch {
          row.errors++;
        }
        row.ms += performance.now() - start;
      }
      row.accuracy = row.correct / row.total;
      row.ms = Math.round(row.ms / row.total);
      rows.push(row);
    }
  return { rows };
}
if (process.env.JOB_WORKER)
  process.on("message", async (job) => {
    if (!job.kind) return;
    async function chat(body, row) {
      const res = await fetch(job.url + "/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + job.key,
          "content-type": "application/json",
          "x-job": job.id,
          ...(row ? { "x-eval-version": String(row.version) } : {}),
        },
        body: JSON.stringify(body),
      });
      if (row) row.inr += Number(res.headers.get("x-cost-inr") || 0);
      if (!res.ok) throw Error();
      return (await res.json()).choices[0].message;
    }
    try {
      process.send({
        id: job.id,
        result: await (job.kind === "agent" ? agent : evaluate)(job, chat),
      });
    } catch {
      process.send({ id: job.id, error: "Job failed. Check gateway traces." });
    }
  });

if (process.env.JOB_WORKER) process.send({ ready: true });
