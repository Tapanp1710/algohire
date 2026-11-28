-- Which partner has checked which certificate, so revocation/replacement notices
-- go only to the portals that actually relied on that certificate.
CREATE TABLE partner_checks (
  partner_id       TEXT NOT NULL REFERENCES partners(id),
  certificate_id   TEXT NOT NULL,
  first_checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_checked_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (partner_id, certificate_id)
);
CREATE INDEX partner_checks_by_certificate ON partner_checks (certificate_id);
