# Architecture

## Diagram

```mermaid
flowchart LR
  subgraph Clients
    UI[React SPA<br/>Vite + TS]
    QR[Phone camera<br/>QR scan]
    P[Partner systems]
  end
  GW[nginx gateway<br/>/api/workflow /api/issuance /api/verification]
  UI --> GW
  QR --> GW
  P -->|X-API-Key| VS

  subgraph Workflow["workflow-service :4001"]
    WAPI[REST API<br/>batches · rules · approvals · simulator · corrections]
    WOB[(outbox)]
    WDB[(algohire_workflow)]
  end
  subgraph Issuance["issuance-service"]
    IAPI[API :4002<br/>consumers · revoke · PDFs · event log]
    W1[worker #1]
    W2[worker #2]
    IDB[(algohire_issuance<br/>jobs · certificates · deliveries · outbox)]
  end
  subgraph Verification["verification-service :4003"]
    VS[REST API<br/>public verify · partner API]
    WH[webhook dispatcher]
    VDB[(algohire_verification<br/>read model · partners · webhook outbox)]
    R[(Redis<br/>cache · rate limits)]
  end
  MQ{{RabbitMQ<br/>topic exchange algohire.events}}

  GW --> WAPI & IAPI & VS
  WAPI --> WDB
  WDB -. relay .-> MQ
  MQ -->|batch.approved<br/>correction.approved| IAPI
  IAPI --> IDB
  W1 & W2 -->|lease jobs SKIP LOCKED| IDB
  IDB -. relay .-> MQ
  MQ -->|certificate.issued / revoked / replaced| VS
  MQ -->|certificate.*| WAPI
  VS --> VDB
  VS --> R
  WH -->|HMAC-signed POST, retries| P
```

## Why each service exists

| Service | Owns (its own database) | Why it is separate |
|---|---|---|
| **workflow-service** | users, centres, courses, `rule_versions`, batches, candidates, `eligibility_decisions`, approvals, corrections, audit log | The transactional, human-driven part: low volume, strong consistency, role-based access. |
| **issuance-service** (API + workers) | `issuance_jobs`, `job_attempts`, certificates and PDFs, deliveries, notification attempts | CPU-heavy, retry-heavy background work. Scales by adding worker replicas without touching approvals. It is the single writer of certificate state (issue / revoke / replace). |
| **verification-service** | `certificate_views` read model, partners, webhook deliveries; Redis cache/limits | The public, read-heavy, results-day traffic. It must stay available when everything else is down, so it has **no synchronous dependency** on other services: it answers from its own projection. |

We deliberately have three services, not more. Notification delivery lives inside issuance; it is a step of the same job lifecycle. The simulator lives in workflow because it needs the candidate and rule data that workflow owns.

## Event catalogue

All events use one envelope: `{ eventId (uuid), type, aggregateId, occurredAt, correlationId, source, payload }`. They are published to the topic exchange `algohire.events` with routing key = `type`.

| Event | Producer | Consumers | Payload (key fields) | Effect |
|---|---|---|---|---|
| `batch.approved` | workflow (state approval tx) | issuance `issuance.requests` | batchId, batchCode, course, centre, `candidates[]` (eligible only: id, name, phone, scores, decisionId, ruleVersion) | One `issuance_jobs` row per candidate, key `batch:{batchId}:candidate:{candidateId}` |
| `correction.approved` | workflow (admin decision tx) | issuance | correctionId, certificateId, changes.name | A `reissue` job, key `correction:{correctionId}` |
| `certificate.issued` | issuance (worker commit tx) | verification, workflow | certificateId, candidate/course/centre, issuedAt, `replaces`, pdfSha256 | Read-model upsert; workflow projection for corrections; partner webhooks |
| `certificate.replaced` | issuance (same tx as the replacement's `issued`) | verification, workflow | certificateId, replacedBy | Old certificate → `replaced` |
| `certificate.revoked` | issuance (revoke tx) | verification, workflow | certificateId, reason, at | → `revoked`; cache invalidated; webhook |

Queues: `issuance.requests`, `verification.certificates`, `workflow.certificates`. Each has a `.dlq` that receives a message after 8 failed attempts.

## How events flow (happy path)

1. A centre uploads a CSV. Validation runs first and *any* error returns 422 with row-level errors. Otherwise, a single transaction inserts candidates and their eligibility decisions under the current rule version.
2. Two district officers approve, and the batch moves to `pending_state`. The state officer approves. **In the same transaction** that flips the batch to `approved`, a `batch.approved` row is inserted into workflow's `outbox`.
3. The outbox relay publishes it (with publisher confirms) and marks it published.
4. issuance consumes it through `handleOnce`: the `processed_events` insert plus the job inserts commit atomically.
5. A worker leases a job, renders the PDF+QR, then in one transaction inserts the certificate, the delivery row and the outbox events, and marks the job done.
6. verification consumes `certificate.issued`. It updates `certificate_views` and enqueues webhook deliveries in one transaction, then invalidates the Redis key.
7. The delivery loop sends WhatsApp, falling back to SMS. The webhook dispatcher POSTs signed payloads to partners.

## How duplicate processing is prevented

| Risk | Guard |
|---|---|
| Officer double-click / two officers at once | Batch row locked `FOR UPDATE`; `UNIQUE(batch_id, stage, round, officer_id)`; the status check happens under the lock, so exactly one request performs each transition. |
| Event published twice (relay crash after publish, before commit) | Consumers are idempotent: `processed_events(consumer, event_id)` primary key, in the same transaction as the side effects. |
| Same approval re-published with a *new* event id | Job `idempotency_key` UNIQUE (`ON CONFLICT DO NOTHING`), logged to `dedupe_log`. |
| Two workers on the same job | `FOR UPDATE SKIP LOCKED` claim plus lease; at commit the worker re-checks `locked_by = me` under a row lock. |
| Worker crashes after generating the PDF but before commit | Nothing was committed; the lease expires and another worker redoes it. |
| Any path creating a second certificate | `certificates.job_id UNIQUE` and partial unique index `one_valid_certificate_per_candidate (candidate_id) WHERE status='valid'`. |
| Webhook duplicates | `UNIQUE(partner_id, event_id)` in `webhook_deliveries`; the delivery id is sent so partners can deduplicate retries. |

## How failures are recovered

| Failure | Behaviour |
|---|---|
| **Worker crash mid-PDF** | The process exits (code 137) and Docker restarts it. The job stays `processing` with an expired lease and is re-claimed by any worker. `job_attempts` records `crashed` → `retry_claimed` → `issued`. |
| **RabbitMQ down** | Business transactions still commit; events wait in the outbox (`attempts`, `last_error`). The relay retries, consumers reconnect automatically, and ordering is preserved per service (the relay stops at the first failure). |
| **Handler error** | The message is re-queued with exponential backoff (`x-attempts` header), then goes to the DLQ after 8 attempts. The failure is recorded in `consumer_failures`. |
| **Redis restart** | Cache reads fall back to PostgreSQL; rate limiting falls back to per-instance memory counters. Cache invalidations that could not be sent are retried on reconnect, and a 30 s TTL bounds staleness. Redis runs without persistence, so a restart starts with an empty cache. |
| **WhatsApp down** | SMS fallback. If both are down, the delivery stays `pending` with backoff retries (up to 8). |
| **Partner webhook down** | Delivery retries with backoff (2^n s, max 10 attempts); `last_status_code` and `last_error` are visible. |
| **Approval service down** | Verification, partner API and PDF download are unaffected. Approvals resume when it returns; nothing is lost because state is in PostgreSQL. |
| **Read model corrupted or lost** | `POST /admin/rebuild` on verification replays the issuance event log (`GET /events`, the append-only outbox) into a fresh projection. The projection is order-tolerant (a late `issued` never resurrects a revoked certificate). |

## How verification stays available

- It has its own database, populated asynchronously, and never calls workflow or issuance on the request path.
- Redis is an accelerator, not a dependency.
- It is stateless and horizontally scalable behind the gateway (see DEPLOYMENT.md).
- Revocation correctness: the DB update commits, then the cache key is deleted. Deletes that fail are retried on reconnect, and the TTL is short.

## Observability

- **Structured JSON logs** (pino) with `service` and `correlationId` on every request.
- **Correlation IDs**: the `X-Correlation-Id` header is accepted, generated if absent, and returned. It is stored on every outbox event and issuance job, so one approval can be traced to its certificates and webhooks.
- `/health` on each service; `/dev/observatory` exposes the queues, attempts and counters used by the Failure Observatory UI.

## Data model highlights

- `rule_versions(course_id, version, criteria jsonb)` is immutable; new versions are appended.
- `eligibility_decisions` is append-only with `superseded_at`, plus a partial unique index ensuring one current decision per candidate.
- `audit_log(entity, action, actor, from_status, to_status, details, correlation_id)` covers batch creation, uploads, submissions, every review, reassignments, overrides, rule publications and corrections.
- `certificates.replaces` / `replaced_by` keep the correction lineage; revoked and replaced certificates are never deleted.
