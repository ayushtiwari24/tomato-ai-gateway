# Tomato AI Gateway

[Playground](https://tomato-ai-gateway-371c.onrender.com/review) | [API root](https://tomato-ai-gateway-371c.onrender.com/) | [Worker readiness](https://tomato-ai-gateway-371c.onrender.com/ready) | [Architecture](ARCHITECTURE.md)

Tomato puts one chat endpoint in front of Groq and Gemini. Teams set their own routing policy, spending limits and blocked topics. A refund service uses the same endpoint for every model call, including tool selection.

## Test logins

| Interface | Access |
| --- | --- |
| Hosted playground | No login. Running a test creates a team key automatically. |
| Hosted API | Send `POST /api/eval/team` with `{}` to get a bearer key. |
| Local console after `npm run demo` | Enter `local-only` in the token field. No username is required. |
| Hosted admin console | Private. Use the local demo to review admin features. |

## Try the deployed service

Open the playground and select **Resolve refund**. Order T101 was delivered three days ago. The agent must read the order before it can issue the mock refund. Repeat the request and compare the receipt IDs. A second request should return the existing receipt.

Choose **Check JSON and streaming** to send four requests. Each provider takes a turn as the unavailable upstream. The page checks the visible answer, provider, reported token count, trace and final SSE marker.

No sign-in is required. The playground creates its own one-hour team key. **Copy a team API key** puts that key on the clipboard. The login on the home page is for administrators. Team keys cannot open the admin console.

Render Free can take about a minute to wake up. If the first request times out, wait for [/ready](https://tomato-ai-gateway-371c.onrender.com/ready) to return HTTP 200. The public service uses free provider quotas. Use synthetic data.

## Call the API directly

The evaluator can create a team without an existing token. An empty POST also works. The response contains one field, `api_key`. Use its value as the bearer token for chat and team metrics. Keys issued this way last seven days by default.

```powershell
$base = "https://tomato-ai-gateway-371c.onrender.com"
Invoke-RestMethod "$base/api/eval/providers"
$team = Invoke-RestMethod -Method Post "$base/api/eval/team" -ContentType application/json -Body '{"rpm":30,"budget_inr":2,"blocked_topics":["betting"]}'
$headers = @{Authorization="Bearer $($team.api_key)"}
$headers["X-Tomato-Chaos"] = "fail-provider=groq"
$body = '{"model":"auto","messages":[{"role":"user","content":"How do I get a refund?"}]}'
Invoke-RestMethod -Method Post "$base/v1/chat/completions" -Headers $headers -ContentType application/json -Body $body
Invoke-RestMethod "$base/v1/team/metrics" -Headers $headers
```

Remove the chaos header for regular calls. Unknown model IDs follow the team policy. A configured model ID takes priority. The endpoint supports text messages, one choice, function tools, SSE and a subset of JSON Schema. Schema responses are validated before streaming. The gateway allows one repair request and bills both attempts.

Invalid keys return 401, blocked topics 403 and exhausted budgets or RPM 429. If no output limit was supplied, a small INR balance can reduce the 512-token default. The response then includes `X-Tomato-Max-Tokens`. Explicit limits are honored or rejected before inference.

## Run the full console locally

Use Node.js 20.19 or newer.

```sh
npm ci
npm test
npm run demo
```

Open http://127.0.0.1:8080 with the local demo password `local-only`. This loopback server uses simulated providers and local files. Do not expose it publicly.

- **Teams & keys** controls key rotation, routing, INR and token limits, RPM, topics, cache threshold and TTL.
- **Prompt lab** compares two prompt versions on both models. Edit the dataset, run a comparison, then promote a version. Send `{"model":"auto","prompt":"refund","variables":{"request":"Delivered 3 days ago"}}` to use the current version.
- **Refund agent** also accepts T102 (outside the seven-day window) and T103 (in transit).
- **Overview** lists spend, latency, errors, cache hits and the latest 100 traces. Metrics use a rolling window of 5,000 events.

## Feature status

| Area | Implementation | Evidence and limits |
| --- | --- | --- |
| Chat and routing | JSON, SSE, function tools, cheapest, fastest and quality policies | Both live providers passed JSON and streaming failover. Local tests simulate throttling, timeouts and breaker recovery. |
| Limits | Per-key RPM and per-team token and INR budgets | Local tests cover concurrent reservations and low balances. RPM windows reset on restart. |
| Semantic cache | Team-scoped vectors, threshold, TTL and hit rate | Live refund paraphrases hit the sparse cache. MiniLM is optional and unverified on Render. |
| Guardrails | Contact and ID redaction, Hindi digit words, blocked topics and JSON Schema validation | Pattern-based detection. A fixture forces an invalid first answer to test repair. |
| Prompts and evals | Variable substitution, promotion, editable dataset and two-model comparison | Recorded run below. Use Prompt lab to rerun the comparison. |
| Tracing and admin | Worker queue, traces, latency percentiles, errors, spend, keys and policies | Worker recovery tested locally. A crash can lose queued events. |
| Refund agent | `lookup_order` and `issue_refund` take `order_id` | Live T101 tool loop against mock orders. No payment processor is connected. |
| Experiments and MCP | Shadow comparison, A/B metrics and `team_spend` | Tested through the hosted playground with team-scoped access. |

## Experiments

Set one option at a time in the team creation body or the console.

| Setting | Behavior |
| --- | --- |
| `"ab_percent":50` | Hash the team and opaque `X-Tomato-Subject` into A or B. Read `X-Tomato-Variant` and compare arm metrics. Two subjects can land in the same arm. |
| `"shadow_percent":100` | Send eligible requests to a second model after returning the primary response. The report compares cost, latency and trimmed text equality. Both calls consume budget. |

The read-only MCP endpoint is `POST /mcp` over Streamable HTTP. After initialization, use `tools/list` and then `tools/call` with `{"name":"team_spend","arguments":{"day":"yesterday"}}`. A team key sees its own usage. An admin key ranks up to 40 teams. The query uses IST calendar days and counts recorded events including shadow calls. Dropped traces are absent. Local file mode uses only the recent window.

## Measurements

The live refund classifier run on 27 December 2026 used three examples per combination, twelve requests in total. All returned successfully. The prices below are estimates from the configured token rates.

| Prompt | Model | Correct | Mean latency | Total INR |
| --- | --- | ---: | ---: | ---: |
| v1 | Groq openai/gpt-oss-20b | 2/3 | 629 ms | 0.016625 |
| v1 | Gemini gemini-3.1-flash-lite | 2/3 | 1,348 ms | 0.002508 |
| v2 | Groq openai/gpt-oss-20b | 3/3 | 487 ms | 0.010987 |
| v2 | Gemini gemini-3.1-flash-lite | 3/3 | 760 ms | 0.002706 |

Version 2 specifies the seven-day cutoff. It was promoted from the console. Three examples cannot establish accuracy on unseen orders.

### Streaming overhead

`npm run load` warms up with 50 streams, then starts another 50 concurrently. All measured streams finished with `[DONE]`. The run used Windows, Node 20.19, local files and simulated HTTP providers. Each provider waited 25 ms between chunks.

| Milliseconds | p50 | p95 |
| --- | ---: | ---: |
| Handler | 163.00 | 239.00 |
| Upstream interval | 159.51 | 235.85 |
| Per-request difference | 3.38 | 4.26 |

The difference is calculated per request before taking percentiles. It excludes the whole upstream interval, including overlapping parsing and forwarding. The client, gateway and mocks share a process. This omits queueing before the handler, Supabase round trips and Render cold starts.

## Deployment and tests

The [environment template](.env.example) lists the settings for live mode. The local demo needs no secrets.

Copy `.env.example` to `.env`. Set a random `ADMIN_TOKEN` of at least 20 characters, `SECOND_PROVIDER=gemini`, `GROQ_API_KEY` and `GEMINI_API_KEY`. Adjust prices to match the provider contracts in INR per million tokens. An OpenAI adapter is also available with `SECOND_PROVIDER=openai` and `OPENAI_API_KEY`.

For PostgreSQL use the Supabase session pooler URI on port 5432 as `DATABASE_URL`. Save the project CA as `prod-ca-2021.crt` beside package.json or set `SUPABASE_CA_BASE64` to the base64 encoding of the certificate. TLS verification stays enabled. Without a database URL the gateway uses local storage.

The Docker image runs a single gateway and three worker processes. The Render blueprint expects the five secrets above and uses the built-in sparse FAQ vectors. Compose can run the optional MiniLM service. The live deployment does not use MiniLM. PostgreSQL permits one writer. Stop an existing live instance before starting another against the same database.

| Command | Scope |
| --- | --- |
| `npm test` | Local fixtures including worker recovery, 40 teams and 50 concurrent streams |
| `npm run verify:offline` and `node policies-check.js` | Local walkthrough, limits, privacy, cache and forced schema repair |
| `npm run check` | Provider model lists and a read-only database query |
| `npm run live` | Start with .env and initialize storage |
| `npm run verify:live` | Standalone live run with exclusive database access |
| `npm run verify:policies` | Live checks against a locally running gateway |
| `node smoke.js` | Remote JSON and streaming checks with `GATEWAY_URL` and `ALLOW_LIVE_CALLS=yes` |

Live calls consume provider quota. Enable `EVAL_HOOKS=true` only during evaluation. This allows anonymous team creation and request-scoped chaos. The deployment caps active teams at 200 including the refund lab, and cumulative estimated spend at INR 50. The ledger retains expired team charges. These application limits cannot enforce provider-side billing limits.

## AI usage log

Development on 27 December 2026 used OpenAI Codex for substantial implementation and testing. Groq and Gemini served as runtime providers for the live checks.

| Stage | AI assistance | Checks and decisions |
| --- | --- | --- |
| Implementation | Codex wrote gateway, control plane, worker, console and refund-agent code, test fixtures and deployment configuration. | The project owner chose the hosting constraints, configured provider and database credentials and ran live checks. |
| Review | Codex tested cache isolation, small budgets, concurrent streams and worker failure, then implemented fixes and regression tests. | The suite covers metadata bypass, budget caps, worker recovery and a 40-team simulation. |
| Release | Codex revised documentation, published the code and deployed the approved release on Render. | Browser checks exercised the public playground, including failover, refund tools, cache hits and spend reporting. |
