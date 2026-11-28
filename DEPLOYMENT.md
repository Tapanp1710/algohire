# Production deployment & scaling plan

## Load model

| Dimension | Figure | Derived rate |
|---|---|---|
| Registered users | 200,000 | — |
| Daily active users | ~20,000 | Approval and centre traffic is small: a few hundred officers, thousands of decisions/day |
| Results-day peak | ~800 batches approved in 1 hour → ~60,000 PDFs + ~60,000 messages | 60,000 / 3,600 s ≈ **17 certificates/s** and **17 messages/s** sustained, arriving in bursts |
| Partner API | ~50 portals, up to 2,000,000 lookups/day | 2M / 86,400 ≈ 23 lookups/s average; planned bursts of **~1,000 lookups/s** |
| Public verification (QR) | candidates, family and employers after the message arrives | planned at 300 req/s peak, bursts of 1,000 req/s |

## Architecture

```
                    Internet
                       │
             CDN + WAF + load balancer (TLS, per-IP limits, static SPA)
          ┌────────────┼─────────────────────────┬──────────────────────┐
          ▼            ▼                         ▼                      ▼
   workflow-service  issuance-api          verification-service     (SPA from CDN)
   2–3 replicas      2 replicas            3 → 20 replicas
          │  outbox      │ outbox / consumers      │ consumers + webhook sender
          └──────► RabbitMQ (3-node, quorum queues, topic exchange, DLQs) ◄──┘
          │              │                         │
     Postgres (workflow) Postgres (issuance)   Postgres (verification) + read replica
                         ▲ jobs (SKIP LOCKED)      Redis (cache + rate limits)
                  issuance-worker 2 → 30 replicas ──► WhatsApp provider ─(fallback)─► SMS provider
                         │                         webhook sender ──► partner portals
                  Object storage (PDFs), served via short-lived signed URLs
```

## Where each component is hosted and why

| Component | Hosting | Why |
|---|---|---|
| SPA | Object storage + CDN | Static; cheapest and fastest at the edge |
| workflow, issuance-api, verification | Managed container platform (e.g. ECS Fargate / Cloud Run / Render), multi-AZ | Stateless HTTP services; rolling deploys and autoscaling without running Kubernetes |
| issuance-worker | Same platform, autoscaled on pending job count | CPU-bound PDF rendering; scales independently of the APIs |
| PostgreSQL | Managed (RDS / Cloud SQL), Multi-AZ, PITR backups. Start with one cluster and 3 databases; split clusters when load requires | Holds the system of record, outboxes and the job queue; managed failover and backups |
| RabbitMQ | Managed (Amazon MQ / CloudAMQP), 3 nodes | Durable queues without operating Erlang ourselves |
| Redis | Managed, replicated, no persistence needed | Only cache and rate-limit counters; losing it is survivable (see below) |
| PDFs | Object storage (S3/GCS), replacing today's `bytea` column | Cheap, durable, and keeps large blobs out of the database |

## Scaling, with arithmetic

**What scales horizontally:** all three APIs and the issuance workers are stateless. Workers coordinate only through `FOR UPDATE SKIP LOCKED` leases, so adding workers needs no coordination. Outbox relays also use `SKIP LOCKED` and can run on every replica. RabbitMQ consumers scale by adding replicas.

**Issuance:**
- Each certificate costs about 40 ms of CPU (pdfkit + QR; to be measured in staging), plus ~3 inserts and one outbox row.
- One worker handles about 25 certificates/s. **2 workers already cover the 17/s average.**
- At 30 workers the ceiling is about 750/s on CPU. The real limit is the issuance primary's write rate: roughly 60,000 × 4 rows = 240k row writes in the peak hour, about 70 writes/s on average, far below what one managed primary handles (thousands/s).
- **How the backlog clears:** `batch.approved` turns into durable job rows at once, so a burst of 800 approvals only adds rows. Autoscaling follows `count(*) WHERE status='pending'`. With 10 workers (~250/s), a worst case of all 60,000 jobs arriving at once clears in 60,000 / 250 = **4 minutes**.

**Messages:**
- 60,000 WhatsApp messages in an hour is 17/s, within typical provider throughput tiers. Deliveries are a separate retrying loop, so provider slowness never blocks PDF generation.

**Partner API:**
- A 1,000-ID bulk call is one `certificate_id = ANY($1)` index scan.
- 2M lookups/day as bulk calls is about 2,000 calls/day. Even if every lookup were a single-ID call, the 1,000/s burst is 1,000 primary-key reads/s on a replica, less what the Redis cache absorbs (single-ID verify is cached).
- Node handles ~2,000 simple requests/s per replica, so 3 replicas cover the burst and autoscaling to 20 gives headroom.

**Rate limits:**
- At the default 60 requests/minute per partner, 50 partners × 60 = 3,000 requests/minute in total. With bulk calls (up to 1,000 IDs each) that is far more lookup capacity than 2M/day needs.

## Failure handling

| Failure | What happens | Recovery |
|---|---|---|
| **Service crash** | Other services keep running. A crashed worker's job lease expires and another worker takes the job; unique constraints prevent a second certificate. | The platform restarts the container. Nothing is lost because all state is committed in Postgres. |
| **Broker outage** | Writes still succeed; events wait in each service's outbox. Verification keeps answering from its read model. It is stale only for new issuances, and revocations already applied stay applied. | Relays publish the backlog when the broker returns; idempotent inboxes absorb duplicates. Proven by `scripts/chaos.ts`. |
| **Redis restart** | Cache misses fall back to the database. Rate limiting falls back to an in-memory per-replica limiter (`X-RateLimit-Backend` shows which one). | Automatic; the cache refills on read. |
| **WhatsApp outage** | Delivery fails and falls back to SMS, with backoff retries. | The certificate is still issued and verifiable; only the message is delayed. |
| **SMS outage** (also) | Delivery stays pending and retries with backoff. | Alert on delivery backlog age; messages go out when the provider recovers. |
| **Partner webhook down for a day** | Deliveries stay in the `webhook_deliveries` outbox and retry with exponential backoff capped at 10 minutes, for up to 24 hours. Other partners are unaffected. | Once delivered the row is marked `delivered`. After 24 hours it is marked `failed` and the partner can re-sync with bulk verify. |
| **Slow database** | Latency rises first on writes. Verification is shielded by Redis and a read replica. | Degradation order: slow notifications and webhooks first (they are retrying loops), keep issuance and verification running. PgBouncer limits connection storms. Alert on p95 query time. |

## Partner API protection

- API keys are shown once at creation and stored only as SHA-256 hashes (`api_key_hash`). A database leak does not reveal usable keys.
- Per-partner fixed-window rate limit per minute in Redis (`rate_limit_per_minute`, default 60). Responses carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Backend`; over the limit the API returns `429` with `Retry-After`.
- Bulk calls are capped at 1,000 IDs (`413` above that). Duplicate IDs are removed before the query.
- Abuse: keys can be deactivated (`active=false`); per-IP limits and bot rules at the WAF; alert on a partner with a high `not_found` ratio (a sign of ID enumeration). Certificate IDs are random 8-character base-32 IDs (~10^12 space), so guessing is impractical.

## Certificate file storage and access control

- Today PDFs live in Postgres `bytea` with a SHA-256 hash, downloadable by certificate ID (public, unguessable ID).
- Production: store PDFs in a private object storage bucket. The API returns short-lived signed URLs, the CDN caches them, and the SHA-256 stays in the database so anyone can check a downloaded file against the verification response (`pdfSha256`).
- Public verification returns only name, course, centre and status. Phone numbers and candidate IDs are stripped from webhook payloads.

## Monitoring and alerting

- Structured pino JSON logs, indexed by `correlationId` (propagated through HTTP and events).
- Metrics: outbox pending count and age; queue depth per queue; pending jobs and job attempt/crash rate; delivery backlog by channel; webhook pending/failed per partner; cache hit ratio; 429 rate per partner; p95 verify latency.
- **Alerts:**
  - oldest unpublished outbox row older than 60 s
  - pending jobs not decreasing for 5 minutes
  - any candidate with more than one valid certificate (should be impossible)
  - DLQ not empty
  - WhatsApp failure rate above 20% (SMS fallback in use)
  - webhook deliveries older than 1 hour for any partner
  - verify p95 above 300 ms

## Rough monthly cost (ESTIMATE ONLY)

These are order-of-magnitude list prices for one region. They are not a quote.

| Item | Size | Est. USD/month |
|---|---|---|
| Containers (APIs + workers, baseline; peaks autoscale) | ~8 small vCPU tasks baseline | 250–400 |
| PostgreSQL managed, Multi-AZ + 1 read replica | 2 vCPU / 8 GB | 350–500 |
| RabbitMQ managed, 3 nodes | small | 150–300 |
| Redis managed, replicated | 1–2 GB | 50–100 |
| Object storage + CDN | ~4 GB PDFs/month at ~60 KB each, plus egress | 20–60 |
| Load balancer + WAF | — | 40–80 |
| Logs + metrics | — | 100–200 |
| **Infrastructure total** | | **~1,000–1,650** |
| WhatsApp/SMS | per message, varies widely by country and provider | usage-based; often the largest line on results month |

**Trade-offs:**
- Three databases on one cluster is cheaper; separate clusters isolate load but cost more.
- Managed RabbitMQ costs more than self-hosting but removes operational risk.
- Keeping the job queue in Postgres avoids another system but ties worker throughput to the issuance primary. That is fine at 17–250/s and should be revisited above ~2,000/s.

## Deploys and reliability

- **RPO ≈ 0:** every state change is a PostgreSQL commit, and events stay in the outboxes until published. Managed PITR backups.
- **Rolling deploys.** Migrations are forward-only and additive, and run under an advisory lock at startup (move them to a pre-deploy job in production).
- **Read-model rebuild:** the verification read model can be rebuilt from the issuance event log (`POST /admin/rebuild`).

## Security

- Replace demo JWT login with an OIDC IdP, with MFA for officers. Secrets (`JWT_SECRET`, DB credentials, webhook secrets) go in a secret manager.
- Disable `/dev/*` (Failure Observatory) endpoints in production or put them behind a network policy.
