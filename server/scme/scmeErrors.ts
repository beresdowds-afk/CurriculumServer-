/**
 * CS-SCME — Structured, secret-safe security & lifecycle error hierarchy.
 * Error messages MUST NEVER embed secret values, keys, or raw tokens.
 */

export type ScmeErrorCode =
  | 'SCME_CONFIGURATION_INVALID'
  | 'SCME_KMS_KEY_INVALID'
  | 'SCME_KMS_OPERATION_FAILED'
  | 'SCME_VAULT_CONFIGURATION_INVALID'
  | 'SCME_SECRET_MANAGER_ERROR'
  | 'SCME_INVALID_INPUT'
  | 'SCME_DUPLICATE_CREDENTIAL'
  | 'SCME_CREDENTIAL_NOT_FOUND'
  | 'SCME_OWNERSHIP_VIOLATION'
  | 'SCME_CROSS_TENANT_DENIED'
  | 'SCME_UNREGISTERED_WORKLOAD'
  | 'SCME_ENVIRONMENT_MISMATCH'
  | 'SCME_CREDENTIAL_NOT_ACTIVE'
  | 'SCME_CREDENTIAL_SUSPENDED'
  | 'SCME_CREDENTIAL_REVOKED'
  | 'SCME_CREDENTIAL_EXPIRED'
  | 'SCME_ARBITRARY_SECRET_FETCH_DENIED'
  | 'SCME_PERMISSION_DENIED'
  | 'SCME_PIAM_APPROVAL_REQUIRED'
  | 'SCME_PIAM_APPROVAL_INVALID'
  | 'SCME_SEPARATION_OF_DUTIES_VIOLATION'
  | 'SCME_VALIDATION_FAILED'
  | 'SCME_CONSUMER_COMPATIBILITY_FAILED'
  | 'SCME_ROTATION_FAILED_ROLLED_BACK'
  | 'SCME_ROLLBACK_UNAVAILABLE'
  | 'SCME_ONE_TIME_SECRET_ALREADY_CONSUMED'
  | 'SCME_SERVICE_AUTH_FAILED'
  | 'SCME_WORKLOAD_UNAUTHORIZED'
  | 'SCME_PERSISTENCE_ERROR'
  | 'SCME_NOT_INITIALIZED'
  | 'SCME_MIGRATION_INCOMPATIBLE'
  | 'SCME_STORAGE_POLICY_VIOLATION'
  | 'SCME_IAM_VERIFICATION_FAILED'
  | 'SCME_OUTBOX_PERSISTENCE_FAILED'
  | 'SCME_OUTBOX_TENANT_VIOLATION'
  | 'SCME_AUDIT_SEPARATION_VIOLATION'
  | 'SCME_DATABASE_CONFIGURATION_INVALID'
  | 'SCME_DATABASE_UNAVAILABLE'
  | 'SCME_CALLER_UNAUTHORIZED'
  | 'SCME_ACCESS_POLICY_REQUIRED'
  | 'SCME_ACCESS_POLICY_AMBIGUOUS'
  | 'SCME_TENANT_BINDING_REQUIRED'
  | 'SCME_WORKLOAD_BINDING_SUSPENDED'
  | 'SCME_WORKLOAD_BINDING_REVOKED'
  | 'SCME_SECURITY_BOUNDARY_VIOLATION'
  | 'SCME_INVALID_STATE_TRANSITION';

export class ScmeError extends Error {
  public readonly code: ScmeErrorCode;
  public readonly statusCode: number;
  public readonly details?: Record<string, string | number | boolean | null>;

  constructor(
    code: ScmeErrorCode,
    message: string,
    statusCode = 400,
    details?: Record<string, string | number | boolean | null>
  ) {
    super(message);
    this.name = 'ScmeError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export function isScmeError(err: unknown): err is ScmeError {
  return err instanceof ScmeError;
}
