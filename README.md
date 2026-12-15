![License](https://img.shields.io/badge/license-MIT-blue.svg)
   ![Node](https://img.shields.io/badge/node-20+-green.svg)
   ![Status](https://img.shields.io/badge/status-live-brightgreen.svg)

# Fintech Payment Processing API

Production-grade payment processing API demonstrating idempotency, webhook
delivery with exponential backoff, and distributed job processing.

**Stack:** Node.js · TypeScript · Fastify · PostgreSQL · Redis · BullMQ · Docker

---

## Status

**Deployed and live.**

- API: https://fintechapi-production-f9a7.up.railway.app
- Health check: https://fintechapi-production-f9a7.up.railway.app/health
- Swagger docs: https://fintechapi-production-f9a7.up.railway.app/docs
- Infra: Railway (PostgreSQL + Redis + API + Worker services)

```bash
curl https://fintechapi-production-f9a7.up.railway.app/health
# {"status":"ok","postgres":"ok","redis":"ok","uptime":<seconds>}
```

> **Note:** This runs on Railway's free trial credit, which is usage-based
> and finite — not a renewing monthly quota. If the live link is
> unresponsive, the credit may have been exhausted. Reach out and I'll
> redeploy, or check `docs/DECISIONS.md` for the infra notes.

---

## Architecture

   ![Architecture diagram showing Fastify API, PostgreSQL, BullMQ Worker, and Redis](docs/images/architecture-diagram.png)

### Key patterns

**Idempotency** — Every payment endpoint requires an `x-idempotency-key`
header. Each key is stored with a SHA-256 hash of the request body, so a
retry and a conflicting request are told apart:

| Same key, then... | Response |
|---|---|
| Same body (a retry) | `201` with the original payment and `Idempotent-Replayed: true` |
| Different body, e.g. a new amount | `422`, nothing is created |
| Sent while the first request is still running | `409` with `Retry-After: 1` |

Redis `SET NX EX` claims the key while a request runs and caches the result
for 24 hours. The PostgreSQL `UNIQUE` index stays the correctness guarantee:
a retry after the cache expires is checked against the stored payment.

**Atomic transactions** — Payment creation and webhook delivery record
insertion happen inside a single PostgreSQL transaction. Either both commit
or neither does. Webhook jobs are enqueued only after a successful commit.

**At-least-once delivery** — BullMQ retries failed webhook deliveries with
exponential backoff (1s, 2s, 4s, 8s, 16s). Each attempt is tracked in
`webhook_deliveries` with status, error message, and next attempt time.

**Payload signing** — Every webhook delivery is signed with HMAC-SHA256
using a per-webhook secret. Signature sent in `X-Webhook-Signature: sha256=<hex>`.

---

## Project structure

```
fintech-payment-api/
├── apps/
│   ├── api/          # Fastify HTTP server
│   └── worker/       # BullMQ webhook delivery worker
├── packages/
│   └── shared/       # Domain types, DB client, services, queue definitions
├── docker/
│   └── docker-compose.yml  # PostgreSQL + Redis for local dev
└── docs/
    ├── ARCHITECTURE.md
    └── DECISIONS.md
```

---

## Local development

**Prerequisites:** Node.js 20+, Docker Desktop

```bash
# Clone and install
git clone https://github.com/Kola92/fintech-payment-api.git
cd fintech-payment-api
npm install

# Environment
cp docker/.env.example .env

# Start infrastructure
docker compose -f docker/docker-compose.yml up -d

# Run migrations
npm run migrate

# Start API (terminal 1)
npm run dev:api

# Start worker (terminal 2)
npm run dev:worker
```

API available at `http://localhost:3000`
Swagger UI at `http://localhost:3000/docs`

### Testing idempotency

With the API running (terminal 1 above), run in another terminal:

```bash
npm run test:idempotency
```

It reads `API_KEY`, `DATABASE_URL` and `REDIS_URL` from `.env`, sends real requests to `http://localhost:3000` (set `API_URL` to test elsewhere), and checks replays, 422 on a changed body, 409 while a request is in flight, ten concurrent duplicates, and retries after the Redis entry expires. Every test uses a fresh key, so it only adds a few test payments to your dev database.

---

## API reference

All endpoints (except `/health`) require `x-api-key` header.

### Payments

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/v1/payments` | Create payment (requires `x-idempotency-key`) |
| `GET` | `/api/v1/payments` | List payments |
| `GET` | `/api/v1/payments/:id` | Get payment by ID |

### Webhooks

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/v1/webhooks` | Register webhook endpoint |
| `GET` | `/api/v1/webhooks` | List registered webhooks |
| `DELETE` | `/api/v1/webhooks/:id` | Remove webhook |
| `GET` | `/api/v1/payments/:id/deliveries` | Delivery history for a payment |

### Health

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/health` | PostgreSQL + Redis liveness check |

---

## Webhook delivery

When a payment is created, the API:
1. Finds all active webhooks subscribed to `payment.created`
2. Creates a `webhook_delivery` record per webhook (inside the payment transaction)
3. Enqueues a BullMQ job per delivery after successful commit

The worker:
1. Signs the payload with `HMAC-SHA256` using the webhook's secret
2. POSTs to the registered URL with `X-Webhook-Signature` header
3. On failure — updates delivery record, lets BullMQ retry with backoff
4. On success — marks delivery as `delivered`, records timestamp

### Verifying signatures (receiver side)

```javascript
const crypto = require('crypto');

function verifyWebhook(payload, signature, secret) {
  const expected = crypto
    .createHmac('sha256', secret)
    .update(JSON.stringify(payload))
    .digest('hex');
  return `sha256=${expected}` === signature;
}
```

---

## Design decisions

See [docs/DECISIONS.md](docs/DECISIONS.md) for full ADR log covering:
- Why Fastify over Express
- Why raw SQL over an ORM
- Why Redis for idempotency (not PostgreSQL)
- How a retry is told apart from a conflicting request on the same key
- Why enqueue after commit (not inside the transaction)
- Why shared queue definitions prevent silent failures
- A Railway build-cache incident during deployment and how it was diagnosed

---

## Author

**Adekola Olawale** — Senior Full-Stack Engineer, Lagos Nigeria
- GitHub: [@Kola92](https://github.com/Kola92)
- Medium: [@Adekola_Olawale](https://medium.com/@Adekola_Olawale)
