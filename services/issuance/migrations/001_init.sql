-- issuance-service owns: issuance jobs (durable work queue), certificates (+ PDFs), deliveries.

-- One job per (batch, candidate) or per approved correction. The idempotency key makes
-- duplicate batch.approved deliveries harmless.
CREATE TABLE issuance_jobs (
  id              BIGSERIAL PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  kind            TEXT NOT NULL CHECK (kind IN ('issue','reissue')),
  batch_id        UUID,
  candidate_id    UUID NOT NULL,
  payload         JSONB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','done','failed')),
  attempts        INT NOT NULL DEFAULT 0,
  max_attempts    INT NOT NULL DEFAULT 6,
  locked_by       TEXT,
  locked_until    TIMESTAMPTZ,
  next_run_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT,
  certificate_id  TEXT,
  correlation_id  TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ
);
CREATE INDEX jobs_runnable ON issuance_jobs (next_run_at) WHERE status IN ('pending','processing');

CREATE TABLE job_attempts (
  id         BIGSERIAL PRIMARY KEY,
  job_id     BIGINT NOT NULL REFERENCES issuance_jobs(id),
  attempt    INT NOT NULL,
  worker     TEXT NOT NULL,
  outcome    TEXT NOT NULL,
  error      TEXT,
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE certificates (
  id             TEXT PRIMARY KEY,
  job_id         BIGINT NOT NULL UNIQUE REFERENCES issuance_jobs(id),
  candidate_id   UUID NOT NULL,
  batch_id       UUID,
  batch_code     TEXT,
  enrollment_no  TEXT NOT NULL,
  candidate_name TEXT NOT NULL,
  phone          TEXT,
  email          TEXT,
  course_id      TEXT NOT NULL,
  course_name    TEXT NOT NULL,
  centre_name    TEXT NOT NULL,
  marks          NUMERIC(5,2),
  attendance     NUMERIC(5,2),
  status         TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid','revoked','replaced')),
  replaces       TEXT REFERENCES certificates(id),
  replaced_by    TEXT,
  revoked_reason TEXT,
  revoked_at     TIMESTAMPTZ,
  issued_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  pdf            BYTEA NOT NULL,
  pdf_sha256     TEXT NOT NULL
);
-- Hard guarantee: a candidate can never hold two valid certificates.
CREATE UNIQUE INDEX one_valid_certificate_per_candidate ON certificates (candidate_id) WHERE status = 'valid';

CREATE TABLE deliveries (
  certificate_id TEXT PRIMARY KEY REFERENCES certificates(id),
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
  channel        TEXT,
  attempts       INT NOT NULL DEFAULT 0,
  next_run_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error     TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE notification_attempts (
  id             BIGSERIAL PRIMARY KEY,
  certificate_id TEXT NOT NULL,
  channel        TEXT NOT NULL CHECK (channel IN ('whatsapp','sms')),
  success        BOOLEAN NOT NULL,
  error          TEXT,
  at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
