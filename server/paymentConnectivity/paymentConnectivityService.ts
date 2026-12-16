import { randomUUID } from 'node:crypto';
import type {
  SchoolPaymentProvider,
  SchoolPaymentProviderProvisioningContract
} from '../../packages/shared-types/src/apiContracts';
import type { DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import type { ProvisioningResult } from '../paymentProviderProvisioning';
import { createSignedProvisioningContract } from './liveProviderAdapters';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDERS = new Set<SchoolPaymentProvider>(['paystack', 'flutterwave', 'opay', 'interswitch', 'bank_transfer']);
const OPERATIONS = new Set(['onboard', 'rotate_credentials', 'health_check', 'suspend', 'revoke'] as const);
const SECRET_VERSION_RE = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/secrets\/curriculum-payment-(?:intake-)?([0-9a-f-]{36})-(paystack|flutterwave|opay|interswitch|bank_transfer)(?:-[0-9a-f]{12})?\/versions\/[1-9][0-9]*$/;

export class PaymentConnectivityError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'PaymentConnectivityError';
  }
}

export interface PaymentProviderAccountRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  provider: SchoolPaymentProvider;
  merchantReference: string;
  accountReference: string;
  subaccountReference?: string | null;
  settlementAccountReference?: string | null;
  settlementAccountVerified: boolean;
  webhookRegistrationReference: string;
  webhookSignatureConfigured: boolean;
  verifiedCapabilities: string[];
  credentialSecretVersion: string;
  accountStatus: 'active' | 'suspended' | 'revoked';
  healthy: boolean;
  lastOperationId: string;
  lastProviderResponseReference: string;
  syncedAt: string;
  updatedAt: string;
}

export interface PaymentProviderOperationRecord {
  tenantId: string;
  operationId: string;
  schoolId: string;
  provider: SchoolPaymentProvider;
  operation: SchoolPaymentProviderProvisioningContract['operation'];
  piamApprovalId: string;
  credentialSecretVersion: string;
  status: 'dispatched' | 'synchronized' | 'failed';
  providerResponseReference?: string | null;
  errorCode?: string | null;
  createdAt: string;
  completedAt?: string | null;
}

export type ProvisioningJobDispatcher = (
  contract: SchoolPaymentProviderProvisioningContract,
  signature: string
) => Promise<{ dispatched: true; executionReference: string; provisioningResult?: ProvisioningResult }>;

function mapAccount(row: Record<string, unknown>): PaymentProviderAccountRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    provider: String(row.provider) as PaymentProviderAccountRecord['provider'],
    merchantReference: String(row.merchant_reference),
    accountReference: String(row.account_reference),
    subaccountReference: row.subaccount_reference != null ? String(row.subaccount_reference) : null,
    settlementAccountReference: row.settlement_account_reference != null ? String(row.settlement_account_reference) : null,
    settlementAccountVerified: Boolean(row.settlement_account_verified),
    webhookRegistrationReference: String(row.webhook_registration_reference),
    webhookSignatureConfigured: Boolean(row.webhook_signature_configured),
    verifiedCapabilities: Array.isArray(row.verified_capabilities) ? (row.verified_capabilities as PaymentProviderAccountRecord['verifiedCapabilities']) : [],
    credentialSecretVersion: String(row.credential_secret_version),
    accountStatus: String(row.account_status) as PaymentProviderAccountRecord['accountStatus'],
    healthy: Boolean(row.healthy),
    lastOperationId: String(row.last_operation_id),
    lastProviderResponseReference: String(row.last_provider_response_reference),
    syncedAt: new Date(String(row.synced_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

function mapOperation(row: Record<string, unknown>): PaymentProviderOperationRecord {
  return {
    tenantId: String(row.tenant_id),
    operationId: String(row.operation_id),
    schoolId: String(row.school_id),
    provider: String(row.provider) as PaymentProviderOperationRecord['provider'],
    operation: String(row.operation) as PaymentProviderOperationRecord['operation'],
    piamApprovalId: String(row.piam_approval_id),
    credentialSecretVersion: String(row.credential_secret_version),
    status: String(row.status) as PaymentProviderOperationRecord['status'],
    providerResponseReference: row.provider_response_reference != null ? String(row.provider_response_reference) : null,
    errorCode: row.error_code != null ? String(row.error_code) : null,
    createdAt: new Date(String(row.created_at)).toISOString(),
    completedAt: row.completed_at ? new Date(String(row.completed_at)).toISOString() : null
  };
}

export class PaymentConnectivityService {
  constructor(
    private readonly pool: DatabasePool,
    private readonly options?: {
      contractSigningKey?: string;
      dispatcher?: ProvisioningJobDispatcher;
    }
  ) {}

  async listProviderAccounts(
    principal: VerifiedTenantPrincipal,
    schoolId?: string
  ): Promise<PaymentProviderAccountRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = schoolId && UUID_RE.test(schoolId)
        ? await client.query(
            `SELECT * FROM billing.payment_provider_accounts
             WHERE tenant_id = $1 AND school_id = $2
             ORDER BY provider ASC`,
            [principal.tenantId, schoolId]
          )
        : await client.query(
            `SELECT * FROM billing.payment_provider_accounts
             WHERE tenant_id = $1 ORDER BY synced_at DESC`,
            [principal.tenantId]
          );
      return res.rows.map(mapAccount);
    });
  }

  async listProvisioningOperations(
    principal: VerifiedTenantPrincipal,
    schoolId?: string
  ): Promise<PaymentProviderOperationRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = schoolId && UUID_RE.test(schoolId)
        ? await client.query(
            `SELECT * FROM billing.payment_provider_provisioning_ops
             WHERE tenant_id = $1 AND school_id = $2
             ORDER BY created_at DESC LIMIT 100`,
            [principal.tenantId, schoolId]
          )
        : await client.query(
            `SELECT * FROM billing.payment_provider_provisioning_ops
             WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 100`,
            [principal.tenantId]
          );
      return res.rows.map(mapOperation);
    });
  }

  async dispatchProvisioningOperation(
    principal: VerifiedTenantPrincipal,
    input: {
      schoolId: string;
      provider: SchoolPaymentProvider;
      operation: SchoolPaymentProviderProvisioningContract['operation'];
      idempotencyKey: string;
      credentialSecretVersion: string;
      approval: {
        piamApprovalId: string;
        approverIdentity: string;
        approvedAt: string;
        expiresAt: string;
        status: 'approved';
      };
      configuration: {
        merchantName: string;
        merchantEmail: string;
        webhookUrl: string;
        requestedCapabilities: string[];
        providerAccountReference?: string;
        settlementAccountReference?: string;
      };
    }
  ): Promise<{
    operation: PaymentProviderOperationRecord;
    contractSignature: string;
    executionReference: string;
  }> {
    if (!UUID_RE.test(input.schoolId)) {
      throw new PaymentConnectivityError('INVALID_SCHOOL_ID', 'Valid schoolId UUID is required.', 400);
    }
    if (!PROVIDERS.has(input.provider)) {
      throw new PaymentConnectivityError('INVALID_PROVIDER', 'Unsupported payment provider.', 400);
    }
    if (!OPERATIONS.has(input.operation)) {
      throw new PaymentConnectivityError('INVALID_OPERATION', 'Unsupported payment provider operation.', 400);
    }
    if (!input.idempotencyKey || input.idempotencyKey.trim().length < 8) {
      throw new PaymentConnectivityError('IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey (>= 8 chars) is required.', 400);
    }
    if (!input.approval || input.approval.status !== 'approved' ||
        !input.approval.piamApprovalId?.trim() || !input.approval.approverIdentity?.trim()) {
      throw new PaymentConnectivityError('PIAM_APPROVAL_REQUIRED', 'Verified PIAM human approval is required for payment provider operations.', 403);
    }

    const now = Date.now();
    const approvedAtMs = Date.parse(input.approval.approvedAt);
    const expiresAtMs = Date.parse(input.approval.expiresAt);
    if (!Number.isFinite(approvedAtMs) || !Number.isFinite(expiresAtMs) ||
        approvedAtMs > now || expiresAtMs <= now || expiresAtMs <= approvedAtMs) {
      throw new PaymentConnectivityError('PIAM_APPROVAL_EXPIRED', 'PIAM approval window is invalid or expired.', 403);
    }

    const secretMatch = SECRET_VERSION_RE.exec(input.credentialSecretVersion);
    if (!secretMatch) {
      throw new PaymentConnectivityError(
        'INVALID_CREDENTIAL_SECRET_REFERENCE',
        'credentialSecretVersion must be a valid tenant-scoped Google Secret Manager version reference.',
        400
      );
    }
    if (secretMatch[1].toLowerCase() !== principal.tenantId.toLowerCase() || secretMatch[2] !== input.provider) {
      throw new PaymentConnectivityError(
        'CROSS_TENANT_CREDENTIAL_REFERENCE',
        'Secret Manager reference tenant or provider does not match the verified principal.',
        403
      );
    }

    let webhookUrl: URL;
    try {
      webhookUrl = new URL(input.configuration.webhookUrl);
    } catch {
      throw new PaymentConnectivityError('INVALID_WEBHOOK_URL', 'A valid HTTPS webhookUrl is required.', 400);
    }
    if (webhookUrl.protocol !== 'https:') {
      throw new PaymentConnectivityError('INVALID_WEBHOOK_URL', 'webhookUrl must use HTTPS.', 400);
    }

    const signingKey = this.options?.contractSigningKey ?? process.env.PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY ?? '';
    if (signingKey.length < 32) {
      throw new PaymentConnectivityError(
        'PROVISIONING_SIGNING_KEY_UNAVAILABLE',
        'PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY is not configured; cannot dispatch payment provider provisioning.',
        503
      );
    }

    const operationId = `payop-${randomUUID()}`;
    const contract: SchoolPaymentProviderProvisioningContract = {
      schemaVersion: 1,
      operationId,
      idempotencyKey: input.idempotencyKey.trim(),
      tenantId: principal.tenantId,
      schoolId: input.schoolId,
      provider: input.provider,
      operation: input.operation,
      credentialSecretVersion: input.credentialSecretVersion,
      approval: {
        piamApprovalId: input.approval.piamApprovalId.trim(),
        approverIdentity: input.approval.approverIdentity.trim(),
        approvedAt: input.approval.approvedAt,
        expiresAt: input.approval.expiresAt,
        status: 'approved'
      },
      configuration: {
        merchantName: input.configuration.merchantName.trim(),
        merchantEmail: input.configuration.merchantEmail.trim(),
        webhookUrl: webhookUrl.toString(),
        requestedCapabilities: input.configuration.requestedCapabilities,
        providerAccountReference: input.configuration.providerAccountReference,
        settlementAccountReference: input.configuration.settlementAccountReference
      }
    };

    const contractSignature = createSignedProvisioningContract(contract, signingKey);

    const dispatcher = this.options?.dispatcher;
    if (!dispatcher && !process.env.PAYMENT_PROVIDER_PROVISIONER_JOB_NAME?.trim()) {
      throw new PaymentConnectivityError(
        'PROVISIONER_JOB_NOT_CONFIGURED',
        'PAYMENT_PROVIDER_PROVISIONER_JOB_NAME is not configured; live Cloud Run Job dispatch is unavailable.',
        503
      );
    }

    const opRecord = await withTenantTransaction(this.pool, principal, async client => {
      const inserted = await client.query(
        `INSERT INTO billing.payment_provider_provisioning_ops (
           tenant_id, operation_id, school_id, provider, operation,
           piam_approval_id, credential_secret_version, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'dispatched')
         RETURNING *`,
        [
          principal.tenantId,
          operationId,
          input.schoolId,
          input.provider,
          input.operation,
          contract.approval.piamApprovalId,
          contract.credentialSecretVersion
        ]
      );
      return mapOperation(inserted.rows[0]);
    });

    if (dispatcher) {
      try {
        const dispatchResult = await dispatcher(contract, contractSignature);
        if (dispatchResult.provisioningResult) {
          const updated = await withTenantTransaction(this.pool, principal, async client => {
            const res = await client.query(
              `UPDATE billing.payment_provider_provisioning_ops
               SET status = 'synchronized',
                   provider_response_reference = $3,
                   completed_at = now()
               WHERE tenant_id = $1 AND operation_id = $2
               RETURNING *`,
              [
                principal.tenantId,
                operationId,
                dispatchResult.provisioningResult!.providerAccount.providerResponseReference
              ]
            );
            return mapOperation(res.rows[0]);
          });
          return {
            operation: updated,
            contractSignature,
            executionReference: dispatchResult.executionReference
          };
        }
        return {
          operation: opRecord,
          contractSignature,
          executionReference: dispatchResult.executionReference
        };
      } catch (err) {
        const errorCode = err instanceof Error ? err.message : 'DISPATCH_FAILED';
        await withTenantTransaction(this.pool, principal, async client => {
          await client.query(
            `UPDATE billing.payment_provider_provisioning_ops
             SET status = 'failed', error_code = $3, completed_at = now()
             WHERE tenant_id = $1 AND operation_id = $2`,
            [principal.tenantId, operationId, errorCode.slice(0, 120)]
          );
        });
        throw new PaymentConnectivityError('PROVISIONING_DISPATCH_FAILED', errorCode, 502);
      }
    }

    return {
      operation: opRecord,
      contractSignature,
      executionReference: `cloud-run-job:${process.env.PAYMENT_PROVIDER_PROVISIONER_JOB_NAME}:${operationId}`
    };
  }
}
