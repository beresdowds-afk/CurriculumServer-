/**
 * CS-SCME — Environment-Driven Platform Configuration.
 *
 * Security Invariant (Stage 6 Phase C):
 *  - ZERO hardcoded GCP project IDs, project numbers, service-account emails,
 *    secret names, or Cloud KMS key identifiers.
 *  - All cloud resource identifiers are resolved strictly from environment variables
 *    and fail closed when required cloud integration configuration is absent.
 */

import type { ScmeEnvironment } from './scmeTypes';

export const SCME_SERVICE_NAME = 'curriculum-scme';
export const SCME_API_PREFIX = '/api/v1/scme';

export interface ScmeRuntimeConfig {
  serviceName: string;
  gcpProjectId: string | null;
  gcpProjectNumber: string | null;
  gcpRegion: string | null;
  runtimeServiceAccount: string | null;
  environment: ScmeEnvironment;
  serviceAudience: string | null;
  secretNamePrefix: string;
  kmsKeyResource: string | null;
  kmsEnabled: boolean;
  auditSigningKeyVersion: string | null;
  secretManagerEnabled: boolean;
  defaultLeaseSeconds: number;
  maxLeaseSeconds: number;
  defaultOverlapWindowSeconds: number;
  expiryWarningDays: number;
  hydrationTimeoutMs: number;
  enforceIamVerification: boolean;
  allowExplicitProductionVaultExceptions: boolean;
  iamVerificationProbeSecretId: string | null;
  durableOutbox: {
    workerEnabled: boolean;
    pollIntervalMs: number;
    batchSize: number;
    leaseDurationMs: number;
    maxAttempts: number;
    baseBackoffMs: number;
    maxBackoffMs: number;
    deliveredRetentionDays: number;
    backlogWarningThreshold: number;
    backlogCriticalThreshold: number;
    oldestPendingAgeWarningMs: number;
  };
  integrationServiceAccounts: {
    backendRuntime: string | null;
    geminiAi: string | null;
    paymentProvisioner: string | null;
    provisioningAgent: string | null;
    cfFrontend: string | null;
    csFrontend: string | null;
  };
}

function readOptionalEnv(env: NodeJS.ProcessEnv, ...keys: string[]): string | null {
  for (const key of keys) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  return null;
}

export function resolveScmeEnvironment(raw?: string): ScmeEnvironment {
  const normalized = (raw || process.env.SCME_ENVIRONMENT || process.env.NODE_ENV || 'DEVELOPMENT')
    .trim()
    .toUpperCase();
  if (normalized === 'PRODUCTION' || normalized === 'PROD') return 'PRODUCTION';
  if (normalized === 'STAGING' || normalized === 'STAGE') return 'STAGING';
  return 'DEVELOPMENT';
}

export function loadScmeRuntimeConfig(env: NodeJS.ProcessEnv = process.env): ScmeRuntimeConfig {
  const gcpProjectId = readOptionalEnv(env, 'SCME_GCP_PROJECT_ID', 'GCP_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT');
  const gcpProjectNumber = readOptionalEnv(env, 'SCME_GCP_PROJECT_NUMBER', 'GCP_PROJECT_NUMBER');
  const gcpRegion = readOptionalEnv(env, 'SCME_GCP_REGION', 'GCP_REGION');
  const runtimeServiceAccount = readOptionalEnv(env, 'SCME_RUNTIME_SERVICE_ACCOUNT');
  const kmsKeyResource = readOptionalEnv(env, 'SCME_KMS_KEY_RESOURCE');
  const auditSigningKeyVersion = readOptionalEnv(env, 'AUDIT_SIGNING_KMS_KEY_VERSION');
  const explicitAudience = readOptionalEnv(env, 'SCME_SERVICE_AUDIENCE');
  const secretNamePrefix = (readOptionalEnv(env, 'SCME_SECRET_NAME_PREFIX') || 'scme').toLowerCase();
  const iamVerificationProbeSecretId = readOptionalEnv(env, 'SCME_IAM_VERIFICATION_SECRET_ID');
  const environment = resolveScmeEnvironment(env.SCME_ENVIRONMENT);
  const secretManagerEnabled = env.SCME_SECRET_MANAGER_ENABLED === 'true' && Boolean(gcpProjectId);

  const serviceAudience =
    explicitAudience ||
    (gcpProjectNumber && gcpRegion
      ? `https://${SCME_SERVICE_NAME}-${gcpProjectNumber}.${gcpRegion}.run.app`
      : gcpProjectId && gcpRegion
        ? `https://${SCME_SERVICE_NAME}.${gcpProjectId}.${gcpRegion}.internal`
        : null);

  return {
    serviceName: SCME_SERVICE_NAME,
    gcpProjectId,
    gcpProjectNumber,
    gcpRegion,
    runtimeServiceAccount,
    environment,
    serviceAudience,
    secretNamePrefix,
    kmsKeyResource,
    kmsEnabled: Boolean(kmsKeyResource),
    auditSigningKeyVersion,
    secretManagerEnabled,
    defaultLeaseSeconds: Math.max(60, Math.min(3600, Number(env.SCME_DEFAULT_LEASE_SECONDS || 300))),
    maxLeaseSeconds: Math.max(300, Math.min(3600, Number(env.SCME_MAX_LEASE_SECONDS || 900))),
    defaultOverlapWindowSeconds: Math.max(60, Number(env.SCME_DEFAULT_OVERLAP_SECONDS || 1800)),
    expiryWarningDays: Math.max(1, Number(env.SCME_EXPIRY_WARNING_DAYS || 14)),
    hydrationTimeoutMs: Math.max(500, Math.min(120_000, Number(env.SCME_HYDRATION_TIMEOUT_MS || 15_000))),
    enforceIamVerification: env.SCME_ENFORCE_IAM_VERIFICATION !== 'false',
    allowExplicitProductionVaultExceptions: env.SCME_ALLOW_PRODUCTION_VAULT_EXCEPTIONS !== 'false',
    iamVerificationProbeSecretId,
    durableOutbox: {
      workerEnabled: env.SCME_OUTBOX_WORKER_DISABLED !== 'true',
      pollIntervalMs: Math.max(50, Math.min(60_000, Number(env.SCME_OUTBOX_POLL_INTERVAL_MS || 2_000))),
      batchSize: Math.max(1, Math.min(200, Number(env.SCME_OUTBOX_BATCH_SIZE || 25))),
      leaseDurationMs: Math.max(1_000, Math.min(300_000, Number(env.SCME_OUTBOX_LEASE_DURATION_MS || 30_000))),
      maxAttempts: Math.max(1, Math.min(50, Number(env.SCME_OUTBOX_MAX_ATTEMPTS || 8))),
      baseBackoffMs: Math.max(10, Math.min(60_000, Number(env.SCME_OUTBOX_BASE_BACKOFF_MS || 250))),
      maxBackoffMs: Math.max(50, Math.min(3_600_000, Number(env.SCME_OUTBOX_MAX_BACKOFF_MS || 60_000))),
      deliveredRetentionDays: Math.max(7, Math.min(3650, Number(env.SCME_OUTBOX_DELIVERED_RETENTION_DAYS || 90))),
      backlogWarningThreshold: Math.max(1, Number(env.SCME_OUTBOX_BACKLOG_WARNING_THRESHOLD || 100)),
      backlogCriticalThreshold: Math.max(10, Number(env.SCME_OUTBOX_BACKLOG_CRITICAL_THRESHOLD || 500)),
      oldestPendingAgeWarningMs: Math.max(1_000, Number(env.SCME_OUTBOX_OLDEST_AGE_WARNING_MS || 60_000))
    },
    integrationServiceAccounts: {
      backendRuntime: readOptionalEnv(env, 'SCME_BACKEND_SERVICE_ACCOUNT', 'BACKEND_RUNTIME_SERVICE_ACCOUNT'),
      geminiAi: readOptionalEnv(env, 'SCME_GEMINI_AI_SERVICE_ACCOUNT', 'GEMINI_AI_SERVICE_ACCOUNT'),
      paymentProvisioner: readOptionalEnv(env, 'SCME_PAYMENT_PROVISIONER_SA'),
      provisioningAgent: readOptionalEnv(env, 'SCME_PROVISIONING_AGENT_SA'),
      cfFrontend: readOptionalEnv(env, 'SCME_CF_FRONTEND_SA'),
      csFrontend: readOptionalEnv(env, 'SCME_CS_FRONTEND_SA')
    }
  };
}
