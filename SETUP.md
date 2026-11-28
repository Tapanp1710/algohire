# Setup (fresh clone)

## Prerequisites
- Docker Desktop / Docker Engine with Compose v2
- Node.js 20+ and npm 10+ (only needed for tests, scripts and local development)

Host ports used: 8080 (UI), 4001–4003 (services), 55432 (PostgreSQL), 56379 (Redis), 55672 / 15673 (RabbitMQ AMQP / management UI). They are chosen to avoid clashing with local installs.

## 1. Run everything in Docker

```bash
git clone https://github.com/Tapanp1710/algohire.git
cd algohire
docker compose up -d --build
```

Open **http://localhost:8080**. Each service runs its own migrations at startup; workflow seeds reference data and demo users.

| User | Role | Notes |
|---|---|---|
| `centre1`, `centre2` | training centre (Hyderabad district) | `centre3` is in Warangal |
| `officer1`, `officer2`, `officer3` | district officer, Hyderabad | `officer4`, `officer5` are Warangal |
| `state1` | state officer | final approval, overrides, simulator |
| `admin1` | administrator | rules, reassignment, corrections, revocation, partners |

The password for every demo user is `demo123`. The demo partner API key is `ah_demo_partner_key_123`.

RabbitMQ management UI: http://localhost:15673 (user and password `algohire`).

## 2. Verify it works

```bash
npm install
npx tsx scripts/seed-demo.ts  # optional: 7 batches across 3 centres so the simulator has rich data
npm run e2e                 # 8 acceptance checks against the running stack
npx tsx scripts/chaos.ts    # stops RabbitMQ, restarts Redis, stops workflow — all checks must pass
```

## 3. Automated tests

The tests use the real PostgreSQL and Redis from compose. Each suite creates its own throwaway databases (`algohire_test_*`).

```bash
npm run infra:up            # postgres, redis, rabbitmq only (if the full stack isn't running)
npm test                    # vitest: unit + integration (38 tests)
npm run typecheck
```

Override connections with `TEST_ADMIN_DATABASE_URL` (default `postgres://algohire:algohire@localhost:55432/algohire`) and `TEST_REDIS_URL` (default `redis://localhost:56379/15`).

## 4. Local development without containers for the services

```bash
npm run infra:up
npm run dev:workflow        # :4001
npm run dev:issuance        # :4002 + workers (ROLE=all)
npm run dev:verification    # :4003
npm run dev:frontend        # :5173 (Vite proxies /api/* to the services)
```

## Demo script (5 minutes)

1. **centre1** → Batches → create a WEB101 batch. Paste the sample CSV and break one row (e.g. phone `123`). You get row-level errors and nothing is saved. Fix it, upload, and submit.
2. **officer1** and **officer2** approve; a second click by the same officer is refused. **state1** gives the final approval. Within a few seconds the certificates appear on the batch page with PDF links and delivery channel.
3. Open a certificate ID (or scan the QR in the PDF) at `/verify/<id>` with no login.
4. **admin1** → Policy Simulator → raise marks to 65 → *Simulate impact*. You see who becomes ineligible, centre-wise changes and history; approved batches are marked *protected*. Publish it as v2 if you like.
5. Failure Observatory → *Inject* "Worker crash during PDF generation" → approve another batch. Watch the `crashed → retry_claimed → issued` rows; the duplicate counter stays 0.
6. Inject "Approval service outage" → click *Probe verification*; it still returns valid.
7. **admin1** → Corrections & Revocation → revoke a certificate. Re-verify it and it shows **Revoked**.
