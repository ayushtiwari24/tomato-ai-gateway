# Tomato AI Gateway

A single-host Node.js prototype for routing team traffic through an OpenAI-compatible chat endpoint. The console manages policies, compares prompt versions and shows traces from a refund agent.

## Review the deployment

[Open the playground](https://tomato-ai-gateway-371c.onrender.com/review) · [Gateway base URL](https://tomato-ai-gateway-371c.onrender.com/) · [Provider discovery](https://tomato-ai-gateway-371c.onrender.com/api/eval/providers)

Allow time for a cold start. Use the root URL for automated tests. The private console links to the public playground, which needs no admin credentials.

1. Resolve T101. Check the lookup and receipt alongside the model calls. Disable Groq for a single request and look for a Gemini response and an increment in recovered requests.
2. Compare two refund questions. A hit should cost zero tokens. Try Hindi redaction, then query today's spend via MCP.
3. Compare a shadow response and run an A/B comparison. These experiments use separate teams and consume real provider quota.

The playground also shows a recorded three-case evaluation. Both models improved from 2/3 to 3/3 on these examples. Run the local console below to edit the dataset, compare prompt versions and promote a winner.

## Experiments and spend queries

Set one team option at a time in the console or evaluator team JSON. Both default to zero.

- `"ab_percent":50` assigns half the hash space to the alternate provider. Send an opaque stable `X-Tomato-Subject` and inspect `X-Tomato-Variant`. Two subjects can land in the same arm.
- `"shadow_percent":100` compares eligible replies against the second provider in the background. Each candidate consumes team budget. Call `GET /v1/team/metrics` with a team bearer key for comparisons, errors, latency, spend and recent traces.
- Connect a Streamable HTTP MCP client to `/mcp` with a bearer key. After initialization use `tools/list`, then `tools/call` with `{"name":"team_spend","arguments":{"day":"yesterday"}}`. A team sees only its totals. A trusted admin client sees the top 40 teams by estimated spend. Days use IST. Totals count trace events including shadows, exclude dropped events and may lag during queue drain. File mode uses the latest 5,000 events.

## Run locally

Use Node 20.19 or newer. From a clean checkout run `npm ci` first. Run `npm test`, then `npm run demo`. Open http://127.0.0.1:8080 and sign in with `local-only`. The demo binds to loopback, starts two simulated upstream endpoints, and requires no credentials. Never deploy the demo. Stop with Ctrl+C.

1. Open **Teams & keys**, create a team and copy its key. Edit routing, requests per minute, token cap, INR cap, blocked topics (comma separated), cosine threshold and TTL in seconds. Rotation invalidates the old key.
2. In **Refund agent** request T101 and refresh. Expand traces to see the model call, lookup, refund and final response. Repeat to verify the receipt stays the same. T102 is outside the window and T103 is in transit.
3. In **Prompt lab** compare v1 and v2. Four result rows appear automatically. Expand the traces and select Inspect to see which version ran. The default dataset contains three classification cases. Simulated results are scripted to exercise the UI. Promote v2 and use the prompt extension below.
4. In **Overview** compare provider status, team spend, cache hits and request traces. The latest 100 traces are shown.

## Evaluator contract

PowerShell example with test hooks enabled. In live mode these requests can incur charges.

```powershell
$base = "http://127.0.0.1:8080"
Invoke-RestMethod "$base/api/eval/providers"
$team = Invoke-RestMethod -Method Post "$base/api/eval/team" -ContentType application/json -Body '{"rpm":30,"budget_inr":2,"blocked_topics":["betting"]}'
$headers = @{Authorization="Bearer $($team.api_key)"; "X-Tomato-Chaos"="fail-provider=groq"}
$body = '{"model":"auto","messages":[{"role":"user","content":"How do I get a refund?"}]}'
Invoke-RestMethod -Method Post "$base/v1/chat/completions" -Headers $headers -ContentType application/json -Body $body
```

Use `fail-provider=gemini` in the Gemini configuration or `fail-provider=openai` in the default demo to exercise the other adapter. Remove the chaos header to test caching. With the same team, try “How can I obtain a reimbursement?” and inspect X-Cache. Default temperature is zero. Set `stream:true` for SSE and pass OpenAI function tools in `tools`. Use `{"model":"auto","prompt":"refund","variables":{"request":"Delivered 3 days ago"}}` to invoke the promoted prompt instead of supplying messages.

Supported scope is text chat, one choice, function tools and JSON schema responses. Arbitrary model names use team policy. Exact configured model IDs prefer that model. Errors use an OpenAI-style error object. Invalid keys return 401, blocked topics 403, limits 429, invalid model output 502 and exhausted providers 503. No vision, audio or Responses API.

## Live setup

Copy .env.example to .env and set a random admin token of at least 20 characters, GEMINI_API_KEY and GROQ_API_KEY. Set SECOND_PROVIDER=gemini and DATABASE_URL to the Supabase session pooler URI on port 5432. The alternative is SECOND_PROVIDER=openai with OPENAI_API_KEY. Run `npm run check` to test the model lists and a read-only SELECT 1 without generating tokens. This does not prove generation access. Run `npm run live` to start the server and create the private tomato schema. Never put .env in source control. If DATABASE_URL is absent, storage is local. The demo always uses local storage. Replace the example input and output rates with contract INR per million tokens. Run `node --env-file=.env server.js`. For container use build the Dockerfile, inject variables at runtime, bind HOST to 0.0.0.0 and mount writable persistent storage at /app/data. Use a single replica, TLS, disabled reverse proxy buffering for SSE, process supervision and uptime monitoring. GET /health reports server mode only.

Set EVAL_HOOKS=true for evaluation. This enables unauthenticated key creation and chaos headers. Restrict access to trusted evaluators at the edge and enforce a global spending ceiling with providers. The default maximum is 200 teams including the refund lab. The default lifetime platform ceiling is INR 50 at configured internal rates. These estimates do not enforce provider-side billing limits. Disable hooks outside evaluation. Keep the console token private.

After authorizing provider costs, set ALLOW_LIVE_CALLS=yes and optionally GATEWAY_URL, then run `node smoke.js` against a live instance with hooks enabled. It exercises both failover directions with JSON and SSE. Also run the agent and eval matrix manually and inspect usage. Never commit real secrets or data directories.

## Verification

### Live provider results

On 27 December 2026, the local gateway completed JSON and SSE calls to Groq and Gemini, a mock refund tool loop, and seven trace writes to Supabase. The two Gemini requests succeeded with Groq disabled by the chaos hook. The agent processed mock order T101 without moving real money.

The default refund dataset contains three cases. The following comparison made 12 live calls with caching bypassed. Each row had zero request errors. The INR figures use configured token prices and do not represent an invoice.

| Version | Provider and model | Correct | Mean latency | Estimated total |
| --- | --- | ---: | ---: | ---: |
| v1 | Groq · openai/gpt-oss-20b | 2/3 | 629 ms | ₹0.016625 |
| v1 | Gemini · gemini-3.1-flash-lite | 2/3 | 1,348 ms | ₹0.002508 |
| v2 | Groq · openai/gpt-oss-20b | 3/3 | 487 ms | ₹0.010987 |
| v2 | Gemini · gemini-3.1-flash-lite | 3/3 | 760 ms | ₹0.002706 |

Version 2 made the seven-day rule explicit. It was promoted from the console and persisted across a server restart. These three examples are too few to estimate accuracy on unseen requests.

With the live gateway running, use `npm run verify:policies` in a second terminal. This creates two test teams and disables them after the run. The live run recorded a zero-token, zero-cost paraphrase hit, a miss for a second team, the expected topic rejection, a redaction flag, valid structured output and the expected three limit rejections. The JSON response passed on its first attempt. The forced repair path is covered by offline tests. The cache run used the built-in sparse embeddings. The optional MiniLM container needs separate verification.

### Local load test

Windows, Node 20.19.0, simulated HTTP providers. All 18 local test groups passed with both default and SECOND_PROVIDER=gemini fixtures. Tests use document stubs for UI scenarios and mocks for PostgreSQL and dense embeddings. This load test uses file storage. It excludes Render cold starts and Supabase network latency.

`npm run load` makes one warm-up batch and one measured batch of 50 concurrent SSE requests. All 50 measured streams finished with [DONE].

| Milliseconds | p50 | p95 |
| --- | ---: | ---: |
| Handler duration | 339.00 | 514.00 |
| Upstream interval | 332.16 | 509.22 |
| Per-request difference | 7.04 | 8.55 |

The load client, gateway and mock HTTP server share a Node process. Each fixture waits 25 ms between chunks. The difference excludes the full fetch and stream consumption interval, including overlapping parsing and forwarding. It misses queueing before the handler and understates CPU work during streaming. These figures describe one local run only. See ARCHITECTURE.md for tradeoffs.

## Supabase TLS on Windows

In Database Settings, open SSL Configuration and download the project CA. Save it as prod-ca-2021.crt beside package.json, then run npm run check again. The gateway and trace process add that CA only to PostgreSQL connections. Hostname and certificate checks remain enabled. Compose mounts this file read-only at /app/prod-ca-2021.crt. On managed hosts without file mounts, set SUPABASE_CA_BASE64 to the base64 encoding of the downloaded certificate file. Stop the local live gateway before starting another instance with the same database. The session advisory lock permits one writer.

The default Groq model is openai/gpt-oss-20b. Example Groq rates use a rounded conversion of INR 88 per USD. Use account-specific rates for billing.

## End-to-end verification

Run `npm run verify:offline` for a fixture-only walkthrough. For the Groq and Gemini setup, stop any other gateway connected to this database before using `npm run verify:live`. The latter uses real provider quota and may incur charges on billed accounts. It initializes the tomato schema, creates a verification team, exercises both streaming and non-streaming requests with chaos, checks the T101 mock refund, and verifies persisted trace IDs. The temporary key is revoked at normal exit. The team, job, receipt and traces remain for inspection. The verifier closes the local server. Use `npm run live` to open the console afterwards.

## Console sessions

Signing in creates an eight-hour server-side session. Refresh restores the active tab using a URL fragment and an HttpOnly cookie. Sign-out and gateway restarts invalidate sessions. Promoted versions persist separately. Serve non-loopback deployments over HTTPS for Secure cookies.

## Separate Render deployment

The included render.yaml prepares a single Free Docker web service. Its five secret inputs are supplied in the Render dashboard when creating a Blueprint. Set a fresh ADMIN_TOKEN and enter the two provider keys, Supabase session connection URI and the base64-encoded Supabase CA. On Windows, copy only the public database CA with this PowerShell command from the project directory.

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path .\prod-ca-2021.crt).Path)) | Set-Clipboard
```

Stop the local server before starting this service against the same database. Confirm /health reports demo=false, then repeat the evaluator contract against the public HTTPS origin. This blueprint uses the built-in sparse cache. Free instances can sleep after inactivity, and a restart resets sessions, RPM windows and cached answers. This option does not guarantee continuous availability. The evaluator hooks let anonymous visitors create keys. Use isolated free-tier provider projects, monitor quota and disable hooks after evaluation.
