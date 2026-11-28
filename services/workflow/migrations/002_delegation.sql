-- Officer hand-over while on leave: a district officer delegates their queue to a colleague
-- in the same district for a bounded time window. Revocation is recorded, never deleted.
CREATE TABLE delegations (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  from_officer TEXT NOT NULL REFERENCES users(id),
  to_officer   TEXT NOT NULL REFERENCES users(id),
  starts_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  ends_at      TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at   TIMESTAMPTZ,
  CHECK (from_officer <> to_officer),
  CHECK (ends_at > starts_at)
);
CREATE INDEX delegations_from ON delegations (from_officer);
CREATE INDEX delegations_to ON delegations (to_officer);
