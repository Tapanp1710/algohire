-- verification-service owns: the certificate read model (projected from certificate events),
-- partners/API keys and webhook deliveries. It has no runtime dependency on other services.

CREATE TABLE certificate_views (
  certificate_id TEXT PRIMARY KEY,
  candidate_name TEXT,
  enrollment_no  TEXT,
  course_name    TEXT,
  centre_name    TEXT,
  batch_code     TEXT,
  issued_at      TIMESTAMPTZ,
  status         TEXT NOT NULL CHECK (status IN ('valid','revoked','replaced')),
  replaces       TEXT,
  replaced_by    TEXT,
  revoked_reason TEXT,
  revoked_at     TIMESTAMPTZ,
  pdf_sha256     TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE partners (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  api_key_hash          TEXT NOT NULL UNIQUE,
  webhook_url           TEXT,
  webhook_secret        TEXT NOT NULL,
  rate_limit_per_minute INT NOT NULL DEFAULT 60,
  active                BOOLEAN NOT NULL DEFAULT true,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE webhook_deliveries (
  id               BIGSERIAL PRIMARY KEY,
  partner_id       TEXT NOT NULL REFERENCES partners(id),
  event_id         UUID NOT NULL,
  event_type       TEXT NOT NULL,
  payload          JSONB NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
  attempts         INT NOT NULL DEFAULT 0,
  next_run_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_status_code INT,
  last_error       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at     TIMESTAMPTZ,
  UNIQUE (partner_id, event_id)
);
CREATE INDEX webhook_due ON webhook_deliveries (next_run_at) WHERE status = 'pending';

-- Demo receiver standing in for a partner system (Failure Observatory).
CREATE TABLE mock_partner_inbox (
  id              BIGSERIAL PRIMARY KEY,
  delivery_id     TEXT,
  event_type      TEXT,
  signature_valid BOOLEAN NOT NULL,
  body            JSONB,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
