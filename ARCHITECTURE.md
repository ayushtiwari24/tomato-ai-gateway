# Architecture and walkthrough

## Process boundaries

One Node HTTP server owns the gateway and control plane modules. They share a single writer for team balances and settings. Three separate child processes run the trace consumer, evaluation runner and refund agent. The workers receive no provider credentials. Each job uses a scoped team key to call the same HTTP chat endpoint as external clients. Control messages and trace events travel over Node IPC.

## Request and worker diagram

```mermaid
flowchart TD
    Caller[API client or playground] --> Gateway
    Console[Admin console] --> Control
    subgraph Node[Node HTTP process]
        Control[Control plane] --> State[Team policies and accounting]
        Gateway[Chat gateway] <--> State
        Gateway <--> Cache[In-memory FAQ cache]
    end
    Control -->|IPC job| Eval[Eval worker]
    Control -->|IPC job| Agent[Refund worker]
    Agent -->|HTTP chat| Gateway
    Eval -->|HTTP chat| Gateway
    Gateway -->|Redacted request| Providers[Groq or Gemini]
    Gateway -->|Metadata only| Queue[Bounded IPC queue]
    Queue --> Trace[Trace worker]
    Trace --> Events[(tomato.trace_events)]
    State --> Snapshot[(tomato.gateway_state)]
```

## Data model

[`schema.sql`](schema.sql) creates two tables. The control plane loads the singleton snapshot into memory at startup. The application enforces relationships between the JSON collections.

| Storage | Key and contents | Relationship |
| --- | --- | --- |
| `tomato.gateway_state` | `singleton=true`, JSONB `snapshot`, `updated_at` | One cumulative snapshot. A session advisory lock allows one writer. |
| `snapshot.teams` and `snapshot.keys` | Team UUID, name, policy, usage in tokens and micro-rupees, optional expiry. Key digests map to team IDs. | Rotation removes the old digest. Cleanup moves expired team spend to `retiredMicro`. |
| `snapshot.versions`, `live`, `dataset` | Templates numbered from one, promoted version number and request/expected-label pairs | Promotion moves the pointer. An evaluation receives a copy of both templates and the cases. |
| `snapshot.jobs` and `snapshot.refunds` | Recent jobs identified by UUID, receipts indexed by mock order ID | A job groups model calls. Repeated eligible requests for one order reuse the receipt. |
| `tomato.trace_events` | `request_id` UUID primary key, `received_at`, JSONB `event` | Each event records timing, attempts, usage, cost and outcome. Team, job and shadow parent IDs link related calls when available. |

The mock orders are fixtures in `jobs.js`. RPM windows, reservations, circuit state, cache entries and console sessions live in memory. File mode uses `state.json` and `traces.ndjson`.

## Trade-offs

| Choice | Benefit | Cost |
| --- | --- | --- |
| Single writer and full snapshots | Simple ordering for policy changes and concurrent spending | Writes grow with team count. Overlapping writers cannot start. |
| Bounded IPC for traces | Inference does not wait for trace inserts | Worker failure can lose events. Trace-based spend can lag the ledger. |
| Narrow FAQ grammar | Reduces answer reuse across unrelated questions | Valid paraphrases outside the grammar can miss. |
| Buffer schema responses | Invalid output can be repaired before the client sees it | Structured streams have a longer time to first content. |

## Where does the hot path end?

1. server.js authenticates the hashed bearer key, checks a rolling 60-second window, expands any promoted prompt, enforces literal blocked topics, and redacts values before outbound requests. Patterns include phones with Devanagari digits, PAN, Aadhaar and email. These are heuristics. Do not put personal data in field names. Traces omit prompts, tool arguments, credentials, upstream error bodies and completions.
2. policy.js checks the team cache. On a miss, the handler reserves estimated bytes plus framing and maximum generated tokens at the highest candidate cost. An omitted output limit can shrink to fit the remaining INR budget. Explicit limits remain unchanged. Requests that cannot fit fail before inference. The second schema attempt has its own allowance. Reservations happen synchronously before awaiting network I/O. A successful response settles actual reported token counts and configured rates in micro-rupees. Limits are cumulative. Separate repair calls are billed. No billing inference is possible when a disconnected provider omits usage.
3. providers.js sends the request. Streaming deltas pass through immediately. Schema requests use JSON mode and Ajv validation before emitting any content. One retry includes a redacted invalid output excerpt. Schema size and regex/reference features are restricted.
4. The handler awaits a durable state snapshot, ends the response and offers a metadata event to IPC without awaiting the trace store. traces.js inserts metadata into PostgreSQL or appends local NDJSON and computes recent metrics on demand. The sender drops events if disconnected or at 2,000 outstanding sends. The queue is volatile. Worker disk buffering, file rotation and recovery need additional controls for sustained traffic.

## Supabase and local persistence

With DATABASE_URL set, the live server acquires a single-writer session advisory lock over TLS and initializes schema.sql. One JSONB row stores control state, usage and receipts. One writer coalesces pending saves into the latest cumulative snapshot. Callers await a write containing their changes. A lost connection or failed save stops the gateway to avoid acknowledging further writes. The trace worker gets a separate database connection and restores the latest 5,000 events. The standalone demo writes local files. The system still has a crash window between upstream billing and local settlement.

## Routing and recovery

Cheapest ranks equal input and output weights at configured prices. Fastest uses an exponentially weighted duration with 20% weight on each success. Quality prefers the configured second provider (Gemini in the live test). A known model takes priority. Evaluation pins one provider per cell and records failures so fallback cannot falsely improve a competing model's score.

A 429, 408, 5xx or network failure gets at most one same-provider retry with 50–110 ms jitter before fallback. Three failed attempts open that provider for 15 seconds. Only one half-open request probes recovery. Success resets the breaker and a failed probe reopens it. Chaos skips the specified provider for one request without poisoning shared health. After the first SSE chunk, a failure emits a terminal error instead of replaying a partially delivered answer.

## How can a bad cache hit be prevented?

With EMBEDDING_URL configured, the gateway asks an internal CPU service for a normalized 384-dimensional MiniLM vector. Docker Compose defines both services. Only identical text or pairs within a narrowly matched FAQ intent can reuse a dense result. The service needs its model during image build. Without this service or on timeout, the fallback embedding uses a sparse, hand-built refund vocabulary. Recognized FAQ variants share an intent axis of weight 3. Individual surface words carry weight 0.12. Messages with names or other metadata bypass caching. Outside the FAQ grammar only literal matches qualify. Lookup requires both cosine similarity and the same ordered sequence of normalized concepts. This preserves negation and order. Threshold 1 is stricter than 0.96. It cannot reliably distinguish every paraphrase. Use TTL 0 for sensitive workloads.

The cache holds up to 500 entries scoped by team, policy, preferred model and generation settings. Only deterministic, single-user text requests qualify. Requests involving tools, streams, schema, detected PII, numbers, common freshness terms, evals or chaos bypass it. Fallback responses are never stored. Hits consume RPM and record zero provider usage. A production rollout needs per-route allowlists, adversarial evaluation and better domain embeddings.

## Prompts and agent

The registry is global and append-only. Promotion changes the live version pointer. Eval workers snapshot two versions and the dataset, then compare exact case-insensitive labels across two model IDs. Accuracy counts errors as incorrect. Latency is mean wall time per example and spend sums gateway cost headers. The dataset is deliberately small.

The agent accepts a fixed order ID. Only a matching lookup followed by an eligible delivered order within seven days can produce a mock receipt. The parent persists one receipt per order. Tool results are authoritative if generated prose disagrees. Five model rounds cap each job.

## What breaks first at 10× traffic?

Serialized full snapshot writes grow with team count and serialize requests. Provider quotas and slow streams can exhaust capacity before CPU saturates. The process-local ledger, cache and RPM state prevent safe horizontal scaling. A restart clears transient reservations and interrupts jobs. The database advisory lock prevents overlapping writers, including during deployments.

First measure event-loop delay, active streams, upstream throttles and trace drops. Normalize the JSONB snapshot into transactional PostgreSQL accounting and registry tables, leases and RPM to Redis, traces to a durable bounded queue, and administration to an independently deployed service. Add stream backpressure, aggregate quotas, schema compilation isolation, audit history, retention policies and reconciliation of uncertain charges before serving untrusted traffic.

## Experiments and isolation

Reviewer jobs use the caller's team key. The public refund endpoint starts a mock order job or retrieves that team's latest job. Playground keys expire after one hour. Other new evaluator teams expire after seven days. New team creation reclaims expired slots after five minutes of grace, skipping active reservations and pending jobs. Retired balances still count toward the platform ceiling. Existing unmarked teams and admin-created teams keep their original lifetime. Mock orders and idempotent receipts are shared synthetic fixtures.

Auto-routed single user messages without tools, schema validation, chaos or jobs can enter an experiment. A/B hashes team and subject, defaulting to a request ID. Each arm picks the first or second ranked provider. Dynamic ranking can change the actual provider. Metrics group by assigned provider and count fallback separately. Subjects stay out of traces.

Shadow mode reserves budget after sending the primary response. It skips streams, detected PII, unsafe cache candidates and fallback results. Up to three candidates run concurrently. Each is pinned to one provider. A linked trace records trimmed text equality, latency and charge. Primary latency excludes shadow traces. Agreement alone cannot establish correctness.

MCP exposes a fixed read-only query. PostgreSQL aggregates trace events between IST midnights. Authentication determines the team filter. Hindi redaction recognizes long sequences of spoken digit words and Devanagari numerals. It cannot detect every natural-language description of a number.

## Failure detection

Each child signals readiness after initialization. GET /ready and GET /health return 503 while a child is missing. A closed worker restarts with a delay of 250 ms, doubling up to 10 seconds on repeated short-lived failures. An interrupted job is marked failed instead of replaying a possible tool side effect. Inference can continue during a trace outage. The IPC queue is volatile, so events can be lost during a crash. Readiness does not call the LLM providers or test their remaining quotas.
