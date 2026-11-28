# Production deployment & scaling plan (200,000 candidates)

## Load model

- **200,000 candidates per results cycle.** That is roughly 2,000–4,000 batches of 50–100 candidates.
- **Results day:** most approvals land within a few hours, so issuance must sustain about 200k certificates in under 2 hours (~30/s). Verification sees the spike: each candidate, family member and employer checks within hours of the SMS or WhatsApp link.
  - Planning figure: 1,000 verifications/s at peak, with bursts of 3,000/s.
  - Partner bulk calls: up to 1,000 IDs each.
- **Approval traffic is small:** a few hundred officers making thousands of decisions per day.

## Topology

| Component | Production form | Scaling lever |
|---|---|---|
| Gateway | Managed load balancer + CDN (TLS, WAF, IP rate limits) | Static SPA and certificate PDFs cached at the edge |
| workflow-service | 2–3 stateless replicas (HA) | Rarely the bottleneck; PgBouncer in front of its DB |
| issuance-api | 2 replicas (consumers + outbox relay; relays use `SKIP LOCKED`, so they can run concurrently) | — |
| issuance-worker | Autoscaled 2 → 40 replicas on `count(*) WHERE status='pending'` (KEDA / HPA on a custom metric) | PDF rendering is CPU-bound (estimate ~20–50 ms each — measure in staging); 20 workers ≈ 400–1,000/s |
| verification-service | Autoscaled 3 → 30 replicas, multi-AZ | Stateless; Redis cache in front of a read replica |
| PostgreSQL | One managed cluster per service (or separate databases on one cluster initially), Multi-AZ | verification: 1–3 read replicas; issuance: partition `certificates` by year |
| Redis | Managed, replicated (no persistence needed: cache + rate limits only) | Cluster mode if more than ~100k ops/s |
| RabbitMQ | Managed 3-node cluster with quorum queues | Consumers scale horizontally; prefetch tuning |
| Object storage | S3/GCS for PDFs (replace the `bytea` column), served via CDN signed URLs | — |

## Results-day playbook

1. **Pre-warm** (T-1 day): scale verification to 10 replicas and workers to 20. Raise the PgBouncer pool. Run the e2e and chaos scripts against staging.
2. **Stagger approvals:** state officers approve in waves. Each `batch.approved` turns into durable jobs immediately, so the queue absorbs spikes; workers drain at a steady rate and autoscaling follows queue depth.
3. **Verification hot path:** Redis `cert:{id}` with a short TTL (30 s here; 5 min is reasonable in production because invalidation is explicit). The hit ratio should exceed 90% because people re-check the same certificate. A cache miss costs one primary-key read on a replica.
4. **Protect partners and the public:** per-partner Redis rate limits (already implemented) and gateway rate limits per IP. Bulk verify is one `= ANY($1)` index scan, so 1,000 IDs cost about 1 query.
5. **Degradation order:** if the database comes under pressure, keep verification and issuance running and slow notifications first (delivery is a separate retrying loop), then webhooks (retrying outbox).

## Capacity arithmetic

- **Issuance:** 200k jobs × ~40 ms CPU ≈ 8,000 CPU-seconds. With 20 workers that is about 7 minutes of pure rendering; DB writes (~3 rows per certificate) total about 600k inserts, well within a single primary.
- **Verification:** 3,000 req/s × 10% miss rate = 300 PK lookups/s on a replica, which is trivial. Node handles about 2–5k simple req/s per replica, so 3–6 replicas cover the peak with headroom; we autoscale to 30 for safety.
- **Storage:** about 60 KB per PDF × 200k ≈ 12 GB per cycle in object storage.

## Reliability

- **RPO ≈ 0:** every state change is a PostgreSQL commit, and events live in the outboxes until published. Managed PITR backups.
- **RTO:**
  - Verification survives the loss of workflow and issuance (independent read model).
  - It survives Redis loss (falls back to the DB).
  - It survives broker loss (read model is stale only for new issuances, never wrong on revocations that have already been applied).
- **Rebuild:** the verification read model can be rebuilt from the issuance event log (`POST /admin/rebuild`). At scale, export the outbox to a durable log (e.g. S3 or Kafka) and snapshot.
- **Deploys:** rolling updates. Migrations are forward-only and additive, and run under an advisory lock at startup (move them to a pre-deploy job in production).
- **Multi-region (optional):** run verification read-only in a second region, fed by the same certificate events.

## Security

- Replace demo JWT login with an OIDC IdP. Officers need MFA; secrets go in a secret manager (`JWT_SECRET`, DB credentials, webhook secrets).
- Disable or protect `/dev/*` endpoints with a network policy or admin role. They exist for the Failure Observatory and must not be public.
- Partner keys are already stored only as SHA-256 hashes. Webhooks are HMAC-SHA256 signed with a timestamp to prevent replay.
- PII minimisation:
  - Public verification returns name, course, centre and status only.
  - Phone numbers never leave issuance and workflow (they are stripped from webhook payloads).
  - Audit logs are retained per policy.

## Observability

- Ship pino JSON logs to a central store and index them by `correlationId`.
- Metrics to export: outbox pending count and age, queue depth per RabbitMQ queue, job attempts and `crashed`/`failed` rates, dedupe counters, webhook pending count, cache hit ratio, p95 verify latency.
- **Alerts:**
  - outbox oldest unpublished > 60 s
  - pending jobs not decreasing for 5 min
  - any candidate with more than one valid certificate (should be impossible)
  - DLQ non-empty
