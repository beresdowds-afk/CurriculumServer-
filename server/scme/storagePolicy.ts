/**
 * CS-SCME — Centralized Credential Storage Policy Engine (Remediation E)
 *
 * Enforces explicit, auditable backend selection rules before any credential record,
 * PostgreSQL row, or external Secret Manager resource is created:
 *
 *  1. PRODUCTION defaults to `google_secret_manager` for all secret values
 *     (`keyless_workload_identity` for keyless impersonation, `cloud_kms_envelope`
 *     for `encryption_key`).
 *  2. `cloud_kms_envelope` is permitted in PRODUCTION ONLY for explicitly approved
 *     cryptographic/envelope use cases (`encryption_key`, `internal_signing_key`,
 *     `webhook_signing_secret`, `database_password`).
 *  3. `server_secret_vault` is NEVER selected as a silent default or fallback in PRODUCTION.
 *     It is rejected with `SCME_STORAGE_POLICY_VIOLATION` unless an explicit, documented,
 *     non-expired, auditable exception is supplied (or `originMode === 'legacy_mapped'`
 *     for non-destructive CMAG vault bridging).
 *  4. Non-production environments (`DEVELOPMENT`, `STAGING`) retain explicit local-vault
 *     capability for local development and automated testing.
 *  5. Production requests fail closed if their required external backend (Google Secret
 *     Manager or Cloud KMS) is unconfigured — NEVER silently falling back to local vault.
 */

import { ScmeError } from './scmeErrors';
import type { ScmeRuntimeConfig } from './scmeConfig';
import type {
  ScmeCredentialType,
  ScmeEnvironment,
  ScmeOwnerClassification,
  ScmeStorageBackend,
  ScmeStoragePolicyException
} from './scmeTypes';

export const APPROVED_PRODUCTION_KMS_ENVELOPE_TYPES: ReadonlySet<ScmeCredentialType> = new Set([
  'encryption_key',
  'internal_signing_key',
  'webhook_signing_secret',
  'database_password'
]);

export interface EvaluateStoragePolicyInput {
  environment: ScmeEnvironment;
  credentialType: ScmeCredentialType;
  ownerClassification: ScmeOwnerClassification;
  originMode: 'externally_issued' | 'internally_generated' | 'keyless_impersonation' | 'legacy_mapped';
  requestedBackend?: ScmeStorageBackend;
  storagePolicyException?: ScmeStoragePolicyException;
  config: ScmeRuntimeConfig;
  secretManagerConfigured: boolean;
  kmsConfigured: boolean;
}

export interface StoragePolicyDecision {
  storageBackend: ScmeStorageBackend;
  defaultApplied: boolean;
  exceptionUsed: boolean;
  exceptionCode: ScmeStoragePolicyException['exceptionCode'] | null;
  exceptionApprovedBy: string | null;
  policySummary: string;
}

function validateExplicitException(
  exception: ScmeStoragePolicyException | undefined,
  allowExceptions: boolean
): ScmeStoragePolicyException | null {
  if (!exception) return null;
  if (!allowExceptions) {
    throw new ScmeError(
      'SCME_STORAGE_POLICY_VIOLATION',
      'Production local vault storage exceptions are disabled by platform configuration (SCME_ALLOW_PRODUCTION_VAULT_EXCEPTIONS=false).',
      403
    );
  }
  if (
    exception.exceptionCode !== 'LEGACY_VAULT_MIGRATION_BRIDGE' &&
    exception.exceptionCode !== 'APPROVED_LOCAL_VAULT_EXCEPTION'
  ) {
    throw new ScmeError(
      'SCME_STORAGE_POLICY_VIOLATION',
      'Storage policy exception specifies an unrecognized exceptionCode.',
      400
    );
  }
  if (!exception.justification || exception.justification.trim().length < 12) {
    throw new ScmeError(
      'SCME_STORAGE_POLICY_VIOLATION',
      'Storage policy exception requires a documented justification (minimum 12 characters).',
      400
    );
  }
  if (!exception.approvedBy || exception.approvedBy.trim().length < 3) {
    throw new ScmeError(
      'SCME_STORAGE_POLICY_VIOLATION',
      'Storage policy exception requires an identifiable approvedBy principal.',
      400
    );
  }
  if (exception.expiresAt) {
    const expMs = Date.parse(exception.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= Date.now()) {
      throw new ScmeError(
        'SCME_STORAGE_POLICY_VIOLATION',
        'Storage policy exception has expired or contains an invalid expiresAt timestamp.',
        403
      );
    }
  }
  return exception;
}

export function evaluateStorageBackendPolicy(input: EvaluateStoragePolicyInput): StoragePolicyDecision {
  const {
    environment,
    credentialType,
    originMode,
    requestedBackend,
    storagePolicyException,
    config,
    secretManagerConfigured,
    kmsConfigured
  } = input;

  // 1. Keyless workload impersonation always uses keyless_workload_identity
  if (originMode === 'keyless_impersonation') {
    if (requestedBackend && requestedBackend !== 'keyless_workload_identity') {
      throw new ScmeError(
        'SCME_STORAGE_POLICY_VIOLATION',
        `Keyless impersonation credentials must use 'keyless_workload_identity' (received '${requestedBackend}').`,
        400
      );
    }
    return {
      storageBackend: 'keyless_workload_identity',
      defaultApplied: !requestedBackend,
      exceptionUsed: false,
      exceptionCode: null,
      exceptionApprovedBy: null,
      policySummary: 'Keyless workload identity reference enforced (zero static secret stored).'
    };
  }

  if (requestedBackend === 'keyless_workload_identity') {
    throw new ScmeError(
      'SCME_STORAGE_POLICY_VIOLATION',
      "Storage backend 'keyless_workload_identity' requires originMode='keyless_impersonation'.",
      400
    );
  }

  // 2. Non-production environments (DEVELOPMENT / STAGING)
  if (environment !== 'PRODUCTION') {
    const resolved: ScmeStorageBackend =
      requestedBackend ??
      (originMode === 'legacy_mapped'
        ? 'server_secret_vault'
        : credentialType === 'payment_gateway_credential' && secretManagerConfigured
          ? 'google_secret_manager'
          : 'server_secret_vault');

    if (resolved === 'google_secret_manager' && !secretManagerConfigured) {
      throw new ScmeError(
        'SCME_CONFIGURATION_INVALID',
        'Google Secret Manager was requested but is not configured (set SCME_GCP_PROJECT_ID and SCME_SECRET_MANAGER_ENABLED=true).',
        503
      );
    }
    if (resolved === 'cloud_kms_envelope' && !kmsConfigured) {
      throw new ScmeError(
        'SCME_CONFIGURATION_INVALID',
        'Cloud KMS envelope storage was requested but SCME_KMS_KEY_RESOURCE is not configured.',
        503
      );
    }

    return {
      storageBackend: resolved,
      defaultApplied: !requestedBackend,
      exceptionUsed: false,
      exceptionCode: null,
      exceptionApprovedBy: null,
      policySummary: `Non-production (${environment}) credential storage backend '${resolved}' permitted.`
    };
  }

  // 3. PRODUCTION storage policy enforcement (strict, fail-closed, zero silent local-vault fallback)
  let resolvedBackend: ScmeStorageBackend;
  let defaultApplied = false;

  if (requestedBackend) {
    resolvedBackend = requestedBackend;
  } else if (originMode === 'legacy_mapped') {
    resolvedBackend = 'server_secret_vault';
    defaultApplied = true;
  } else if (credentialType === 'encryption_key') {
    resolvedBackend = 'cloud_kms_envelope';
    defaultApplied = true;
  } else {
    resolvedBackend = 'google_secret_manager';
    defaultApplied = true;
  }

  // 3a. Local server_secret_vault in PRODUCTION: strictly blocked unless explicitly approved or legacy-mapped bridge
  if (resolvedBackend === 'server_secret_vault') {
    if (originMode === 'legacy_mapped') {
      if (!config.allowExplicitProductionVaultExceptions) {
        throw new ScmeError(
          'SCME_STORAGE_POLICY_VIOLATION',
          'Legacy CMAG vault migration bridge is disabled in PRODUCTION by SCME_ALLOW_PRODUCTION_VAULT_EXCEPTIONS=false.',
          403
        );
      }
      return {
        storageBackend: 'server_secret_vault',
        defaultApplied,
        exceptionUsed: true,
        exceptionCode: 'LEGACY_VAULT_MIGRATION_BRIDGE',
        exceptionApprovedBy: storagePolicyException?.approvedBy || 'platform_migration_bridge',
        policySummary:
          'Documented PRODUCTION legacy_mapped CMAG vault reference exception applied (non-destructive migration bridge).'
      };
    }

    const validatedException = validateExplicitException(
      storagePolicyException,
      config.allowExplicitProductionVaultExceptions
    );
    if (!validatedException) {
      throw new ScmeError(
        'SCME_STORAGE_POLICY_VIOLATION',
        `Production storage policy prohibits 'server_secret_vault' for '${credentialType}' without an explicit documented storagePolicyException. Use 'google_secret_manager' (default) or an approved 'cloud_kms_envelope' cryptographic use case.`,
        403,
        {
          environment,
          credentialType,
          rejectedBackend: 'server_secret_vault',
          requiredDefaultBackend: 'google_secret_manager'
        }
      );
    }

    return {
      storageBackend: 'server_secret_vault',
      defaultApplied: false,
      exceptionUsed: true,
      exceptionCode: validatedException.exceptionCode,
      exceptionApprovedBy: validatedException.approvedBy,
      policySummary: `Explicit documented PRODUCTION storage policy exception (${validatedException.exceptionCode}) approved by '${validatedException.approvedBy}'.`
    };
  }

  // 3b. Cloud KMS envelope in PRODUCTION: allowed ONLY for approved cryptographic/envelope use cases
  if (resolvedBackend === 'cloud_kms_envelope') {
    if (!APPROVED_PRODUCTION_KMS_ENVELOPE_TYPES.has(credentialType)) {
      throw new ScmeError(
        'SCME_STORAGE_POLICY_VIOLATION',
        `Production storage policy restricts 'cloud_kms_envelope' to approved cryptographic/envelope credential types (${Array.from(APPROVED_PRODUCTION_KMS_ENVELOPE_TYPES).join(', ')}). Use 'google_secret_manager' for '${credentialType}'.`,
        403,
        {
          environment,
          credentialType,
          rejectedBackend: 'cloud_kms_envelope',
          requiredDefaultBackend: 'google_secret_manager'
        }
      );
    }
    if (!kmsConfigured) {
      throw new ScmeError(
        'SCME_CONFIGURATION_INVALID',
        "Cloud KMS envelope backend is required for this PRODUCTION credential, but SCME_KMS_KEY_RESOURCE is not configured (no silent fallback to 'server_secret_vault').",
        503
      );
    }
    return {
      storageBackend: 'cloud_kms_envelope',
      defaultApplied,
      exceptionUsed: false,
      exceptionCode: null,
      exceptionApprovedBy: null,
      policySummary: `PRODUCTION approved cryptographic envelope backend 'cloud_kms_envelope' selected for '${credentialType}'.`
    };
  }

  // 3c. Google Secret Manager in PRODUCTION: fail closed if unconfigured (NEVER silently fall back)
  if (!secretManagerConfigured) {
    throw new ScmeError(
      'SCME_CONFIGURATION_INVALID',
      "Google Secret Manager is required by PRODUCTION storage policy, but SCME_GCP_PROJECT_ID / SCME_SECRET_MANAGER_ENABLED is not configured (no silent fallback to 'server_secret_vault').",
      503
    );
  }

  return {
    storageBackend: 'google_secret_manager',
    defaultApplied,
    exceptionUsed: false,
    exceptionCode: null,
    exceptionApprovedBy: null,
    policySummary: `PRODUCTION default backend 'google_secret_manager' enforced for '${credentialType}'.`
  };
}
