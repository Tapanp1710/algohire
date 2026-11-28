-- workflow-service owns: users, centres, courses, versioned rules, batches, candidates,
-- eligibility decisions, approvals, corrections and the audit log.

CREATE TABLE centres (
  id       TEXT PRIMARY KEY,
  name     TEXT NOT NULL,
  district TEXT NOT NULL
);

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('centre','district_officer','state_officer','admin')),
  centre_id     TEXT REFERENCES centres(id),
  district      TEXT
);

CREATE TABLE courses (
  id   TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
);

-- Rules are data, not code. Each publish creates an immutable new version.
CREATE TABLE rule_versions (
  id           BIGSERIAL PRIMARY KEY,
  course_id    TEXT NOT NULL REFERENCES courses(id),
  version      INT NOT NULL,
  criteria     JSONB NOT NULL,
  notes        TEXT,
  created_by   TEXT,
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (course_id, version)
);

CREATE TABLE batches (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code              TEXT NOT NULL UNIQUE,
  centre_id         TEXT NOT NULL REFERENCES centres(id),
  course_id         TEXT NOT NULL REFERENCES courses(id),
  status            TEXT NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft','pending_district','pending_state','approved','rejected','returned')),
  round             INT NOT NULL DEFAULT 1,
  rule_version_id   BIGINT REFERENCES rule_versions(id),
  assigned_officers TEXT[] NOT NULL DEFAULT '{}',
  created_by        TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_at      TIMESTAMPTZ,
  approved_at       TIMESTAMPTZ
);

CREATE TABLE candidates (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id      UUID NOT NULL REFERENCES batches(id),
  enrollment_no TEXT NOT NULL,
  name          TEXT NOT NULL,
  phone         TEXT NOT NULL,
  email         TEXT,
  attendance    NUMERIC(5,2) NOT NULL,
  marks         NUMERIC(5,2) NOT NULL,
  practical     NUMERIC(5,2),
  active        BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX candidates_active_enrollment ON candidates (batch_id, enrollment_no) WHERE active;

-- Every decision is linked to the exact rule version used. Decisions are never updated,
-- only superseded (override / re-upload), so history is preserved.
CREATE TABLE eligibility_decisions (
  id              BIGSERIAL PRIMARY KEY,
  candidate_id    UUID NOT NULL REFERENCES candidates(id),
  rule_version_id BIGINT NOT NULL REFERENCES rule_versions(id),
  eligible        BOOLEAN NOT NULL,
  reasons         JSONB NOT NULL,
  is_override     BOOLEAN NOT NULL DEFAULT false,
  override_reason TEXT,
  decided_by      TEXT NOT NULL,
  decided_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  superseded_at   TIMESTAMPTZ
);
CREATE UNIQUE INDEX decisions_current ON eligibility_decisions (candidate_id) WHERE superseded_at IS NULL;
CREATE INDEX decisions_rule ON eligibility_decisions (rule_version_id);

-- One vote per officer per stage per review round: the DB rejects duplicate approvals.
CREATE TABLE approvals (
  id         BIGSERIAL PRIMARY KEY,
  batch_id   UUID NOT NULL REFERENCES batches(id),
  stage      TEXT NOT NULL CHECK (stage IN ('district','state')),
  round      INT NOT NULL,
  officer_id TEXT NOT NULL REFERENCES users(id),
  decision   TEXT NOT NULL CHECK (decision IN ('approve','reject','return')),
  comment    TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (batch_id, stage, round, officer_id)
);

CREATE TABLE audit_log (
  id             BIGSERIAL PRIMARY KEY,
  entity_type    TEXT NOT NULL,
  entity_id      TEXT NOT NULL,
  action         TEXT NOT NULL,
  actor          TEXT,
  from_status    TEXT,
  to_status      TEXT,
  details        JSONB,
  correlation_id TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_entity ON audit_log (entity_type, entity_id);

-- Projection of certificate events (owned by issuance-service) used for corrections.
CREATE TABLE candidate_certificates (
  certificate_id TEXT PRIMARY KEY,
  candidate_id   UUID NOT NULL,
  batch_id       UUID NOT NULL,
  candidate_name TEXT NOT NULL,
  phone          TEXT,
  status         TEXT NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE corrections (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  certificate_id TEXT NOT NULL,
  candidate_id   UUID,
  changes        JSONB NOT NULL,
  reason         TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  requested_by   TEXT,
  reviewed_by    TEXT,
  review_comment TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at    TIMESTAMPTZ
);
CREATE UNIQUE INDEX corrections_one_pending ON corrections (certificate_id) WHERE status = 'pending';
