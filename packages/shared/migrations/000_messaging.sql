-- Messaging infrastructure shared by every service (each service has its own copy in its own database).
CREATE TABLE IF NOT EXISTS outbox (
  id             BIGSERIAL PRIMARY KEY,
  event_id       UUID NOT NULL UNIQUE,
  type           TEXT NOT NULL,
  aggregate_id   TEXT NOT NULL,
  payload        JSONB NOT NULL,
  correlation_id TEXT,
  source         TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at   TIMESTAMPTZ,
  attempts       INT NOT NULL DEFAULT 0,
  last_error     TEXT
);
CREATE INDEX IF NOT EXISTS outbox_unpublished ON outbox (id) WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS processed_events (
  consumer     TEXT NOT NULL,
  event_id     UUID NOT NULL,
  event_type   TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

CREATE TABLE IF NOT EXISTS consumer_failures (
  id          BIGSERIAL PRIMARY KEY,
  consumer    TEXT NOT NULL,
  event_id    UUID NOT NULL,
  event_type  TEXT NOT NULL,
  error       TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Fault-injection flags (Failure Observatory), shared by all processes of a service.
CREATE TABLE IF NOT EXISTS fault_flags (
  name      TEXT PRIMARY KEY,
  remaining INT,
  until     TIMESTAMPTZ,
  armed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Records every time a duplicate was detected and suppressed (observability for idempotency).
CREATE TABLE IF NOT EXISTS dedupe_log (
  id          BIGSERIAL PRIMARY KEY,
  kind        TEXT NOT NULL,
  key         TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
