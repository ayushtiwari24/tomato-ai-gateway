import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { fixture } from "./demo.js";
export async function start() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-"));
  Object.assign(process.env, { PORT: "0", DATA_DIR: dir, TIMEOUT_MS: "900" });
  const mock = await fixture();
  const { server } = await import("./server.js");
  if (!server.listening) await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const call = (route, body, token = "local-only", headers = {}) =>
    fetch(base + route, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + token,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const json = async (...args) => (await call(...args)).json();
  const team = async (b = {}) => (await json("/api/eval/team", b)).api_key;
  const chat = (key, q, b = {}, h) =>
    call(
      "/v1/chat/completions",
      { model: "auto", messages: [{ role: "user", content: q }], ...b },
      key,
      h,
    );
  const stats = () => json("/admin/stats", {});
  async function close() {
    server.close();
    mock.server.close();
    await once(server, "close");
    await new Promise((r) => setTimeout(r, 150));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
  return { base, call, json, chat, team, stats, close, seen: mock.seen, dir };
}
