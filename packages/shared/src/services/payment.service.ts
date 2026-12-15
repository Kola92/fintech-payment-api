import crypto from 'crypto';
import { getPool, getClient } from '../db/client';
import { getRedis } from '../redis/client';
import { getWebhookQueue } from '../queues/webhookQueue';
import {
  hashPaymentRequest,
  IdempotencyConflictError,
  IdempotencyInFlightError,
} from './idempotency';
import type {
  Payment,
  Webhook,
  WebhookDeliveryJobData,
} from '../types/index';

// Idempotency keys expire after 24 hours — long enough to catch retries,
// short enough not to grow Redis indefinitely
const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;

// How long a request may hold the in-flight lock for its key. Longer than any
// sane create-payment transaction, short enough that a crashed process does
// not block retries of that key for long.
const IDEMPOTENCY_LOCK_TTL_SECONDS = 30;

// Postgres unique_violation
const PG_UNIQUE_VIOLATION = '23505';

// Delete the lock only if we still own it. A plain DEL could remove a lock
// that expired and was taken by another request in the meantime.
const RELEASE_LOCK_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

export interface CreatePaymentInput {
  idempotency_key: string;
  amount: number;         // in kobo/cents
  currency?: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

export interface CreatePaymentResult {
  payment: Payment;
  // true when this call returned an earlier payment for the same key and body
  replayed: boolean;
}

// What we cache per idempotency key. Entries written before the request hash
// existed hold a bare Payment; those are still readable (see readCached).
interface CachedIdempotencyEntry {
  request_hash: string;
  payment: Payment;
}

function generateReference(): string {
  const timestamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `PAY-${timestamp}-${suffix}`;
}

function readCached(raw: string): CachedIdempotencyEntry {
  const parsed = JSON.parse(raw) as CachedIdempotencyEntry | Payment;
  if ('request_hash' in parsed && 'payment' in parsed) {
    return parsed;
  }
  // Legacy entry: derive the hash from the stored payment's own fields
  const payment = parsed as Payment;
  return { request_hash: hashPaymentRequest(payment), payment };
}

// Same key + same body = a retry, so return the original payment.
// Same key + different body = a client bug, so refuse it loudly.
function replayOrReject(
  entry: CachedIdempotencyEntry,
  requestHash: string,
  idempotencyKey: string
): CreatePaymentResult {
  if (entry.request_hash !== requestHash) {
    throw new IdempotencyConflictError(idempotencyKey);
  }
  return { payment: entry.payment, replayed: true };
}

async function cacheResult(
  redisKey: string,
  requestHash: string,
  payment: Payment
): Promise<void> {
  const entry: CachedIdempotencyEntry = { request_hash: requestHash, payment };
  await getRedis().set(redisKey, JSON.stringify(entry), 'EX', IDEMPOTENCY_TTL_SECONDS);
}

export async function createPayment(
  input: CreatePaymentInput
): Promise<CreatePaymentResult> {
  const redis = getRedis();
  const redisKey = `idempotency:payment:${input.idempotency_key}`;
  const lockKey = `idempotency:lock:payment:${input.idempotency_key}`;
  const requestHash = hashPaymentRequest(input);

  // Step 1: Hot-path idempotency check — Redis first, no DB touch
  const cached = await redis.get(redisKey);
  if (cached) {
    console.log(`[payment] Idempotency hit: ${input.idempotency_key}`);
    return replayOrReject(readCached(cached), requestHash, input.idempotency_key);
  }

  // Step 2: Claim the key with SET NX so only one request per key runs the
  // insert at a time. A concurrent duplicate gets a 409 instead of racing to
  // the unique index and surfacing as a 500.
  const lockToken = crypto.randomUUID();
  const acquired = await redis.set(
    lockKey,
    lockToken,
    'EX',
    IDEMPOTENCY_LOCK_TTL_SECONDS,
    'NX'
  );

  if (acquired !== 'OK') {
    // The holder may have finished between our GET and SET NX
    const justFinished = await redis.get(redisKey);
    if (justFinished) {
      return replayOrReject(readCached(justFinished), requestHash, input.idempotency_key);
    }
    throw new IdempotencyInFlightError(input.idempotency_key);
  }

  try {
    const payment = await insertPaymentWithDeliveries(input, requestHash, redisKey);
    return { payment, replayed: false };
  } catch (err) {
    // The unique index on idempotency_key is the source of truth. We reach
    // this when the Redis entry has expired (retry after 24h) or was lost.
    if ((err as { code?: string }).code === PG_UNIQUE_VIOLATION) {
      const existing = await getPaymentByIdempotencyKey(input.idempotency_key);
      if (existing) {
        const entry = { request_hash: hashPaymentRequest(existing), payment: existing };
        const result = replayOrReject(entry, requestHash, input.idempotency_key);
        await cacheResult(redisKey, entry.request_hash, existing);
        return result;
      }
    }
    throw err;
  } finally {
    await redis.eval(RELEASE_LOCK_SCRIPT, 1, lockKey, lockToken);
  }
}

async function insertPaymentWithDeliveries(
  input: CreatePaymentInput,
  requestHash: string,
  redisKey: string
): Promise<Payment> {
  const client = await getClient();

  try {
    await client.query('BEGIN');

    // Insert payment record
    const { rows: paymentRows } = await client.query<Payment>(
      `INSERT INTO payments
        (idempotency_key, amount, currency, status, reference, description, metadata)
       VALUES ($1, $2, $3, 'pending', $4, $5, $6)
       RETURNING *`,
      [
        input.idempotency_key,
        input.amount,
        input.currency ?? 'NGN',
        generateReference(),
        input.description ?? null,
        input.metadata ? input.metadata : null,
      ]
    );

    const payment = paymentRows[0];

    // Find all active webhooks subscribed to payment.created
    const { rows: webhooks } = await client.query<Webhook>(
      `SELECT * FROM webhooks
       WHERE is_active = true
       AND events @> ARRAY['payment.created']::TEXT[]`
    );

    // Insert a webhook_delivery record for each webhook —
    // inside the transaction so delivery records only exist if payment commits
    const deliveryJobData: WebhookDeliveryJobData[] = [];

    for (const webhook of webhooks) {
      const payload = {
        event: 'payment.created',
        data: payment,
        timestamp: new Date().toISOString(),
      };

      const { rows: deliveryRows } = await client.query(
        `INSERT INTO webhook_deliveries
          (webhook_id, payment_id, event, payload, status)
         VALUES ($1, $2, 'payment.created', $3, 'pending')
         RETURNING id`,
        [webhook.id, payment.id, payload]
      );

      deliveryJobData.push({
        webhookDeliveryId: deliveryRows[0].id,
        webhookId: webhook.id,
        paymentId: payment.id,
        event: 'payment.created',
        payload,
        url: webhook.url,
        secret: webhook.secret,
      });
    }

    await client.query('COMMIT');

    // Enqueue AFTER commit — DB records are now guaranteed to exist.
    // If enqueue fails after commit, the worker can recover via a sweep of
    // pending webhook_deliveries. This is the at-least-once delivery trade-off.
    const queue = getWebhookQueue();
    for (const jobData of deliveryJobData) {
      await queue.add('deliver-webhook', jobData, {
        jobId: jobData.webhookDeliveryId, // idempotent job ID — prevents duplicate enqueue
      });
    }

    // Cache the result with its request hash — later requests with the same
    // key are replayed if the body matches and rejected if it does not
    await cacheResult(redisKey, requestHash, payment);

    return payment;

  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    // Always release — otherwise the pool starves under concurrent load
    client.release();
  }
}

export async function getPaymentByIdempotencyKey(
  idempotencyKey: string
): Promise<Payment | null> {
  const pool = getPool();
  const { rows } = await pool.query<Payment>(
    'SELECT * FROM payments WHERE idempotency_key = $1',
    [idempotencyKey]
  );
  return rows[0] ?? null;
}

export async function getPaymentById(id: string): Promise<Payment | null> {
  const pool = getPool();
  const { rows } = await pool.query<Payment>(
    'SELECT * FROM payments WHERE id = $1',
    [id]
  );
  return rows[0] ?? null;
}

export async function listPayments(options: {
  limit?: number;
  offset?: number;
  status?: string;
}): Promise<{ payments: Payment[]; total: number }> {
  const pool = getPool();
  const { limit = 20, offset = 0, status } = options;

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (status) {
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  params.push(limit);
  params.push(offset);

  const { rows: payments } = await pool.query<Payment>(
    `SELECT * FROM payments ${where}
     ORDER BY created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  const { rows: countRows } = await pool.query(
    `SELECT COUNT(*) as total FROM payments ${where}`,
    conditions.length ? params.slice(0, -2) : []
  );

  return {
    payments,
    total: parseInt(countRows[0].total, 10),
  };
}
