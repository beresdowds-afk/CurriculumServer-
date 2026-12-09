/**
 * CS-SCME — Canonical Platform Configuration.
 * Reuses established Curriculum Server GCP project, region, and identity governance constants.
 */

import {
  CANONICAL_GCP_PROJECT_ID,
  CANONICAL_GCP_PROJECT_NUMBER,
  CANONICAL_GCP_REGION,
  CANONICAL_SCME_RUNTIME_SA
} from '../security/identityAndWifGovernance';
import type { ScmeEnvironment } from './scmeTypes';

export const SCME_SERVICE_NAME = 'curriculum-scme';
export const SCME_API_PREFIX = '/api/v1/scme';
export const SCME_CANONICAL_RUNTIME_SA = CANONICAL_SCME_RUNTIME_SA;
export const SCME_CANONICAL_PROJECT_ID = CANONICAL_GCP_PROJECT_ID;
export const SCME_CANONICAL_PROJECT_NUMBER = CANONICAL_GCP_PROJECT_NUMBER;
export const SCME_CANONICAL_REGION = CANONICAL_GCP_REGION;

export interface ScmeRuntimeConfig {
  serviceName: string;
  gcpProjectId: string;
  gcpProjectNumber: string;
  gcpRegion: string;
  runtimeServiceAccount: string;
  environment: ScmeEnvironment;
  serviceAudience: string;
  kmsKeyResource: string | null;
  kmsEnabled: boolean;
  secretManagerEnabled: boolean;
  defaultLeaseSeconds: number;
  maxLeaseSeconds: number;
  defaultOverlapWindowSeconds: number;
  expiryWarningDays: number;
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
  const gcpProjectId = (env.SCME_GCP_PROJECT_ID || env.GCP_PROJECT_ID || SCME_CANONICAL_PROJECT_ID).trim();
  const gcpProjectNumber = (env.GCP_PROJECT_NUMBER || SCME_CANONICAL_PROJECT_NUMBER).trim();
  const gcpRegion = (env.SCME_GCP_REGION || env.GCP_REGION || SCME_CANONICAL_REGION).trim();
  const kmsKeyResource = env.SCME_KMS_KEY_RESOURCE?.trim() || null;

  return {
    serviceName: SCME_SERVICE_NAME,
    gcpProjectId,
    gcpProjectNumber,
    gcpRegion,
    runtimeServiceAccount: (env.SCME_RUNTIME_SERVICE_ACCOUNT || SCME_CANONICAL_RUNTIME_SA).trim(),
    environment: resolveScmeEnvironment(env.SCME_ENVIRONMENT),
    serviceAudience: (
      env.SCME_SERVICE_AUDIENCE ||
      `https://${SCME_SERVICE_NAME}-${gcpProjectNumber}.${gcpRegion}.run.app`
    ).trim(),
    kmsKeyResource,
    kmsEnabled: Boolean(kmsKeyResource),
    secretManagerEnabled: env.SCME_SECRET_MANAGER_ENABLED === 'true',
    defaultLeaseSeconds: Math.max(60, Math.min(3600, Number(env.SCME_DEFAULT_LEASE_SECONDS || 300))),
    maxLeaseSeconds: Math.max(300, Math.min(3600, Number(env.SCME_MAX_LEASE_SECONDS || 900))),
    defaultOverlapWindowSeconds: Math.max(60, Number(env.SCME_DEFAULT_OVERLAP_SECONDS || 1800)),
    expiryWarningDays: Math.max(1, Number(env.SCME_EXPIRY_WARNING_DAYS || 14))
  };
}
