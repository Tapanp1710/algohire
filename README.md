# AlgoHire — Certificate Issuance & Verification Platform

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

## Known limitations & future work

- **Auth** is JWT with seeded demo users; production needs an IdP (OIDC), MFA for officers, and refresh/revocation.
- **PDFs are stored in PostgreSQL (`bytea`)** for simplicity; production should use object storage (S3/GCS) plus a CDN, keeping the SHA-256 in the DB.
- **WhatsApp/SMS providers are simulated** in-process (failure-injectable). Real provider adapters and delivery receipts are not implemented.
- **`batch.approved` carries the eligible candidate list.** Very large batches should be chunked or fetched by reference.
- **Webhook signature verification in the mock receiver re-serialises the JSON body.** Real receivers should verify against the raw body.
- **Escalation** is a list of overdue reviews plus manual reassignment. There is no automatic timer-driven reassignment yet.
- **Dead-letter queues** are created (`<queue>.dlq`) after 8 failed attempts, but there is no UI to inspect or replay them.
- **Read-model rebuild** (`POST /admin/rebuild`) replays issuance's outbox through its HTTP event log. At scale this should be a streamed or snapshotted log.
- **No horizontal partitioning** yet (see DEPLOYMENT.md for the plan).
- **Frontend has no automated UI tests**; backend tests and the E2E script cover behaviour.
