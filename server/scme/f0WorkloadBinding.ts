/**
 * CS-SCME — Verifiable Tenant-Bound Workload Identity & Signed Assertion Module
 *
 * Establishes a cryptographic trust binding between a shared or dedicated F0/SIRAT
 * runtime workload identity (e.g. `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`)
 * and a specific registered school instance (`tenantId`, `schoolId`, `applicationInstanceId`).
 *
 * Security Invariants:
 *  - A shared service account ALONE never establishes school identity.
 *  - Client-supplied `tenantId`, `schoolId`, or `applicationInstanceId` in request bodies,
 *    URL parameters, or headers are NEVER trusted independently.
 *  - Workload assertions are short-lived (<= 120s), signed with HMAC-SHA256, and bound to
 *    exact `(bindingId, workloadIdentity, consumingService, tenantId, schoolId, applicationInstanceId, environment, purpose)`.
 *  - Plaintext secrets and raw credentials are NEVER embedded in assertion payloads or errors.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ScmeError } from './scmeErrors';
import type { ScmeEnvironment } from './scmeTypes';

export const F0_SIRAT_CONSUMING_SERVICE = 'f0-sirat' as const;

export const F0_SIRAT_PURPOSE_SECURITY_DB = 'f0_security_db_access' as const;
export const F0_SIRAT_PURPOSE_CRYPTO_SIGNING = 'f0_crypto_token_signing' as const;
export const F0_SIRAT_PURPOSE_CRYPTO_ENCRYPTION = 'f0_crypto_state_encryption' as const;

export const F0_SIRAT_APPROVED_PURPOSES = [
  F0_SIRAT_PURPOSE_SECURITY_DB,
  F0_SIRAT_PURPOSE_CRYPTO_SIGNING,
  F0_SIRAT_PURPOSE_CRYPTO_ENCRYPTION
] as const;

export type F0SiratApprovedPurpose = (typeof F0_SIRAT_APPROVED_PURPOSES)[number];

export const SCME_WORKLOAD_ASSERTION_HEADER = 'x-scme-workload-assertion' as const;
export const SCME_WORKLOAD_ASSERTION_PREFIX = 'scme_wba_v1.' as const;
export const SCME_DEFAULT_WORKLOAD_ASSERTION_TTL_SECONDS = 60;
export const SCME_MAX_WORKLOAD_ASSERTION_TTL_SECONDS = 120;
export const SCME_WORKLOAD_ASSERTION_MAX_SKEW_SECONDS = 10;

export interface TenantBoundWorkloadAssertionPayload {
  readonly v: 1;
  readonly tokenKind: 'scme_tenant_workload_assertion';
  readonly bindingId: string;
  readonly workloadIdentity: string;
  readonly consumingService: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly environment: ScmeEnvironment;
  readonly purpose: string;
  readonly nonce: string;
  readonly iat: number;
  readonly exp: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function resolveWorkloadAssertionSigningKey(explicitSecret?: string): Buffer {
  const secret = (explicitSecret ?? process.env.CONTROL_PLANE_SECRET ?? '').trim();
  if (
    !secret ||
    secret.length < 32 ||
    secret === 'default_insecure_secret' ||
    secret === 'dev_insecure_fallback_secret_curriculum_server_2026_secure'
  ) {
    throw new ScmeError(
      'SCME_CONFIGURATION_INVALID',
      'Secure workload assertion signing key (CONTROL_PLANE_SECRET >= 32 chars) is not configured.',
      503
    );
  }
  return createHash('sha256')
    .update(`curriculum-scme-tenant-workload-assertion-v1:${secret}`, 'utf8')
    .digest();
}

export function computeWorkloadBindingFingerprint(input: {
  bindingId: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  consumingService: string;
  workloadIdentity: string;
  environment: ScmeEnvironment;
}): string {
  const canonical = [
    input.bindingId.trim(),
    input.tenantId.trim().toLowerCase(),
    input.schoolId.trim().toLowerCase(),
    input.applicationInstanceId.trim().toLowerCase(),
    input.consumingService.trim().toLowerCase(),
    input.workloadIdentity.trim().toLowerCase(),
    input.environment
  ].join('|');
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function signTenantWorkloadAssertion(input: {
  bindingId: string;
  workloadIdentity: string;
  consumingService: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  environment: ScmeEnvironment;
  purpose: string;
  ttlSeconds?: number;
  signingSecret?: string;
  nowMs?: number;
}): { assertionToken: string; payload: TenantBoundWorkloadAssertionPayload } {
  if (
    !input.bindingId?.trim() ||
    !input.workloadIdentity?.trim() ||
    !input.consumingService?.trim() ||
    !UUID_RE.test(input.tenantId || '') ||
    !UUID_RE.test(input.schoolId || '') ||
    !UUID_RE.test(input.applicationInstanceId || '') ||
    !input.purpose?.trim()
  ) {
    throw new ScmeError(
      'SCME_INVALID_INPUT',
      'Tenant-bound workload assertion requires valid bindingId, workloadIdentity, consumingService, tenantId, schoolId, applicationInstanceId, and purpose.',
      400
    );
  }

  const key = resolveWorkloadAssertionSigningKey(input.signingSecret);
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const ttl = Math.max(
    5,
    Math.min(
      SCME_MAX_WORKLOAD_ASSERTION_TTL_SECONDS,
      Math.floor(input.ttlSeconds ?? SCME_DEFAULT_WORKLOAD_ASSERTION_TTL_SECONDS)
    )
  );

  const payload: TenantBoundWorkloadAssertionPayload = {
    v: 1,
    tokenKind: 'scme_tenant_workload_assertion',
    bindingId: input.bindingId.trim(),
    workloadIdentity: input.workloadIdentity.trim().toLowerCase(),
    consumingService: input.consumingService.trim(),
    tenantId: input.tenantId.trim().toLowerCase(),
    schoolId: input.schoolId.trim().toLowerCase(),
    applicationInstanceId: input.applicationInstanceId.trim().toLowerCase(),
    environment: input.environment,
    purpose: input.purpose.trim(),
    nonce: randomBytes(12).toString('hex'),
    iat: nowSec,
    exp: nowSec + ttl
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', key).update(payloadB64, 'utf8').digest('base64url');
  return {
    assertionToken: `${SCME_WORKLOAD_ASSERTION_PREFIX}${payloadB64}.${sigB64}`,
    payload
  };
}

export function verifyTenantWorkloadAssertion(input: {
  assertionToken: string | undefined;
  expectedWorkloadIdentity: string;
  expectedConsumingService: string;
  expectedEnvironment: ScmeEnvironment;
  expectedPurpose: string;
  signingSecret?: string;
  nowMs?: number;
}): TenantBoundWorkloadAssertionPayload {
  const raw = (input.assertionToken ?? '').trim();
  if (!raw) {
    throw new ScmeError(
      'SCME_TENANT_BINDING_REQUIRED',
      'A cryptographically verified tenant-bound workload assertion is required for school-scoped security resource access.',
      403
    );
  }
  if (!raw.startsWith(SCME_WORKLOAD_ASSERTION_PREFIX)) {
    throw new ScmeError(
      'SCME_WORKLOAD_UNAUTHORIZED',
      'Malformed tenant-bound workload assertion prefix.',
      403
    );
  }

  const body = raw.slice(SCME_WORKLOAD_ASSERTION_PREFIX.length);
  const parts = body.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new ScmeError(
      'SCME_WORKLOAD_UNAUTHORIZED',
      'Malformed tenant-bound workload assertion structure.',
      403
    );
  }

  const [payloadB64, providedSigB64] = parts;
  const key = resolveWorkloadAssertionSigningKey(input.signingSecret);
  const expectedSig = createHmac('sha256', key).update(payloadB64, 'utf8').digest();

  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(providedSigB64, 'base64url');
  } catch {
    throw new ScmeError(
      'SCME_WORKLOAD_UNAUTHORIZED',
      'Invalid tenant-bound workload assertion signature encoding.',
      403
    );
  }

  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
    throw new ScmeError(
      'SCME_WORKLOAD_UNAUTHORIZED',
      'Tenant-bound workload assertion cryptographic signature verification failed.',
      403
    );
  }

  let payload: TenantBoundWorkloadAssertionPayload;
  try {
    payload = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    ) as TenantBoundWorkloadAssertionPayload;
  } catch {
    throw new ScmeError(
      'SCME_WORKLOAD_UNAUTHORIZED',
      'Tenant-bound workload assertion payload could not be decoded.',
      403
    );
  }

  if (
    payload.v !== 1 ||
    payload.tokenKind !== 'scme_tenant_workload_assertion' ||
    !payload.bindingId?.trim() ||
    !UUID_RE.test(payload.tenantId || '') ||
    !UUID_RE.test(payload.schoolId || '') ||
    !UUID_RE.test(payload.applicationInstanceId || '') ||
    typeof payload.iat !== 'number' ||
    typeof payload.exp !== 'number'
  ) {
    throw new ScmeError(
      'SCME_WORKLOAD_UNAUTHORIZED',
      'Tenant-bound workload assertion contains invalid or incomplete claims.',
      403
    );
  }

  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (
    payload.exp <= nowSec ||
    payload.iat > nowSec + SCME_WORKLOAD_ASSERTION_MAX_SKEW_SECONDS ||
    payload.exp - payload.iat > SCME_MAX_WORKLOAD_ASSERTION_TTL_SECONDS
  ) {
    throw new ScmeError(
      'SCME_WORKLOAD_UNAUTHORIZED',
      'Tenant-bound workload assertion is expired or exceeds the maximum validity window.',
      403
    );
  }

  if (payload.workloadIdentity.toLowerCase() !== input.expectedWorkloadIdentity.trim().toLowerCase()) {
    throw new ScmeError(
      'SCME_WORKLOAD_UNAUTHORIZED',
      'Tenant-bound workload assertion workloadIdentity does not match the authenticated service identity.',
      403
    );
  }

  if (payload.consumingService !== input.expectedConsumingService) {
    throw new ScmeError(
      'SCME_WORKLOAD_UNAUTHORIZED',
      'Tenant-bound workload assertion consumingService does not match the requested service.',
      403
    );
  }

  if (payload.environment !== input.expectedEnvironment) {
    throw new ScmeError(
      'SCME_ENVIRONMENT_MISMATCH',
      `Tenant-bound workload assertion environment '${payload.environment}' does not match requested environment '${input.expectedEnvironment}'.`,
      403
    );
  }

  if (payload.purpose !== input.expectedPurpose.trim()) {
    throw new ScmeError(
      'SCME_PERMISSION_DENIED',
      `Tenant-bound workload assertion purpose '${payload.purpose}' does not match requested purpose '${input.expectedPurpose}'.`,
      403
    );
  }

  return payload;
}
