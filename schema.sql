BEGIN;
CREATE SCHEMA IF NOT EXISTS tomato;
REVOKE ALL ON SCHEMA tomato FROM PUBLIC;
CREATE TABLE IF NOT EXISTS tomato.gateway_state (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 snapshot jsonb NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tomato.trace_events (
 request_id uuid PRIMARY KEY,
 received_at timestamptz NOT NULL DEFAULT now(),
 event jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS trace_events_received_at ON tomato.trace_events(received_at DESC);
CREATE INDEX IF NOT EXISTS trace_events_day ON tomato.trace_events (((event->>'at')::bigint));
REVOKE ALL ON ALL TABLES IN SCHEMA tomato FROM PUBLIC;
COMMIT;
