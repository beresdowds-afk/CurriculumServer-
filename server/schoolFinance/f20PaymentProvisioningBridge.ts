import { randomUUID } from 'node:crypto';
import type { DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';
import type {
  ProvisionSchoolPaymentRuntimeJobContract,
  SchoolPaymentProvisioningOperationResult
} from '../../packages/shared-types/src/schoolPaymentProvisioning';
import {
  SchoolInstancePaymentProvisioningService,
  type ProvisioningCallerContext
} from '../schoolPaymentProvisioning/schoolInstancePaymentProvisioningService';

export const F20_SUPPORTED_SCHOOL_PAYMENT_PROVIDERS: readonly SchoolPaymentProvider[] = [
  'paystack',
  'flutterwave',
  'opay',
  'interswitch'
] as const;

const RAW_SECRET_KEY_PATTERN =
  /(secret_key|secretkey|private_key|privatekey|api_secret|webhook_secret|encryption_key|sk_live_|sk_test_|flwseck)/i;

export class F20PaymentBridgeError extends Error {
  constructor(
    public readonly code:
      | 'VALIDATION_ERROR'
      | 'RAW_SECRET_PROHIBITED'
      | 'PLATFORM_BILLING_SEPARATION_VIOLATION'
      | 'TEMPLATE_MANIFEST_DIRECT_APPLY_PROHIBITED'
      | 'RUNTIME_NOT_VERIFIED'
      | 'FORBIDDEN',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'F20PaymentBridgeError';
  }
}

export interface F20PaymentProvisioningBridgeRequest {
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  schoolSlug: string;
  onlinePaymentsEnabled: boolean;
  requestedProviders: SchoolPaymentProvider[];
  projectId?: string;
  region?: string;
  deploymentEnvironment?: 'production' | 'staging';
  providerEnvironment?: 'live' | 'sandbox';
  runtimeServiceAccountEmail?: string;
  runtimeImageDigest?: string;
  scmeOwnershipRef?: string;
  scmePolicyRef?: string;
  billingGateSatisfied?: boolean;
  callerServiceAccount?: string;
  correlationId?: string;
  idempotencyKey?: string;
  /** Optional explicit guard if caller attempts to pass template-only manifest directly */
  rawManifestPath?: string;
  /** Optional target service guard preventing central provisioner / platform billing conflation */
  targetServiceName?: string;
  /** Optional settings payload scanned recursively to enforce zero raw PSP secrets */
  settingsSnapshot?: Record<string, unknown>;
}

export interface F20PaymentRuntimeVerificationReport {
  featureId: 'school_finance';
  featureCode: 'F20';
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  onlinePaymentsEnabled: boolean;
  status: 'optional_manual_only' | 'provisioned_active' | 'pending_provisioning' | 'failed_closed';
  readyForOnlineCheckout: boolean;
  readyForCoreSchoolFinance: boolean;
  scmePolicySynchronized: boolean;
  runtimeJobStatus: string | null;
  runtimeHealthVerified: boolean;
  enabledProviders: string[];
  platformBillingIsolated: true;
  centralProvisionerExcluded: true;
  blockingReasons: string[];
  provisioningResult?: SchoolPaymentProvisioningOperationResult;
  checkedAt: string;
}

/**
 * Recursively rejects any raw PSP secret keys or credentials embedded in
 * F20 application/provisioning payloads. SCME + Secret Manager remain the
 * sole authority for school PSP secret material.
 */
export function assertNoRawPaymentSecrets(payload: unknown, path = 'root'): void {
  if (!payload || typeof payload !== 'object') return;
  if (Array.isArray(payload)) {
    payload.forEach((item, idx) => assertNoRawPaymentSecrets(item, `${path}[${idx}]`));
    return;
  }
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (RAW_SECRET_KEY_PATTERN.test(key)) {
      throw new F20PaymentBridgeError(
        'RAW_SECRET_PROHIBITED',
        `Raw payment credential field '${path}.${key}' is strictly prohibited in F20 configuration/provisioning payloads. School PSP secrets must be stored exclusively through SCME & Secret Manager.`,
        400
      );
    }
    if (typeof value === 'string' && /^(sk_live_|sk_test_|FLWSECK-|FLWSECK_TEST-)/i.test(value.trim())) {
      throw new F20PaymentBridgeError(
        'RAW_SECRET_PROHIBITED',
        `Raw payment secret token detected at '${path}.${key}'. School PSP secrets must never appear in F20 configuration payloads.`,
        400
      );
    }
    if (value && typeof value === 'object') {
      assertNoRawPaymentSecrets(value, `${path}.${key}`);
    }
  }
}

/**
 * Guards against direct application of the template-only runtime job manifest
 * or accidental conflation with central platform billing (`billing.*`) /
 * `curriculum-payment-provider-provisioner`.
 */
export function assertSchoolPaymentIsolationBoundaries(input: {
  rawManifestPath?: string;
  targetServiceName?: string;
}): void {
  if (input.rawManifestPath && /school-payment-provider-runtime-job\.yaml/i.test(input.rawManifestPath)) {
    throw new F20PaymentBridgeError(
      'TEMPLATE_MANIFEST_DIRECT_APPLY_PROHIBITED',
      'Direct deployment of template-only manifest deploy/cloud-run/school-payment-provider-runtime-job.yaml is prohibited. Use SchoolInstancePaymentProvisioningService to generate tenant-bound runtime parameters.',
      400
    );
  }
  if (
    input.targetServiceName &&
    (/curriculum-payment-provider-provisioner/i.test(input.targetServiceName) ||
      /^billing\./i.test(input.targetServiceName))
  ) {
    throw new F20PaymentBridgeError(
      'PLATFORM_BILLING_SEPARATION_VIOLATION',
      `Target '${input.targetServiceName}' belongs to Curriculum Server platform billing / central provisioner and must never be invoked for F20 school-instance payment operations.`,
      403
    );
  }
}

/**
 * Connects canonical F20 (`school_finance`) provisioning and readiness checks
 * with `SchoolInstancePaymentProvisioningService`, SCME credential governance,
 * and PostgreSQL per-school runtime status records.
 */
export class F20PaymentProvisioningBridge {
  constructor(
    private readonly pool?: DatabasePool,
    private readonly provisioningService?: Pick<SchoolInstancePaymentProvisioningService, 'provisionJob'>
  ) {}

  async provisionAndVerifyForSchool(
    principal: VerifiedTenantPrincipal,
    request: F20PaymentProvisioningBridgeRequest
  ): Promise<F20PaymentRuntimeVerificationReport> {
    if (principal.tenantId !== request.tenantId) {
      throw new F20PaymentBridgeError(
        'FORBIDDEN',
        'Cross-tenant F20 payment provisioning request denied.',
        403
      );
    }

    assertNoRawPaymentSecrets(request.settingsSnapshot ?? {});
    assertSchoolPaymentIsolationBoundaries({
      rawManifestPath: request.rawManifestPath,
      targetServiceName: request.targetServiceName
    });

    const checkedAt = new Date().toISOString();

    if (!request.onlinePaymentsEnabled) {
      return {
        featureId: 'school_finance',
        featureCode: 'F20',
        tenantId: request.tenantId,
        schoolId: request.schoolId,
        schoolInstanceId: request.schoolInstanceId,
        onlinePaymentsEnabled: false,
        status: 'optional_manual_only',
        readyForOnlineCheckout: false,
        readyForCoreSchoolFinance: true,
        scmePolicySynchronized: false,
        runtimeJobStatus: 'not_requested',
        runtimeHealthVerified: false,
        enabledProviders: [],
        platformBillingIsolated: true,
        centralProvisionerExcluded: true,
        blockingReasons: [],
        checkedAt
      };
    }

    const validProviders = request.requestedProviders.filter(p =>
      (F20_SUPPORTED_SCHOOL_PAYMENT_PROVIDERS as readonly string[]).includes(p)
    );
    if (validProviders.length === 0) {
      return {
        featureId: 'school_finance',
        featureCode: 'F20',
        tenantId: request.tenantId,
        schoolId: request.schoolId,
        schoolInstanceId: request.schoolInstanceId,
        onlinePaymentsEnabled: true,
        status: 'failed_closed',
        readyForOnlineCheckout: false,
        readyForCoreSchoolFinance: true,
        scmePolicySynchronized: false,
        runtimeJobStatus: 'unconfigured',
        runtimeHealthVerified: false,
        enabledProviders: [],
        platformBillingIsolated: true,
        centralProvisionerExcluded: true,
        blockingReasons: [
          'At least one supported school payment provider (paystack, flutterwave, opay, interswitch) must be requested when onlinePaymentsEnabled=true.'
        ],
        checkedAt
      };
    }

    if (this.provisioningService) {
      const correlationId = request.correlationId || `f20-prov-${randomUUID()}`;
      const contract: ProvisionSchoolPaymentRuntimeJobContract = {
        schemaVersion: 1,
        action: 'provision_job',
        operationId: `f20-op-${randomUUID()}`,
        idempotencyKey: request.idempotencyKey || `f20-idem-${request.schoolInstanceId}-${request.providerEnvironment || 'sandbox'}`,
        correlationId,
        tenantId: request.tenantId,
        schoolId: request.schoolId,
        schoolInstanceId: request.schoolInstanceId,
        schoolSlug: request.schoolSlug,
        projectId: request.projectId || 'curious-subject-477114-e4',
        region: request.region || 'europe-west1',
        deploymentEnvironment: request.deploymentEnvironment || 'staging',
        providerEnvironment: request.providerEnvironment || 'sandbox',
        requestedFeature: 'school_finance',
        requestedCapability: 'school_payment_provider_management',
        featureVersion: '2.1.0',
        billingGateSatisfied: request.billingGateSatisfied ?? true,
        scmeOwnershipRef: request.scmeOwnershipRef || `scme:owner:${request.tenantId}:${request.schoolInstanceId}`,
        scmePolicyRef: request.scmePolicyRef || `scme:policy:${request.tenantId}:${request.schoolInstanceId}`,
        runtimeServiceAccountEmail:
          request.runtimeServiceAccountEmail ||
          `sppr-${request.schoolSlug.slice(0, 18)}@curious-subject-477114-e4.iam.gserviceaccount.com`,
        runtimeImageDigest:
          request.runtimeImageDigest ||
          'europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-platform/school-payment-provider-runtime@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        allowedProviders: validProviders,
        allowedOperations: ['verify_transaction', 'sync_payment_status', 'verify_settlement', 'reconcile_transactions', 'provider_health_check'],
        requestedBy: principal.userId || principal.email || 'school_admin'
      };

      const caller: ProvisioningCallerContext = {
        callerServiceAccount:
          request.callerServiceAccount ||
          'provisioning-orchestrator@curious-subject-477114-e4.iam.gserviceaccount.com',
        correlationId
      };

      const provResult = await this.provisioningService.provisionJob(contract, caller);
      const isActive = provResult.record.jobLifecycleStatus === 'active';
      const scmeSync = Boolean(provResult.scmeSynchronized && provResult.record.scmeBindingId);
      const healthVerified = isActive && scmeSync && provResult.record.featureInstallationState === 'active';

      const blockingReasons: string[] = [];
      if (!scmeSync) blockingReasons.push('SCME policy/binding synchronization did not complete.');
      if (!isActive) {
        blockingReasons.push(
          `School payment runtime lifecycle status is '${provResult.record.jobLifecycleStatus}' (expected 'active').`
        );
      }
      if (!healthVerified) blockingReasons.push('Per-school payment runtime activation verification did not pass.');

      return {
        featureId: 'school_finance',
        featureCode: 'F20',
        tenantId: request.tenantId,
        schoolId: request.schoolId,
        schoolInstanceId: request.schoolInstanceId,
        onlinePaymentsEnabled: true,
        status: blockingReasons.length === 0 ? 'provisioned_active' : 'failed_closed',
        readyForOnlineCheckout: blockingReasons.length === 0,
        readyForCoreSchoolFinance: true,
        scmePolicySynchronized: scmeSync,
        runtimeJobStatus: provResult.record.jobLifecycleStatus,
        runtimeHealthVerified: healthVerified,
        enabledProviders: [...provResult.record.allowedProviders],
        platformBillingIsolated: true,
        centralProvisionerExcluded: true,
        blockingReasons,
        provisioningResult: provResult,
        checkedAt
      };
    }

    return this.inspectPersistedRuntimeStatus(principal, {
      schoolId: request.schoolId,
      schoolInstanceId: request.schoolInstanceId,
      onlinePaymentsEnabled: true
    });
  }

  async inspectPersistedRuntimeStatus(
    principal: VerifiedTenantPrincipal,
    input: {
      schoolId: string;
      schoolInstanceId: string;
      onlinePaymentsEnabled: boolean;
    }
  ): Promise<F20PaymentRuntimeVerificationReport> {
    const checkedAt = new Date().toISOString();

    if (!input.onlinePaymentsEnabled) {
      return {
        featureId: 'school_finance',
        featureCode: 'F20',
        tenantId: principal.tenantId,
        schoolId: input.schoolId,
        schoolInstanceId: input.schoolInstanceId,
        onlinePaymentsEnabled: false,
        status: 'optional_manual_only',
        readyForOnlineCheckout: false,
        readyForCoreSchoolFinance: true,
        scmePolicySynchronized: false,
        runtimeJobStatus: 'not_requested',
        runtimeHealthVerified: false,
        enabledProviders: [],
        platformBillingIsolated: true,
        centralProvisionerExcluded: true,
        blockingReasons: [],
        checkedAt
      };
    }

    if (!this.pool) {
      return {
        featureId: 'school_finance',
        featureCode: 'F20',
        tenantId: principal.tenantId,
        schoolId: input.schoolId,
        schoolInstanceId: input.schoolInstanceId,
        onlinePaymentsEnabled: true,
        status: 'pending_provisioning',
        readyForOnlineCheckout: false,
        readyForCoreSchoolFinance: true,
        scmePolicySynchronized: false,
        runtimeJobStatus: 'unverified_no_database',
        runtimeHealthVerified: false,
        enabledProviders: [],
        platformBillingIsolated: true,
        centralProvisionerExcluded: true,
        blockingReasons: [
          'Cannot verify per-school payment runtime status without PostgreSQL connectivity; online checkout fails closed (env var presence alone never grants readiness).'
        ],
        checkedAt
      };
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<{
        job_lifecycle_status: string;
        feature_installation_state: string;
        scme_binding_id: string | null;
        allowed_providers: string[] | null;
      }>(
        `SELECT job_lifecycle_status, feature_installation_state, scme_binding_id, allowed_providers
         FROM school_finance.payment_runtime_provisioning
         WHERE tenant_id = $1 AND school_id = $2 AND school_instance_id = $3
         ORDER BY updated_at DESC
         LIMIT 1`,
        [principal.tenantId, input.schoolId, input.schoolInstanceId]
      );

      const row = res.rows[0];
      if (!row) {
        return {
          featureId: 'school_finance' as const,
          featureCode: 'F20' as const,
          tenantId: principal.tenantId,
          schoolId: input.schoolId,
          schoolInstanceId: input.schoolInstanceId,
          onlinePaymentsEnabled: true,
          status: 'pending_provisioning' as const,
          readyForOnlineCheckout: false,
          readyForCoreSchoolFinance: true,
          scmePolicySynchronized: false,
          runtimeJobStatus: 'not_provisioned',
          runtimeHealthVerified: false,
          enabledProviders: [],
          platformBillingIsolated: true as const,
          centralProvisionerExcluded: true as const,
          blockingReasons: [
            'Per-school payment runtime job has not been provisioned via SchoolInstancePaymentProvisioningService; online checkout fails closed.'
          ],
          checkedAt
        };
      }

      const isActive = row.job_lifecycle_status === 'active';
      const scmeSync = Boolean(row.scme_binding_id && row.scme_binding_id.trim());
      const healthVerified = isActive && scmeSync && row.feature_installation_state === 'active';
      const blockingReasons: string[] = [];
      if (!isActive) blockingReasons.push(`Payment runtime lifecycle is '${row.job_lifecycle_status}' (must be 'active').`);
      if (!scmeSync) blockingReasons.push('SCME binding has not been synchronized.');
      if (!healthVerified) {
        blockingReasons.push(
          `Payment runtime installation state is '${row.feature_installation_state || 'unverified'}' (must be 'active').`
        );
      }

      return {
        featureId: 'school_finance' as const,
        featureCode: 'F20' as const,
        tenantId: principal.tenantId,
        schoolId: input.schoolId,
        schoolInstanceId: input.schoolInstanceId,
        onlinePaymentsEnabled: true,
        status: blockingReasons.length === 0 ? ('provisioned_active' as const) : ('failed_closed' as const),
        readyForOnlineCheckout: blockingReasons.length === 0,
        readyForCoreSchoolFinance: true,
        scmePolicySynchronized: scmeSync,
        runtimeJobStatus: row.job_lifecycle_status,
        runtimeHealthVerified: healthVerified,
        enabledProviders: Array.isArray(row.allowed_providers) ? row.allowed_providers : [],
        platformBillingIsolated: true as const,
        centralProvisionerExcluded: true as const,
        blockingReasons,
        checkedAt
      };
    });
  }
}
