# AlgoHire — Certificate Issuance & Verification Platform

## Requirements note (read this first)

The SkillPass brief, restated as testable requirements, with the decisions we made where the brief was unclear.

**Requirements**

1. **Batches:** a training centre creates a batch for a course and uploads candidates by CSV. Bad rows are reported per row and column, and nothing is saved until the whole file is valid.
2. **Eligibility:** pass rules (attendance, marks, practical) are configurable without code changes. Every decision records the rule version that produced it. Overrides need a reason and never overwrite history.
3. **Approval:** two different district officers approve, then the state office approves. Reviewers can reject or return a batch for resubmission. Double clicks and concurrent approvals must not cause double transitions. Every action is audited.
4. **Issuance:** each eligible candidate in an approved batch gets exactly one PDF certificate with a QR code and a unique, non-guessable ID, delivered by WhatsApp with SMS as the fallback. A worker crash must not create duplicates.
5. **Verification:** anyone can verify a certificate by QR or typed ID without logging in, and verification keeps working when the approval or issuance side is down. A revoked certificate is never reported as valid.
6. **Corrections and revocation:** candidates can ask for a name correction. An approved correction issues a new certificate and marks the old one replaced. Certificates can be revoked. History is kept.
7. **Partner API:** employer and partner portals verify certificates in bulk with an API key, under a fair-usage limit, and are notified of changes.

**Decisions where the brief was unclear**

| Question | Decision |
|---|---|
| Who is "the state office"? | Users with role `state_officer` or `admin`. |
| What is a "big batch"? | More than 500 candidates. CSV uploads are capped at 5,000 rows per batch. Big batches go through the same approval flow (there is no separate quality-team stage; see limitations). |
| What is a fair usage limit? | A per-partner request budget per minute (default 60 requests/minute, set per partner at creation). Each bulk call may carry up to 1,000 IDs, so the default allows 60,000 lookups per minute per partner. |
| How is a correction request authenticated? | The requester must give the phone number registered for that candidate. There is no candidate login. |
| What does "partners are notified" mean? | A signed webhook (HMAC-SHA256) about certificate events, sent to partner portals. Revocation and replacement notifications go only to partners that checked that certificate (recorded in `partner_checks`); `certificate.issued` notifies nobody, since no partner can have checked a new certificate. Deliveries retry for 24 hours. |
| WhatsApp, SMS, partner portals | Simulated stand-ins inside the services, with injectable failures. There are no real provider integrations. |

AlgoHire takes a training-centre batch from CSV upload to a verifiable, QR-coded PDF certificate.

It is **event-driven and fault-tolerant**:

- Approvals cannot double-transition.
- A worker crash cannot produce a duplicate certificate.
- Public verification keeps answering when the approval or issuance side is down.

**Signature feature — Policy Impact Simulator:** administrators can change a course's pass rules and see exactly who is affected *before* publishing. This includes centre-wise pass-rate changes, the affected candidates and a historical comparison. Simulations run in a read-only transaction and never touch history.

**Developer feature — Failure Observatory:** a console that injects real failures and shows the recovery live:

- worker crash mid-PDF
- broker outage
- Redis loss
- WhatsApp/SMS failure
- approval-service outage
- partner webhook downtime

```
React (Vite, TS) ──nginx──▶ workflow-service ──batch.approved / correction.approved──▶ issuance-service ──certificate.*──▶ verification-service
                             (batches, rules,        RabbitMQ (topic exchange)          (job queue, PDF+QR,              (public verify, partner API,
                              approvals, simulator)  + transactional outboxes             WhatsApp→SMS)                    webhooks, read model)
                                  │ PostgreSQL db                                          │ PostgreSQL db                     │ PostgreSQL db + Redis
```

See **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** for the full diagram, service boundaries, event catalogue, idempotency and recovery design.

## Quick start

```bash
docker compose up -d --build     # postgres, redis, rabbitmq, 3 services, 2 workers, frontend
open http://localhost:8080        # demo users: centre1, officer1, officer2, state1, admin1 — password demo123
npm install && npm run e2e        # live acceptance run (8 criteria) against the stack
npx tsx scripts/chaos.ts          # real RabbitMQ stop, Redis restart, approval-service shutdown
npm test                          # 38 automated tests (needs `npm run infra:up`)
```

Full instructions: **[SETUP.md](SETUP.md)**. Production plan for 200,000 users: **[DEPLOYMENT.md](DEPLOYMENT.md)**. API: **[docs/openapi.yaml](docs/openapi.yaml)**.

## Requirements coverage

| Area | What is implemented | Where |
|---|---|---|
| **A. Batches & candidates** | Batch creation per centre/course; CSV upload with row-level errors (column, value, message); all-or-nothing saves (validation runs first, then one transaction); cross-batch duplicate enrolment check; eligibility evaluated on upload | `services/workflow/src/csv.ts`, `app.ts` |
| **B. Eligibility engine** | Rules are JSON criteria (`attendance`/`marks`/`practical`, `>= > <= < ==`) stored as **immutable versions** per course; publishing needs no code change; every decision row stores `rule_version_id`; overrides are new decision rows with `is_override` and a mandatory reason, and the previous decision is superseded, never edited | `eligibility.ts`, `rule_versions`, `eligibility_decisions` |
| **C. Approval workflow** | 2 distinct district officers (same district, optionally assigned), then state approval; reject / return / resubmit (new round, fresh votes); RBAC (centre, district_officer, state_officer, admin); full audit log; `SELECT … FOR UPDATE` + `UNIQUE(batch, stage, round, officer)` prevents double transitions; admin reassignment; escalation list for overdue reviews | `POST /batches/:id/review`, `/assign`, `/escalations` |
| **D. Issuance** | `batch.approved` → one durable job per candidate (idempotency key); background workers lease jobs (`FOR UPDATE SKIP LOCKED`, lease expiry = crash recovery); PDF with QR (pdfkit + qrcode); unique, non-sequential IDs `AH-YYYY-XXXXXXXX`; `UNIQUE(job_id)` and a partial unique index *one valid certificate per candidate*; WhatsApp delivery with SMS fallback and backoff retries | `services/issuance/src/worker.ts` |
| **E. Public verification** | No login; by QR URL `/verify/:id` or typed ID; valid / revoked / replaced / not found; served by **verification-service** from its own read model, so no synchronous call to other services | `services/verification` |
| **F. Correction & revocation** | Candidate requests a name correction (proved by registered phone); admin approves/rejects; approval emits `correction.approved` → new certificate issued, old one marked `replaced` (linked both ways); revocation by admin; full history preserved | `/corrections`, `/certificates/:id/revoke` |
| **G. Partner API** | `X-API-Key` (SHA-256 hashed at rest); bulk verify ≤ 1,000 IDs; Redis fixed-window rate limit per partner (in-memory fallback); HMAC-SHA256 signed webhooks (`t=…,v1=…`) from a webhook outbox, with exponential-backoff retries | `/partner/v1/*` |
| **Simulator** | Proposed criteria vs current: eligible now / after, become ineligible/eligible, centre-wise pass rates, affected candidates with failing criteria, approved-batch candidates flagged *protected*, cohort pass rate under every historical version + recorded pass rates; `BEGIN TRANSACTION READ ONLY`; publish creates a new version for future evaluations only | `simulate()` in `workflow/src/app.ts`, `frontend/src/pages/Simulator.tsx` |
| **Observatory** | Fault injection per service (`/dev/faults/:name`, DB-backed so API and worker processes share it); event history (outboxes), job attempts / retries / crashes, dedupe counters, duplicate check (must be 0), certificate counts, deliveries, webhooks, consumer failures, verification probe, event replay | `frontend/src/pages/Observatory.tsx` |

## Acceptance criteria — how each is proven

| # | Criterion | Automated test | Live check (`npm run e2e`) |
|---|---|---|---|
| 1 | Eligibility calculated correctly | `unit/eligibility.test.ts`, `workflow.test.ts` | step 1 |
| 2 | Two officers approve without duplicate transitions | `workflow.test.ts` (3 concurrent requests incl. a double click → exactly 1 transition, 1 event) | step 2 |
| 3 | One eligible candidate → exactly one certificate | `issuance.test.ts` (duplicate + re-published events) | step 3 + event replay |
| 4 | Worker crash does not duplicate | `issuance.test.ts` (crash mid-PDF, lease takeover, 5 concurrent workers) | step 4 (the real container exits; Docker restarts it) |
| 5 | QR verification works independently | `verification.test.ts` | step 5 |
| 6 | Revoked certificate never reported valid | `verification.test.ts` (even when cached as valid; late `issued` cannot resurrect) | step 6 |
| 7 | Verification works during approval outage | `scripts/chaos.ts` stops the workflow container | step 7 |
| 8 | Policy simulation changes no history | `workflow.test.ts` (DB fingerprint before/after) | step 8 |

## Key technical decisions

- **Three services (workflow, issuance, verification), each with its own database.** The brief's hardest guarantee is that verification keeps answering when approvals or issuance are down. A separate verification service with its own read model makes that structural, not a matter of careful coding. Workflow (people and rules) and issuance (CPU-heavy PDFs and notifications) scale very differently, so they are separate too. We stopped at three because more services would add operational cost without a matching guarantee.
- **RabbitMQ between services.** We need durable, acknowledged delivery with routing by event type (topic exchange) and dead-letter queues. RabbitMQ gives that with little setup. Kafka would also work but is heavier to run, and we do not need log retention for replay: the outboxes already provide that.
- **Transactional outbox + idempotent inbox.** A state change and the event that announces it are written in one PostgreSQL transaction, and a relay publishes later. So an approval can never be lost because the broker was down, and an event can never be published for a change that rolled back. Delivery is therefore at-least-once. Every consumer records `(consumer, event_id)` in `processed_events` inside its own transaction, so a redelivered or replayed event has no second effect.
- **A DB-leased job queue for issuance.** Each candidate becomes one row in `issuance_jobs` with a unique idempotency key. Workers claim rows with `FOR UPDATE SKIP LOCKED` and a lease. If a worker dies, the lease expires and another worker takes the job. `UNIQUE(job_id)` on certificates plus a partial unique index (one valid certificate per candidate) make a duplicate impossible even in a race. Keeping jobs in the same database as certificates means "job done" and "certificate created" commit together. A broker message alone cannot give that.

## What we built first, and why

We chose **depth over breadth**. The acceptance criteria are about correctness under failure: no double transitions, exactly one certificate, crash safety, verification during outages, and revocation never reported as valid. So we built the hard core first:

1. The event backbone: outbox, inbox, broker and fault injection.
2. The approval state machine with its concurrency guarantees.
3. The leased issuance queue, PDF and QR.
4. The independent verification read model.

We tested each piece against real PostgreSQL and Redis before adding the next. Breadth features came after that: the simulator, the Observatory UI, corrections, partner webhooks, and the escalation and delegation work now in progress.

## Hand-over, escalation and partner notifications

- **Officer hand-over:** a district officer hands their queue to a colleague in the same district for a fixed period (`POST /delegations`, `GET /delegations`, `POST /delegations/:id/revoke`). The delegate acts under their own identity, the audit log records `onBehalfOf`, and an ended or revoked hand-over is refused (403).
- **Automatic escalation:** every 60 s the workflow service checks reviews older than `ESCALATION_HOURS` (default 48). A batch whose assigned officers are all on hand-over moves to the delegates; anything else gets a `batch.escalated` audit entry once per status and round, and is flagged in `GET /escalations` for the state office.
- **State office powers:** `state_officer` (as well as `admin`) can publish course rule versions and decide correction requests.
- **Partner notifications:** only partners that checked a certificate are notified when it is revoked or replaced. Deliveries retry with exponential backoff capped at 10 minutes and are marked failed only after 24 hours.

## AI usage

AI coding assistants wrote much of the code, the tests and this documentation, under human direction. We did not take their output on trust. It was checked by:

- **TypeScript typechecking** across all packages.
- **Automated integration tests** (`npm test`) against real PostgreSQL and Redis, not mocks. These cover concurrent approvals, duplicate and replayed events, worker crashes and lease takeover, and revoked-while-cached.
- **A live end-to-end script** (`npm run e2e`) that runs the 8 acceptance criteria against the running Docker stack.
- **A chaos script** (`npx tsx scripts/chaos.ts`) that really stops RabbitMQ, restarts Redis and shuts down the approval service.
- **Screenshot review** of the UI flows.

## Known limitations / next steps

- **Raw SQL migrations through a small runner** (`packages/shared/src/migrate.ts`) instead of Prisma or Drizzle, which the brief asks for. Next step: move the schema to Drizzle.
- **No dedicated quality-team review stage for large batches.** Big batches follow the normal two-officer + state flow.
- **Live UI updates use polling, not push** (no WebSocket or SSE).
- **WhatsApp, SMS and partner portals are in-process simulations.** Real provider adapters and delivery receipts are not implemented.
- **PDFs are stored in PostgreSQL (`bytea`).** Production should use object storage plus a CDN, keeping the SHA-256 in the database.
- **PDF download is by unguessable certificate ID** (`GET /certificates/:id/pdf` is public). Anyone who has the ID can download the PDF. Next step: short-lived signed URLs.
- **Public verification has no application-level rate limit.** Only the partner API is rate limited in code. Per-IP limits are planned at the gateway/WAF (see DEPLOYMENT.md).
- **Auth** is JWT with seeded demo users; production needs an IdP (OIDC), MFA for officers, and refresh/revocation.
- **`batch.approved` carries the eligible candidate list.** Very large batches should be chunked or fetched by reference.
- **Webhook signature verification in the mock receiver re-serialises the JSON body.** Real receivers should verify against the raw body.
- **Dead-letter queues** are created (`<queue>.dlq`) after 8 failed attempts, but there is no UI to inspect or replay them.
- **Read-model rebuild** (`POST /admin/rebuild`) replays issuance's outbox through its HTTP event log. At scale this should be a streamed or snapshotted log.
- **No horizontal partitioning** yet (see DEPLOYMENT.md for the plan).
- **Frontend has no automated UI tests**; backend tests and the E2E script cover behaviour.
