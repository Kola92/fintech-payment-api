import crypto from 'crypto';

// The fields of a create-payment request that define "the same payment".
// A retry must match these exactly; anything else reusing the key is a
// different request and gets rejected rather than silently replayed.
export interface PaymentRequestFields {
  amount: number | string;          // pg returns BIGINT as a string, so accept both
  currency?: string | null;
  description?: string | null;
  metadata?: Record<string, unknown> | null;
}

export class IdempotencyConflictError extends Error {
  readonly statusCode = 422;
  readonly idempotencyKey: string;

  constructor(idempotencyKey: string) {
    super(
      `Idempotency key "${idempotencyKey}" was already used with a different request body. ` +
        'Use a new key for a new payment, or resend the original body to retry.'
    );
    this.name = 'IdempotencyConflictError';
    this.idempotencyKey = idempotencyKey;
  }
}

export class IdempotencyInFlightError extends Error {
  readonly statusCode = 409;
  readonly idempotencyKey: string;

  constructor(idempotencyKey: string) {
    super(
      `A request with idempotency key "${idempotencyKey}" is still being processed. ` +
        'Retry shortly with the same key and body.'
    );
    this.name = 'IdempotencyInFlightError';
    this.idempotencyKey = idempotencyKey;
  }
}

// JSON.stringify with object keys sorted at every level, so {a,b} and {b,a}
// hash the same. JSONB in Postgres does not keep key order, so without this a
// stored payment could never match its own original request.
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  }
  const entries = Object.keys(value as Record<string, unknown>)
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(',')}}`;
}

// SHA-256 of the normalised request. Defaults are applied before hashing so
// an omitted currency and an explicit "NGN" count as the same request, which
// is what the payment that gets stored will say either way.
export function hashPaymentRequest(fields: PaymentRequestFields): string {
  const normalised = {
    amount: String(fields.amount),
    currency: fields.currency ?? 'NGN',
    description: fields.description ?? null,
    metadata: fields.metadata ?? null,
  };
  return crypto.createHash('sha256').update(canonicalJson(normalised)).digest('hex');
}
