// Stateless Streamable HTTP. No transport sessions or model-generated SQL.
const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
export function dayRange(day, now = Date.now()) {
  const offset = 19800000;
  const start =
    Math.floor((now + offset) / 86400000) * 86400000 -
    offset -
    (day === "yesterday" ? 86400000 : 0);
  return [start, start + 86400000];
}

export async function rpc(message, spend, isAdmin) {
  const { id, method, params } = message;
  const error = (code, text) => ({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message: text },
  });
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  if (message.jsonrpc !== "2.0" || typeof method !== "string")
    return error(-32600, "Invalid request");
  if (id === undefined) return null;
  if (method === "ping") return ok({});
  if (method === "initialize")
    return ok({
      protocolVersion: versions.includes(params?.protocolVersion)
        ? params.protocolVersion
        : versions[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "tomato-spend", version: "1.0.0" },
    });
  if (method === "tools/list")
    return ok({
      tools: [
        {
          name: "team_spend",
          description: isAdmin
            ? "Rank teams by estimated INR spend for a day in India. Highest first."
            : "Show this team's estimated INR spend for a day in India.",
          inputSchema: {
            type: "object",
            properties: {
              day: {
                type: "string",
                enum: ["today", "yesterday"],
                default: "yesterday",
              },
            },
            additionalProperties: false,
          },
          annotations: { readOnlyHint: true },
        },
      ],
    });
  if (method !== "tools/call") return error(-32601, "Unknown method");
  const args = params?.arguments ?? {};
  const day = args.day ?? "yesterday";
  if (
    params?.name !== "team_spend" ||
    !["today", "yesterday"].includes(day) ||
    Object.keys(args).some((k) => k !== "day")
  )
    return error(-32602, "Invalid parameters");
  const data = {
    day,
    timezone: "Asia/Kolkata",
    teams: await spend(dayRange(day)),
  };
  return ok({
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  });
}
