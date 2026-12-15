// Integration tests for idempotency keys (ADR-013).
// Needs the API running against a real Postgres and Redis. See README "Testing idempotency".
//
//   API_URL=http://localhost:3000 API_KEY=... DATABASE_URL=... REDIS_URL=... \
//     node --test tests/idempotency.integration.test.mjs
//
// Each test uses a fresh idempotency key, so it is safe to run against a dev database.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import Redis from 'ioredis';

const API_URL = process.env.API_URL ?? 'http://localhost:3000';
const API_KEY = process.env.API_KEY;
assert.ok(API_KEY && process.env.DATABASE_URL && process.env.REDIS_URL,
  'Set API_KEY, DATABASE_URL and REDIS_URL to the values the running API uses');

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const redis = new Redis(process.env.REDIS_URL);
after(async () => { await db.end(); redis.disconnect(); });

const uniq = (p) => `test-${p}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const cacheKey = (k) => `idempotency:payment:${k}`;
const count = async (k) =>
  Number((await db.query('SELECT count(*) FROM payments WHERE idempotency_key = $1', [k])).rows[0].count);

async function post(key, body) {
  const r = await fetch(`${API_URL}/api/v1/payments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': API_KEY, 'x-idempotency-key': key },
    body: JSON.stringify(body),
  });
  return {
    status: r.status,
    replayed: r.headers.get('idempotent-replayed'),
    retryAfter: r.headers.get('retry-after'),
    json: await r.json(),
  };
}

test('first request creates a payment, no replay header', async () => {
  const k = uniq('first');
  const r = await post(k, { amount: 5000, currency: 'NGN' });
  assert.equal(r.status, 201);
  assert.equal(r.replayed, null);
  assert.equal(await count(k), 1);
});

test('same key + same body replays the same payment (key order ignored)', async () => {
  const k = uniq('replay');
  const a = await post(k, { amount: 5000, currency: 'NGN', metadata: { order: 'A1', user: 'u9' } });
  const b = await post(k, { amount: 5000, currency: 'NGN', metadata: { user: 'u9', order: 'A1' } });
  assert.equal(b.status, 201);
  assert.equal(b.replayed, 'true');
  assert.equal(b.json.id, a.json.id);
  assert.equal(await count(k), 1);
});

test('omitted currency matches the NGN default', async () => {
  const k = uniq('default');
  const a = await post(k, { amount: 700 });
  const b = await post(k, { amount: 700, currency: 'NGN' });
  assert.equal(b.status, 201);
  assert.equal(b.replayed, 'true');
  assert.equal(b.json.id, a.json.id);
});

test('same key + different amount returns 422 and creates nothing', async () => {
  const k = uniq('conflict');
  await post(k, { amount: 5000 });
  const r = await post(k, { amount: 9000 });
  assert.equal(r.status, 422);
  assert.equal(await count(k), 1);
});

test('10 concurrent duplicates: one payment, only 201 or 409, no 500s', async () => {
  const k = uniq('race');
  const rs = await Promise.all(Array.from({ length: 10 }, () => post(k, { amount: 1234 })));
  const statuses = rs.map((r) => r.status);
  assert.ok(statuses.every((s) => s === 201 || s === 409), `got ${statuses}`);
  assert.equal(rs.filter((r) => r.status === 201 && r.replayed !== 'true').length, 1, `statuses ${statuses}`);
  rs.filter((r) => r.status === 409).forEach((r) => assert.equal(r.retryAfter, '1'));
  assert.equal(await count(k), 1);
});

test('after the cache entry expires, a retry still replays from the database', async () => {
  const k = uniq('expired');
  const a = await post(k, { amount: 4200 });
  await redis.del(cacheKey(k));
  const b = await post(k, { amount: 4200 });
  assert.equal(b.status, 201);
  assert.equal(b.replayed, 'true');
  assert.equal(b.json.id, a.json.id);
  assert.equal(await count(k), 1);
});

test('after the cache entry expires, a different body still gets 422', async () => {
  const k = uniq('expired-conflict');
  await post(k, { amount: 4200 });
  await redis.del(cacheKey(k));
  const r = await post(k, { amount: 9999 });
  assert.equal(r.status, 422);
  assert.equal(await count(k), 1);
});

test('cache entries written before ADR-013 (bare payment, no hash) still work', async () => {
  const k = uniq('legacy');
  const a = await post(k, { amount: 3100 });
  const cached = JSON.parse(await redis.get(cacheKey(k)));
  await redis.set(cacheKey(k), JSON.stringify(cached.payment), 'EX', 60);
  const b = await post(k, { amount: 3100 });
  assert.equal(b.status, 201);
  assert.equal(b.replayed, 'true');
  assert.equal(b.json.id, a.json.id);
  assert.equal((await post(k, { amount: 3200 })).status, 422);
});

test('the in-flight lock is released after the request', async () => {
  const k = uniq('lock');
  await post(k, { amount: 100 });
  assert.equal(await redis.exists(`idempotency:lock:payment:${k}`), 0);
});
