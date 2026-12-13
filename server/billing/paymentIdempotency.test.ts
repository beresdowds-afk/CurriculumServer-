import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import type { NextFunction, Request, Response } from 'express';
import type { QueryResult, QueryResultRow } from 'pg';
import type { createAuthorizationMiddleware } from '../authorization/middleware';
import { ProviderIntegrationError, type BillingPaymentProvider } from '../billingPaymentsProviders';
import {
  createBillingPaymentsApp,
  resolvePaymentIdempotencyOutcome,
  resolveRefundIdempotencyOutcome,
  type PaymentRow,
  type RefundRecordSummary
} from '../billingPaymentsServer';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const OBLIGATION_ID = '33333333-3333-4333-8333-333333333333';

function result<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, command: 'SELECT', rowCount: rows.length, oid: 0, fields: [] };
}

class BillingIdempotencyMemoryPool implements DatabasePool {
  obligations = new Map<string, { id: string; amount_minor: string; currency: string; purpose: string; status: string }>();
  invoices = new Map<string, { id: string; invoice_number: string }>();
  transactionsByKey = new Map<string, PaymentRow>();
  transactionsById = new Map<string, PaymentRow>();
  transactionsByRef = new Map<string, PaymentRow>();
  refundsByKey = new Map<string, RefundRecordSummary & { transaction_id: string; amount_minor: number }>();
  auditEvents: Array<{ action: string; resourceId: string }> = [];
  createdInvoiceIds: string[] = [];
  deletedInvoiceIds: string[] = [];
  insertConflictCount = 0;
  simulateMissingAfterConflict = false;
  simulateInsertConflictOnce = false;
  simulateRefundMissingAfterConflict = false;
  onAfterEmptyInitialLookup?: (idempotencyKey: string, attemptIndex: number) => Promise<void>;
  private emptyLookupAttempts = new Map<string, number>();

  constructor() {
    this.obligations.set(OBLIGATION_ID, {
      id: OBLIGATION_ID,
      amount_minor: '500000',
      currency: 'NGN',
      purpose: 'Term 1 Tuition',
      status: 'open'
    });
  }

  seedTransaction(idempotencyKey: string, row: PaymentRow): void {
    this.invoices.set(row.invoice_id, {
      id: row.invoice_id,
      invoice_number: row.invoice_number ?? 'INV-SEEDED'
    });
    this.transactionsByKey.set(idempotencyKey, row);
    this.transactionsById.set(row.id, row);
    this.transactionsByRef.set(row.reference, row);
  }

  async query<R extends QueryResultRow>(text: string, values: unknown[] = []): Promise<QueryResult<R>> {
    const sql = text.trim();
    if (
      sql === 'BEGIN' ||
      sql === 'COMMIT' ||
      sql === 'ROLLBACK' ||
      sql.startsWith('SELECT set_config') ||
      sql.startsWith('SET LOCAL') ||
      sql.startsWith('SELECT production.set_authorized_context') ||
      sql.startsWith('SELECT production.assert_authorized_context')
    ) {
      return result<R>();
    }

    if (sql.includes('FROM billing.payment_transactions t') && sql.includes('t.idempotency_key = $2')) {
      const key = String(values[1]);
      if (this.simulateMissingAfterConflict) {
        return result<R>([]);
      }
      const row = this.transactionsByKey.get(key);
      if (!row) {
        if (this.onAfterEmptyInitialLookup) {
          const attempt = (this.emptyLookupAttempts.get(key) ?? 0) + 1;
          this.emptyLookupAttempts.set(key, attempt);
          await this.onAfterEmptyInitialLookup(key, attempt);
        }
        return result<R>([]);
      }
      const inv = this.invoices.get(row.invoice_id);
      return result([{ ...row, invoice_number: row.invoice_number ?? inv?.invoice_number } as unknown as R]);
    }

    if (sql.includes('FROM billing.payment_obligations')) {
      const id = String(values[1]);
      const obl = this.obligations.get(id);
      return obl ? result([obl as unknown as R]) : result<R>([]);
    }

    if (sql.startsWith('INSERT INTO billing.invoices')) {
      const id = randomUUID();
      const invoiceNumber = String(values[2]);
      this.invoices.set(id, { id, invoice_number: invoiceNumber });
      this.createdInvoiceIds.push(id);
      return result([{ id } as unknown as R]);
    }

    if (sql.startsWith('DELETE FROM billing.invoices')) {
      const id = String(values[1]);
      if (this.invoices.delete(id)) {
        this.deletedInvoiceIds.push(id);
      }
      return result<R>();
    }

    if (sql.startsWith('INSERT INTO billing.payment_transactions')) {
      const tenantId = String(values[0]);
      const invoiceId = String(values[1]);
      const provider = String(values[2]) as BillingPaymentProvider;
      const reference = String(values[3]);
      const idempotencyKey = String(values[4]);
      const amountMinor = String(values[5]);
      const currency = String(values[6]);

      if (this.simulateInsertConflictOnce) {
        this.simulateInsertConflictOnce = false;
        this.insertConflictCount += 1;
        return result<R>([]);
      }
      if (this.transactionsByKey.has(idempotencyKey)) {
        this.insertConflictCount += 1;
        return result<R>([]);
      }
      const row: PaymentRow = {
        id: randomUUID(),
        tenant_id: tenantId,
        invoice_id: invoiceId,
        provider,
        reference,
        provider_transaction_id: null,
        amount_minor: amountMinor,
        currency,
        status: 'pending',
        checkout_url: null,
        invoice_number: this.invoices.get(invoiceId)?.invoice_number
      };
      this.transactionsByKey.set(idempotencyKey, row);
      this.transactionsById.set(row.id, row);
      this.transactionsByRef.set(row.reference, row);
      return result([row as unknown as R]);
    }

    if (sql.startsWith('INSERT INTO billing.audit_events')) {
      this.auditEvents.push({
        action: String(values[3]),
        resourceId: String(values[4])
      });
      return result<R>();
    }

    if (sql.startsWith('UPDATE billing.payment_transactions SET audit_reference')) {
      return result<R>();
    }

    if (sql.startsWith('UPDATE billing.payment_transactions') && sql.includes('SET checkout_url')) {
      const id = String(values[1]);
      const row = this.transactionsById.get(id);
      if (row && row.status === 'pending') {
        row.checkout_url = String(values[2]);
        row.provider_transaction_id = values[3] ? String(values[3]) : null;
      }
      return result<R>();
    }

    if (sql.startsWith('UPDATE billing.payment_transactions') && sql.includes("SET status = 'failed'")) {
      const id = String(values[1]);
      const row = this.transactionsById.get(id);
      if (row && row.status === 'pending') {
        row.status = 'failed';
      }
      return result<R>();
    }

    if (sql.includes('FROM billing.payment_transactions') && sql.includes('reference = $2')) {
      const ref = String(values[1]);
      const row = this.transactionsByRef.get(ref);
      return row ? result([row as unknown as R]) : result<R>([]);
    }

    if (sql.includes('coalesce(sum(amount_minor), 0)') && sql.includes('billing.refund_records')) {
      const txId = String(values[1]);
      let total = 0;
      for (const refund of this.refundsByKey.values()) {
        if (refund.transaction_id === txId && (refund.status === 'pending' || refund.status === 'succeeded')) {
          total += refund.amount_minor;
        }
      }
      return result([{ amount_minor: String(total), refunded_minor: String(total) } as unknown as R]);
    }

    if (sql.startsWith('INSERT INTO billing.refund_records')) {
      const txId = String(values[1]);
      const amountMinor = Number(values[2]);
      const idempotencyKey = String(values[5]);
      if (this.simulateRefundMissingAfterConflict || this.refundsByKey.has(idempotencyKey)) {
        return result<R>([]);
      }
      const id = randomUUID();
      this.refundsByKey.set(idempotencyKey, {
        id,
        transaction_id: txId,
        amount_minor: amountMinor,
        status: 'pending',
        provider_refund_id: null
      });
      return result([{ id } as unknown as R]);
    }

    if (sql.includes('SELECT id, status, provider_refund_id') && sql.includes('billing.refund_records')) {
      if (this.simulateRefundMissingAfterConflict) {
        return result<R>([]);
      }
      const key = String(values[1]);
      const existing = this.refundsByKey.get(key);
      return existing
        ? result([{ id: existing.id, status: existing.status, provider_refund_id: existing.provider_refund_id } as unknown as R])
        : result<R>([]);
    }

    return result<R>();
  }

  async connect(): Promise<DatabaseClient> {
    return {
      query: <R extends QueryResultRow>(text: string, values: unknown[] = []) => this.query<R>(text, values),
      release: () => {}
    };
  }

  async end(): Promise<void> {}
  on(): this {
    return this;
  }
}

function createTestAuthorizationMiddleware(): ReturnType<typeof createAuthorizationMiddleware> {
  const now = Math.floor(Date.now() / 1000);
  const verifiedToken = {
    valid: true as const,
    context: {
      tenantId: TENANT_ID,
      appId: 'curriculum-server',
      schoolName: 'Test School',
      subscriptionTier: 'enterprise',
      status: 'ACTIVE' as const,
      databaseName: 'test_db',
      storageNamespace: 'test_ns',
      issuer: 'CurriculumServer-ControlPlane',
      audience: 'curriculum-server',
      userId: USER_ID,
      email: 'bursar@testschool.edu.ng',
      role: 'school_bursar',
      issuedAt: now,
      expiresAt: now + 3600,
      tokenSignature: 'test-sig',
      permissions: ['billing.payments.create', 'billing.payments.refund']
    }
  };
  const principal = createVerifiedTenantPrincipal(verifiedToken);
  const allow = (req: Request, _res: Response, next: NextFunction): void => {
    req.trustedTenantContext = principal;
    req.tenantContext = verifiedToken.context;
    next();
  };
  return {
    authenticated: allow,
    activeMembership: allow,
    platformAdministrator: allow,
    requirePermission: () => allow,
    requireAnyPermission: () => allow,
    requireRole: () => allow,
    requireSchoolScope: () => allow
  } as unknown as ReturnType<typeof createAuthorizationMiddleware>;
}

async function postJson(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...headers
        }
      },
      res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          raw += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode || 0, body: JSON.parse(raw) as Record<string, unknown> });
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

test('WP3.2: pure idempotency outcome resolvers narrow undefined, inconsistent, pending, completed, failed, and refund records fail-closed', () => {
  // Undefined / missing payment record -> 500 fail-closed
  const missing = resolvePaymentIdempotencyOutcome(undefined);
  assert.equal(missing.action, 'reject');
  assert.equal(missing.httpStatus, 500);
  assert.equal(missing.code, 'IDEMPOTENCY_STATE_INCONSISTENT');

  const baseRow: PaymentRow = {
    id: randomUUID(),
    tenant_id: TENANT_ID,
    invoice_id: randomUUID(),
    provider: 'paystack',
    reference: 'cs_ref_001',
    provider_transaction_id: 'pstk_001',
    amount_minor: '500000',
    currency: 'NGN',
    status: 'pending',
    checkout_url: 'https://checkout.paystack.com/cs_ref_001',
    invoice_number: 'INV-001'
  };

  // Pending with checkout URL -> 200 safe replay
  const pendingWithUrl = resolvePaymentIdempotencyOutcome(baseRow);
  assert.equal(pendingWithUrl.action, 'replay');
  if (pendingWithUrl.action === 'replay') {
    assert.equal(pendingWithUrl.httpStatus, 200);
    assert.equal(pendingWithUrl.data.authorizationUrl, 'https://checkout.paystack.com/cs_ref_001');
    assert.equal(pendingWithUrl.data.amountMinor, 500000);
  }

  // Pending without checkout URL -> 409 in-progress conflict
  const pendingNoUrl = resolvePaymentIdempotencyOutcome({ ...baseRow, checkout_url: null });
  assert.equal(pendingNoUrl.action, 'reject');
  assert.equal(pendingNoUrl.httpStatus, 409);
  assert.equal(pendingNoUrl.code, 'IDEMPOTENCY_CONFLICT');

  // Settled / completed -> 409 conflict (never double charge)
  const settled = resolvePaymentIdempotencyOutcome({ ...baseRow, status: 'settled' });
  assert.equal(settled.action, 'reject');
  assert.equal(settled.httpStatus, 409);
  assert.equal(settled.code, 'IDEMPOTENCY_CONFLICT');

  // Failed -> 409 conflict
  const failed = resolvePaymentIdempotencyOutcome({ ...baseRow, status: 'failed' });
  assert.equal(failed.action, 'reject');
  assert.equal(failed.httpStatus, 409);
  assert.equal(failed.code, 'IDEMPOTENCY_CONFLICT');

  // Inconsistent records (unknown status / invalid amount / missing reference) -> 409 inconsistent
  const badStatus = resolvePaymentIdempotencyOutcome({ ...baseRow, status: 'corrupted_status' });
  assert.equal(badStatus.action, 'reject');
  assert.equal(badStatus.httpStatus, 409);
  assert.equal(badStatus.code, 'IDEMPOTENCY_RECORD_INCONSISTENT');

  const badAmount = resolvePaymentIdempotencyOutcome({ ...baseRow, amount_minor: '0' });
  assert.equal(badAmount.action, 'reject');
  assert.equal(badAmount.code, 'IDEMPOTENCY_RECORD_INCONSISTENT');

  // Refund resolver: undefined -> 500 fail-closed; valid -> 200 replay
  const missingRefund = resolveRefundIdempotencyOutcome(undefined);
  assert.equal(missingRefund.action, 'reject');
  assert.equal(missingRefund.httpStatus, 500);
  assert.equal(missingRefund.code, 'IDEMPOTENCY_STATE_INCONSISTENT');

  const validRefund = resolveRefundIdempotencyOutcome({
    id: randomUUID(),
    status: 'succeeded',
    provider_refund_id: 'rf_123'
  });
  assert.equal(validRefund.action, 'replay');
  if (validRefund.action === 'replay') {
    assert.equal(validRefund.data.provider_refund_id, 'rf_123');
  }
});

test('WP3.2: HTTP payment initialization handles new key, replay, settled, pending-no-url, failed, concurrent duplicate, missing/inconsistent record, provider failure, and safe retry', async () => {
  const prevEnabled = process.env.PAYMENTS_ENABLED;
  const prevReturnUrl = process.env.BILLING_PAYMENTS_RETURN_URL;
  process.env.PAYMENTS_ENABLED = 'true';
  process.env.BILLING_PAYMENTS_RETURN_URL = 'https://billing.curriculumserver.com.ng/return';

  const pool = new BillingIdempotencyMemoryPool();
  let providerCalls = 0;
  let shouldFailProvider = false;

  const app = createBillingPaymentsApp({
    pool,
    requirePaymentsEnabledFn: () => undefined,
    authorizationMiddleware: createTestAuthorizationMiddleware(),
    initializeProviderPaymentFn: async (_provider, input) => {
      providerCalls += 1;
      if (shouldFailProvider) {
        throw new ProviderIntegrationError('Upstream provider timeout', 'PROVIDER_UNAVAILABLE');
      }
      return {
        authorizationUrl: `https://checkout.paystack.com/${input.reference}`,
        providerTransactionId: `pstk_${providerCalls}`
      };
    }
  });

  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const port = addr.port;
    const basePayload = {
      provider: 'paystack',
      obligationId: OBLIGATION_ID,
      customerEmail: 'parent@testschool.edu.ng'
    };

    // 1. New payment initialization with fresh idempotency key -> 201 created
    const initRes = await postJson(
      port,
      '/api/v1/server/payments/initialize',
      { 'idempotency-key': 'idem-key-new-001' },
      basePayload
    );
    assert.equal(initRes.status, 201);
    assert.equal(initRes.body.success, true);
    assert.equal(providerCalls, 1);

    // 2. Existing pending payment with checkout_url -> 200 idempotent replay (provider NOT called again!)
    const replayRes = await postJson(
      port,
      '/api/v1/server/payments/initialize',
      { 'idempotency-key': 'idem-key-new-001' },
      basePayload
    );
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.body.success, true);
    assert.equal(providerCalls, 1);

    // 3. Existing completed/settled payment -> 409 conflict, never double-charged
    pool.seedTransaction('idem-key-settled-002', {
      id: randomUUID(),
      tenant_id: TENANT_ID,
      invoice_id: randomUUID(),
      provider: 'paystack',
      reference: 'cs_settled_002',
      provider_transaction_id: 'pstk_settled',
      amount_minor: '500000',
      currency: 'NGN',
      status: 'settled',
      checkout_url: 'https://checkout.paystack.com/cs_settled_002',
      invoice_number: 'INV-SETTLED-002'
    });
    const settledRes = await postJson(
      port,
      '/api/v1/server/payments/initialize',
      { 'idempotency-key': 'idem-key-settled-002' },
      basePayload
    );
    assert.equal(settledRes.status, 409);
    assert.equal(settledRes.body.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(providerCalls, 1);

    // 4. Existing pending payment WITHOUT checkout_url (in-progress) -> 409 conflict
    pool.seedTransaction('idem-key-pending-nourl-003', {
      id: randomUUID(),
      tenant_id: TENANT_ID,
      invoice_id: randomUUID(),
      provider: 'paystack',
      reference: 'cs_pending_003',
      provider_transaction_id: null,
      amount_minor: '500000',
      currency: 'NGN',
      status: 'pending',
      checkout_url: null,
      invoice_number: 'INV-PENDING-003'
    });
    const pendingNoUrlRes = await postJson(
      port,
      '/api/v1/server/payments/initialize',
      { 'idempotency-key': 'idem-key-pending-nourl-003' },
      basePayload
    );
    assert.equal(pendingNoUrlRes.status, 409);
    assert.equal(pendingNoUrlRes.body.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(providerCalls, 1);

    // 5. Existing failed payment -> 409 conflict
    pool.seedTransaction('idem-key-failed-004', {
      id: randomUUID(),
      tenant_id: TENANT_ID,
      invoice_id: randomUUID(),
      provider: 'paystack',
      reference: 'cs_failed_004',
      provider_transaction_id: null,
      amount_minor: '500000',
      currency: 'NGN',
      status: 'failed',
      checkout_url: null,
      invoice_number: 'INV-FAILED-004'
    });
    const failedRes = await postJson(
      port,
      '/api/v1/server/payments/initialize',
      { 'idempotency-key': 'idem-key-failed-004' },
      basePayload
    );
    assert.equal(failedRes.status, 409);
    assert.equal(failedRes.body.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(providerCalls, 1);

    // 6. Duplicate concurrent requests with same key: ON CONFLICT DO NOTHING falls back cleanly
    const [concA, concB] = await Promise.all([
      postJson(port, '/api/v1/server/payments/initialize', { 'idempotency-key': 'idem-key-concurrent-005' }, basePayload),
      postJson(port, '/api/v1/server/payments/initialize', { 'idempotency-key': 'idem-key-concurrent-005' }, basePayload)
    ]);
    assert.equal(providerCalls, 2); // Strictly ONE provider initialization for both concurrent calls
    const statuses = [concA.status, concB.status].sort();
    assert.ok(statuses.includes(201));
    assert.ok(statuses.includes(200) || statuses.includes(409));

    // 7. Undefined / missing repository result after ON CONFLICT -> 500 fail-closed (never 200 or TypeError!)
    pool.simulateInsertConflictOnce = true;
    pool.simulateMissingAfterConflict = true;
    const missingRes = await postJson(
      port,
      '/api/v1/server/payments/initialize',
      { 'idempotency-key': 'idem-key-missing-006' },
      basePayload
    );
    pool.simulateMissingAfterConflict = false;
    assert.equal(missingRes.status, 500);
    assert.equal(missingRes.body.code, 'IDEMPOTENCY_STATE_INCONSISTENT');
    assert.equal(providerCalls, 2);

    // 8. Inconsistent stored idempotency record -> 409 IDEMPOTENCY_RECORD_INCONSISTENT
    pool.seedTransaction('idem-key-corrupt-007', {
      id: randomUUID(),
      tenant_id: TENANT_ID,
      invoice_id: randomUUID(),
      provider: 'paystack',
      reference: 'cs_corrupt_007',
      provider_transaction_id: null,
      amount_minor: '500000',
      currency: 'NGN',
      status: 'unknown_corrupt_status',
      checkout_url: 'https://checkout.paystack.com/cs_corrupt_007',
      invoice_number: 'INV-CORRUPT-007'
    });
    const corruptRes = await postJson(
      port,
      '/api/v1/server/payments/initialize',
      { 'idempotency-key': 'idem-key-corrupt-007' },
      basePayload
    );
    assert.equal(corruptRes.status, 409);
    assert.equal(corruptRes.body.code, 'IDEMPOTENCY_RECORD_INCONSISTENT');
    assert.equal(providerCalls, 2);

    // 9. Provider failure marks transaction failed; reusing failed key conflicts (409), safe retry with NEW key succeeds (201)
    shouldFailProvider = true;
    const failInitRes = await postJson(
      port,
      '/api/v1/server/payments/initialize',
      { 'idempotency-key': 'idem-key-prov-fail-008' },
      basePayload
    );
    assert.equal(failInitRes.status, 502);
    assert.equal(failInitRes.body.code, 'PROVIDER_UNAVAILABLE');
    assert.equal(pool.transactionsByKey.get('idem-key-prov-fail-008')?.status, 'failed');

    shouldFailProvider = false;
    const reuseFailedKeyRes = await postJson(
      port,
      '/api/v1/server/payments/initialize',
      { 'idempotency-key': 'idem-key-prov-fail-008' },
      basePayload
    );
    assert.equal(reuseFailedKeyRes.status, 409);
    assert.equal(reuseFailedKeyRes.body.code, 'IDEMPOTENCY_CONFLICT');

    const safeRetryRes = await postJson(
      port,
      '/api/v1/server/payments/initialize',
      { 'idempotency-key': 'idem-key-safe-retry-009' },
      basePayload
    );
    assert.equal(safeRetryRes.status, 201);
    assert.equal(safeRetryRes.body.success, true);

    // Refund idempotency: missing existing refund record fails closed with 500 instead of 200 undefined
    pool.simulateRefundMissingAfterConflict = true;
    const missingRefundRes = await postJson(
      port,
      '/api/v1/server/payments/refunds',
      { 'idempotency-key': 'refund-idem-missing-001' },
      {
        reference: 'cs_settled_002',
        amountMinor: 100000,
        reason: 'Parent overpaid tuition fee'
      }
    );
    pool.simulateRefundMissingAfterConflict = false;
    assert.equal(missingRefundRes.status, 500);
    assert.equal(missingRefundRes.body.code, 'IDEMPOTENCY_STATE_INCONSISTENT');
  } finally {
    server.close();
    if (prevEnabled === undefined) delete process.env.PAYMENTS_ENABLED;
    else process.env.PAYMENTS_ENABLED = prevEnabled;
    if (prevReturnUrl === undefined) delete process.env.BILLING_PAYMENTS_RETURN_URL;
    else process.env.BILLING_PAYMENTS_RETURN_URL = prevReturnUrl;
  }
});

test('WP3-B: deterministic concurrent duplicate payment initialization produces one provider call, 409 while in-flight, orphan invoice cleanup, authoritative record, and 200 replay once checkout URL is stored', async () => {
  const prevEnabled = process.env.PAYMENTS_ENABLED;
  const prevReturnUrl = process.env.BILLING_PAYMENTS_RETURN_URL;
  process.env.PAYMENTS_ENABLED = 'true';
  process.env.BILLING_PAYMENTS_RETURN_URL = 'https://billing.curriculumserver.com.ng/return';

  const pool = new BillingIdempotencyMemoryPool();
  const idempotencyKey = 'idem-key-wp3b-deterministic-001';
  let providerCalls = 0;

  let resolveBothPassedInitialLookup: (() => void) | undefined;
  const bothPassedInitialLookup = new Promise<void>(resolve => {
    resolveBothPassedInitialLookup = resolve;
  });

  let resolveProviderEntered: (() => void) | undefined;
  const providerEntered = new Promise<void>(resolve => {
    resolveProviderEntered = resolve;
  });

  let releaseProviderCall: (() => void) | undefined;
  const providerCanFinish = new Promise<void>(resolve => {
    releaseProviderCall = resolve;
  });

  // Coordinate the exact database race:
  // - Request 1 and Request 2 both observe an empty initial lookup.
  // - Request 1 proceeds first, commits Transaction 1 (invoice + pending payment with checkout_url=NULL), and enters the provider call.
  // - Request 2 then proceeds into INSERT ... ON CONFLICT DO NOTHING, deletes its orphan invoice, re-selects Request 1's pending row, and returns 409.
  pool.onAfterEmptyInitialLookup = async (key, attemptIndex) => {
    if (key !== idempotencyKey) return;
    if (attemptIndex === 1) {
      await bothPassedInitialLookup;
      return;
    }
    if (attemptIndex === 2) {
      resolveBothPassedInitialLookup?.();
      await providerEntered;
    }
  };

  const app = createBillingPaymentsApp({
    pool,
    requirePaymentsEnabledFn: () => undefined,
    authorizationMiddleware: createTestAuthorizationMiddleware(),
    initializeProviderPaymentFn: async (_provider, input) => {
      providerCalls += 1;
      resolveProviderEntered?.();
      await providerCanFinish;
      return {
        authorizationUrl: `https://checkout.paystack.com/${input.reference}`,
        providerTransactionId: `pstk_auth_${providerCalls}`
      };
    }
  });

  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const port = addr.port;
    const basePayload = {
      provider: 'paystack',
      obligationId: OBLIGATION_ID,
      customerEmail: 'bursar@testschool.edu.ng'
    };

    // Launch two truly overlapping requests with the same tenant and idempotency key.
    const request1Promise = postJson(
      port,
      '/api/v1/server/payments/initialize',
      { 'idempotency-key': idempotencyKey },
      basePayload
    );
    const request2Promise = postJson(
      port,
      '/api/v1/server/payments/initialize',
      { 'idempotency-key': idempotencyKey },
      basePayload
    );

    // Wait deterministically until Request 1 is mid-flight at the payment provider.
    await providerEntered;

    // Request 2 hits ON CONFLICT DO NOTHING, cleans up its orphan invoice, and resolves to 409 while Request 1 is still in-flight.
    const request2Res = await request2Promise;
    assert.equal(request2Res.status, 409);
    assert.equal(request2Res.body.success, false);
    assert.equal(request2Res.body.code, 'IDEMPOTENCY_CONFLICT');

    // A third overlapping request arriving directly at the initial SELECT while Request 1 is still in-flight also receives 409.
    const inFlightRetryRes = await postJson(
      port,
      '/api/v1/server/payments/initialize',
      { 'idempotency-key': idempotencyKey },
      basePayload
    );
    assert.equal(inFlightRetryRes.status, 409);
    assert.equal(inFlightRetryRes.body.success, false);
    assert.equal(inFlightRetryRes.body.code, 'IDEMPOTENCY_CONFLICT');

    // Verify strictly one provider call, conflict path executed, orphan invoice deleted, and zero duplicate records remain.
    assert.equal(providerCalls, 1);
    assert.equal(pool.insertConflictCount, 1);
    assert.equal(pool.createdInvoiceIds.length, 2);
    assert.equal(pool.deletedInvoiceIds.length, 1);
    assert.equal(pool.invoices.size, 1);
    assert.equal(pool.transactionsById.size, 1);
    assert.equal(pool.transactionsByKey.size, 1);

    const authoritativeBeforeFinish = pool.transactionsByKey.get(idempotencyKey);
    assert.ok(authoritativeBeforeFinish);
    assert.equal(authoritativeBeforeFinish.status, 'pending');
    assert.equal(authoritativeBeforeFinish.checkout_url, null);
    assert.equal(pool.invoices.has(authoritativeBeforeFinish.invoice_id), true);
    assert.equal(pool.invoices.has(pool.deletedInvoiceIds[0]), false);

    // Release Request 1's provider call so it persists checkout_url and returns 201 Created.
    releaseProviderCall?.();
    const request1Res = await request1Promise;
    assert.equal(request1Res.status, 201);
    assert.equal(request1Res.body.success, true);
    assert.equal(providerCalls, 1);

    const r1Data = request1Res.body.data as Record<string, unknown>;
    assert.equal(r1Data.provider, 'paystack');
    assert.equal(r1Data.reference, authoritativeBeforeFinish.reference);
    assert.equal(r1Data.authorizationUrl, `https://checkout.paystack.com/${authoritativeBeforeFinish.reference}`);
    assert.equal(r1Data.amountMinor, 500000);
    assert.equal(r1Data.currency, 'NGN');
    assert.equal(r1Data.status, 'pending');

    // Once Request 1 stores its checkout URL, a subsequent retry returns 200 with the exact same payment reference and checkout URL.
    const postCheckoutRetryRes = await postJson(
      port,
      '/api/v1/server/payments/initialize',
      { 'idempotency-key': idempotencyKey },
      basePayload
    );
    assert.equal(postCheckoutRetryRes.status, 200);
    assert.equal(postCheckoutRetryRes.body.success, true);
    assert.deepEqual(postCheckoutRetryRes.body.data, request1Res.body.data);

    // Confirm strictly one provider initialization and one authoritative invoice + payment transaction overall.
    assert.equal(providerCalls, 1);
    assert.equal(pool.invoices.size, 1);
    assert.equal(pool.transactionsById.size, 1);
    assert.equal(pool.transactionsByKey.size, 1);
    const authoritativeFinal = pool.transactionsByKey.get(idempotencyKey);
    assert.ok(authoritativeFinal);
    assert.equal(authoritativeFinal.id, authoritativeBeforeFinish.id);
    assert.equal(authoritativeFinal.invoice_id, authoritativeBeforeFinish.invoice_id);
    assert.equal(authoritativeFinal.reference, r1Data.reference);
    assert.equal(authoritativeFinal.checkout_url, r1Data.authorizationUrl);
  } finally {
    releaseProviderCall?.();
    resolveBothPassedInitialLookup?.();
    resolveProviderEntered?.();
    server.close();
    if (prevEnabled === undefined) delete process.env.PAYMENTS_ENABLED;
    else process.env.PAYMENTS_ENABLED = prevEnabled;
    if (prevReturnUrl === undefined) delete process.env.BILLING_PAYMENTS_RETURN_URL;
    else process.env.BILLING_PAYMENTS_RETURN_URL = prevReturnUrl;
  }
});
