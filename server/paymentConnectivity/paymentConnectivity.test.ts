import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  createLivePaymentProviderAdapters,
  createSignedProvisioningContract,
  LivePaymentProviderAdapterError
} from './liveProviderAdapters';
import {
  PaymentConnectivityError,
  PaymentConnectivityService
} from './paymentConnectivityService';
import { PaymentProviderProvisioningService } from '../paymentProviderProvisioning';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import type { DatabasePool } from '../db/postgres';
import type { SchoolPaymentProviderProvisioningContract } from '../../packages/shared-types/src/apiContracts';

process.env.CONTROL_PLANE_SECRET = 'test_control_plane_secret_payment_connectivity_32bytes!';
const SIGNING_KEY = 'payment_provider_contract_signing_key_minimum_32_characters!';

function makePrincipal(tenantId = randomUUID(), userId = randomUUID()) {
  const now = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId,
      appId: 'app_curriculum_server',
      schoolName: 'Payment Test School',
      subscriptionTier: 'enterprise',
      status: 'ACTIVE',
      databaseName: 'db',
      storageNamespace: `tenants/${tenantId}`,
      issuer: 'CurriculumServer-ControlPlane',
      audience: tenantId,
      role: 'tenant_admin',
      userId,
      email: 'admin@school.edu.ng',
      issuedAt: now,
      expiresAt: now + 300,
      tokenSignature: 'sig',
      permissions: ['payment_connectivity.read', 'payment_connectivity.provision', 'payment_connectivity.manage']
    }
  });
}

function createMockPaymentPool(): DatabasePool {
  const ops = new Map<string, Record<string, unknown>>();
  const client = {
    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK' || s.startsWith('SELECT set_config')) {
        return { rows: [], rowCount: 0 };
      }
      if (s.startsWith('INSERT INTO billing.payment_provider_provisioning_ops')) {
        const row = {
          tenant_id: params[0],
          operation_id: params[1],
          school_id: params[2],
          provider: params[3],
          operation: params[4],
          piam_approval_id: params[5],
          credential_secret_version: params[6],
          status: 'dispatched',
          provider_response_reference: null,
          error_code: null,
          created_at: new Date().toISOString(),
          completed_at: null
        };
        ops.set(`${row.tenant_id}:${row.operation_id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('UPDATE billing.payment_provider_provisioning_ops') && s.includes("status = 'synchronized'")) {
        const row = ops.get(`${params[0]}:${params[1]}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.status = 'synchronized';
        row.provider_response_reference = params[2];
        row.completed_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM billing.payment_provider_provisioning_ops')) {
        const rows = [...ops.values()].filter(r => r.tenant_id === params[0]);
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {}
  };
  return {
    connect: async () => client,
    query: client.query,
    end: async () => {}
  } as unknown as DatabasePool;
}

test('live payment provider adapters fail closed on missing credentials and parse verifiable provider responses with zero synthetic refs', async () => {
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const baseContract: SchoolPaymentProviderProvisioningContract = {
    schemaVersion: 1,
    operationId: 'payop-001',
    idempotencyKey: 'idem-pay-001',
    tenantId,
    schoolId,
    provider: 'paystack',
    operation: 'onboard',
    credentialSecretVersion: `projects/curriculum-prod/secrets/curriculum-payment-intake-${tenantId}-paystack/versions/1`,
    approval: {
      piamApprovalId: 'piam-appr-123',
      approverIdentity: 'proprietor@school.edu.ng',
      approvedAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      status: 'approved'
    },
    configuration: {
      merchantName: 'Apex College',
      merchantEmail: 'bursar@apex.edu.ng',
      webhookUrl: 'https://billing.curriculumserver.ng/api/v1/server/payments/webhook/paystack',
      requestedCapabilities: ['collections', 'subaccounts'],
      providerAccountReference: 'ACCT_test123',
      settlementAccountReference: '0123456789'
    }
  };

  // Missing credentials fail closed
  const unconfiguredAdapters = createLivePaymentProviderAdapters(async () => new Response('{}', { status: 401 }));
  await assert.rejects(
    () => unconfiguredAdapters.paystack.provision(baseContract, {}),
    (err: unknown) => err instanceof LivePaymentProviderAdapterError && err.code.startsWith('MISSING_PROVIDER_CREDENTIAL')
  );

  // Valid mocked Paystack API response returns verified evidence via PaymentProviderProvisioningService
  const mockFetch = async () =>
    new Response(
      JSON.stringify({
        status: true,
        message: 'Subaccount retrieved',
        data: {
          id: 991234,
          integration: 'INT_8842',
          subaccount_code: 'ACCT_test123',
          settlement_bank: '0123456789',
          is_verified: true
        }
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  const syncedPayloads: Record<string, unknown>[] = [];
  const service = new PaymentProviderProvisioningService(
    createLivePaymentProviderAdapters(mockFetch as typeof fetch),
    {
      readSecretVersion: async () => JSON.stringify({
        secretKey: 'sk_test_mock_only_never_real',
        webhookSecret: 'whsec_test_mock_only',
        webhookRegistrationReference: 'wh_reg_9912'
      }),
      addSecretVersion: async (secretName) => `${secretName}/versions/2`
    },
    {
      synchronizeProviderAccount: async payload => {
        syncedPayloads.push(payload);
      }
    },
    SIGNING_KEY
  );

  const signature = createSignedProvisioningContract(baseContract, SIGNING_KEY);
  const result = await service.execute(baseContract, signature);
  assert.equal(result.providerAccount.accountStatus, 'active');
  assert.equal(result.providerAccount.accountReference, 'ACCT_test123');
  assert.equal(syncedPayloads.length, 1);
  assert.equal(syncedPayloads[0].operationId, 'payop-001');
});

test('PaymentConnectivityService enforces PIAM approval, tenant-scoped Secret Manager references, and signed CIPA contract dispatch', async () => {
  const pool = createMockPaymentPool();
  const tenantA = makePrincipal();
  const tenantB = makePrincipal();
  const schoolId = randomUUID();

  const service = new PaymentConnectivityService(pool, {
    contractSigningKey: SIGNING_KEY,
    dispatcher: async (contract) => ({
      dispatched: true,
      executionReference: `job-exec-${contract.operationId}`
    })
  });

  // Cross-tenant Secret Manager reference rejected 403
  await assert.rejects(
    () => service.dispatchProvisioningOperation(tenantA, {
      schoolId,
      provider: 'paystack',
      operation: 'onboard',
      idempotencyKey: 'idem-cross-tenant-1',
      credentialSecretVersion: `projects/curriculum-prod/secrets/curriculum-payment-intake-${tenantB.tenantId}-paystack/versions/1`,
      approval: {
        piamApprovalId: 'piam-1',
        approverIdentity: 'admin@school.edu.ng',
        approvedAt: new Date(Date.now() - 10_000).toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        status: 'approved'
      },
      configuration: {
        merchantName: 'Apex College',
        merchantEmail: 'bursar@apex.edu.ng',
        webhookUrl: 'https://billing.curriculumserver.ng/api/v1/server/payments/webhook/paystack',
        requestedCapabilities: ['collections']
      }
    }),
    (err: unknown) => err instanceof PaymentConnectivityError && err.code === 'CROSS_TENANT_CREDENTIAL_REFERENCE'
  );

  // Valid PIAM-approved dispatch succeeds with signed contract
  const dispatched = await service.dispatchProvisioningOperation(tenantA, {
    schoolId,
    provider: 'bank_transfer',
    operation: 'onboard',
    idempotencyKey: 'idem-valid-bank-1',
    credentialSecretVersion: `projects/curriculum-prod/secrets/curriculum-payment-intake-${tenantA.tenantId}-bank_transfer/versions/1`,
    approval: {
      piamApprovalId: 'piam-approved-99',
      approverIdentity: 'proprietor@apex.edu.ng',
      approvedAt: new Date(Date.now() - 10_000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      status: 'approved'
    },
    configuration: {
      merchantName: 'Apex College',
      merchantEmail: 'bursar@apex.edu.ng',
      webhookUrl: 'https://billing.curriculumserver.ng/api/v1/server/payments/webhook/bank_transfer',
      requestedCapabilities: ['collections']
    }
  });
  assert.equal(dispatched.operation.status, 'dispatched');
  assert.match(dispatched.contractSignature, /^[0-9a-f]{64}$/);
});
