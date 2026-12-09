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
    environment: resolveScmeEnvironment(env.SCME_ENVIRONMENT),
    serviceAudience,
    secretNamePrefix,
    kmsKeyResource,
    kmsEnabled: Boolean(kmsKeyResource),
    auditSigningKeyVersion,
    secretManagerEnabled: env.SCME_SECRET_MANAGER_ENABLED === 'true' && Boolean(gcpProjectId),
    defaultLeaseSeconds: Math.max(60, Math.min(3600, Number(env.SCME_DEFAULT_LEASE_SECONDS || 300))),
    maxLeaseSeconds: Math.max(300, Math.min(3600, Number(env.SCME_MAX_LEASE_SECONDS || 900))),
    defaultOverlapWindowSeconds: Math.max(60, Number(env.SCME_DEFAULT_OVERLAP_SECONDS || 1800)),
    expiryWarningDays: Math.max(1, Number(env.SCME_EXPIRY_WARNING_DAYS || 14)),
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
