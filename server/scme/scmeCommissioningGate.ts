/**
 * Curriculum Server — SCME 15-Point Fail-Closed Commissioning Gate (Hardened).
 *
 * Remediation Workstream C — SCME Commissioning Evidence Integrity:
 *  1. NEVER trusts caller booleans (`liveEvidence.*`, `env.SCME_COMMISSIONING_APPROVED=true`)
 *     or bare approval reference strings (`humanApprovalRef`).
 *  2. Separates the 9 commissioning maturity stages explicitly:
 *       DECLARED -> CONFIG_PRESENT -> CONFIG_INDEPENDENTLY_INSPECTED -> AUTH_TESTED
 *       -> OPERATIONAL_BEHAVIOR_TESTED -> EVIDENCE_AUTHENTICATED -> PIAM_APPROVAL_VERIFIED
 *       -> COMMISSIONING_APPROVED -> DEPLOYMENT_SEPARATELY_AUTHORIZED
 *  3. Explicitly maps all 15 source controls (`GATE_01`..`GATE_15`) to the 9 grouped
 *     documentation criteria (`GROUP_01`..`GROUP_09`) in
 *     `docs/production-readiness/SCME_PRODUCTION_COMMISSIONING_CHECKLIST.md`.
 *  4. Requires cryptographically authenticated evidence via `verifyAuthenticatedReadinessEvidence()`
 *     for all live GCP/runtime commissioning controls (including installed Secret Manager secret
 *     `curriculum-control-plane-secret`, backend-to-SCME OIDC invocation, KMS, Cloud Run internal
 *     ingress, DB role/migrations, and tenant isolation).
 *  5. Treats `PERMISSION_DENIED` during evidence retrieval as an access limitation (`BLOCKED`),
 *     NEVER as proof that a resource/secret is absent.
 *  6. Requires an independently retrievable, cryptographically verified PIAM approval record
 *     (`ScmePiamApprovalRecord`) enforcing issuer === 'PIAM', authorized approver role,
 *     separation of duties (`approver !== requester`), exact operation & target service,
 *     freshness/non-revocation, and correlation to the execution & evidence bundle.
 *  7. Preserves `_SCME_COMMISSIONING_APPROVED: 'false'` and `_EXECUTE_DEPLOY: 'false'` in
 *     `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml` and rejects bypass attempts.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CANONICAL_GCP_PROJECT_ID,
  CANONICAL_GCP_PROJECT_NUMBER,
  InMemoryEvidenceReplayGuard,
  canonicalizeJson,
  computeSha256Hex,
  verifyAuthenticatedReadinessEvidence,
  verifySignatureWithKey,
  type AuthenticatedReadinessEvidence,
  type EvidenceClassification,
  type EvidenceLedgerCorrelator,
  type EvidenceReplayGuard,
  type EvidenceRevocationChecker,
  type EvidenceSignature,
  type TrustedEvidenceIssuerRegistry,
  type TrustedEvidenceSource
} from '../verification/readinessEvidenceContract';

export type ScmeCommissioningStage =
  | 'DECLARED'
  | 'CONFIG_PRESENT'
  | 'CONFIG_INDEPENDENTLY_INSPECTED'
  | 'AUTH_TESTED'
  | 'OPERATIONAL_BEHAVIOR_TESTED'
  | 'EVIDENCE_AUTHENTICATED'
  | 'PIAM_APPROVAL_VERIFIED'
  | 'COMMISSIONING_APPROVED'
  | 'DEPLOYMENT_SEPARATELY_AUTHORIZED';

export type ScmeGroupCriterionId =
  | 'GROUP_01'
  | 'GROUP_02'
  | 'GROUP_03'
  | 'GROUP_04'
  | 'GROUP_05'
  | 'GROUP_06'
  | 'GROUP_07'
  | 'GROUP_08'
  | 'GROUP_09';

export interface ScmeControlMappingEntry {
  readonly controlId: string;
  readonly groupId: ScmeGroupCriterionId;
  readonly groupTitle: string;
  readonly category: 'DATABASE' | 'SECRETS_KMS' | 'NETWORK_IAM' | 'GOVERNANCE' | 'OPERATIONS';
  readonly verificationKind: 'STATIC_REPOSITORY' | 'LIVE_AUTHENTICATED_EVIDENCE' | 'PIAM_APPROVAL';
  readonly requiredEvidence: string;
  readonly trustedVerificationSource: string;
  readonly piamApprovalRequired: boolean;
  readonly acceptanceCondition: string;
}

export const SCME_CANONICAL_DATABASE_TOPOLOGY = Object.freeze({
  provider: 'GOOGLE_CLOUD_SQL',
  engine: 'POSTGRES_17',
  dedicatedInstanceName: 'curriculum-scme-postgres',
  databaseName: 'curriculum_scme',
  networkMode: 'private_ip_only',
  sharedWithCentralSupabaseDb: false,
  sharedWithSchoolInstances: false,
  sharedWithEastForte: false,
  legacyControlIdsRetainedForCompatibility: Object.freeze([
    'GATE_01_DEDICATED_CLOUD_SQL_DB_ON_EXISTING_SHARED_CORE',
    'GATE_12_SHARED_CORE_CONNECTION_POOL_BUDGET'
  ])
});

export const SCME_GROUPED_DOCUMENTATION_CRITERIA: readonly {
  readonly groupId: ScmeGroupCriterionId;
  readonly title: string;
  readonly summary: string;
}[] = [
  {
    groupId: 'GROUP_01',
    title: 'Dedicated Database Topology, Isolation Guard & Pool Budget',
    summary:
      'Dedicated curriculum_scme database on dedicated Cloud SQL PostgreSQL 17 instance curriculum-scme-postgres (private_ip_only, isolated from Supabase/school instances), standalone school-instance separation guard, and bounded connection pool.'
  },
  {
    groupId: 'GROUP_02',
    title: 'Dedicated Non-Owner Database Role & Zero Legacy Fallback',
    summary:
      'Least-privilege non-owner scme_runtime_user role and complete elimination of Supabase fallback paths.'
  },
  {
    groupId: 'GROUP_03',
    title: 'Secret Manager Binding & Control-Plane Secret Runtime Consumption',
    summary:
      'Dedicated SCME DB secrets and runtime consumption verification of installed curriculum-control-plane-secret and vault secrets.'
  },
  {
    groupId: 'GROUP_04',
    title: 'Cloud KMS Envelope Key & Least-Privilege Runtime IAM',
    summary:
      'Dedicated Cloud KMS cryptoKey with encrypt/decrypt-only IAM for scme-runtime service account.'
  },
  {
    groupId: 'GROUP_05',
    title: 'SCME Schema Migrations Applied & Verified',
    summary:
      'Dedicated SCME schema migrations applied against curriculum_scme on curriculum-scme-postgres without modifying canonical platform migrations 001–108.'
  },
  {
    groupId: 'GROUP_06',
    title: 'Internal-Only Cloud Run Ingress & Zero Public IAM',
    summary:
      'Independently inspected INGRESS_TRAFFIC_INTERNAL_ONLY ingress and zero allUsers/allAuthenticatedUsers invoker bindings.'
  },
  {
    groupId: 'GROUP_07',
    title: 'Backend-to-SCME OIDC Invoker Binding & Authenticated Call Verification',
    summary:
      'Only backend-runtime SA holds roles/run.invoker and live authenticated backend-to-SCME OIDC invocation succeeds.'
  },
  {
    groupId: 'GROUP_08',
    title: 'Tenant Isolation, Safe Readiness & PIAM Audit Separation of Duties',
    summary:
      'Tenant credential isolation tests verified, safe /readyz & graceful shutdown hardened, and PIAM/audit SoD enforced.'
  },
  {
    groupId: 'GROUP_09',
    title: 'Independently Verified PIAM Commissioning Approval & Deployment Guard',
    summary:
      'Cryptographically verified PIAM approval record with separation of duties; separate deployment authorization required before _EXECUTE_DEPLOY.'
  }
] as const;

export const SCME_CONTROL_TO_GROUP_MAPPING: readonly ScmeControlMappingEntry[] = [
  {
    controlId: 'GATE_01_DEDICATED_CLOUD_SQL_DB_ON_EXISTING_SHARED_CORE',
    groupId: 'GROUP_01',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[0].title,
    category: 'DATABASE',
    verificationKind: 'LIVE_AUTHENTICATED_EVIDENCE',
    requiredEvidence: 'Signed Cloud SQL database inspection evidence for curriculum_scme on dedicated instance curriculum-scme-postgres (private_ip_only; control ID retained for backward compatibility)',
    trustedVerificationSource: 'GCP Cloud SQL Admin API via Cloud Build / CS-IIME verifier',
    piamApprovalRequired: false,
    acceptanceCondition: 'Authenticated live evidence confirms dedicated curriculum_scme database exists on dedicated PG17 instance curriculum-scme-postgres (never shared with Supabase or school instances)'
  },
  {
    controlId: 'GATE_02_DEDICATED_NON_OWNER_SCME_ROLE',
    groupId: 'GROUP_02',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[1].title,
    category: 'DATABASE',
    verificationKind: 'LIVE_AUTHENTICATED_EVIDENCE',
    requiredEvidence: 'Signed PostgreSQL role privilege inspection proving non-superuser/non-owner scme_runtime_user',
    trustedVerificationSource: 'Cloud Build / CS-IIME DB verifier',
    piamApprovalRequired: false,
    acceptanceCondition: 'Authenticated evidence confirms least-privilege non-owner runtime role'
  },
  {
    controlId: 'GATE_03_ZERO_SUPABASE_FALLBACK',
    groupId: 'GROUP_02',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[1].title,
    category: 'DATABASE',
    verificationKind: 'STATIC_REPOSITORY',
    requiredEvidence: 'Static repository inspection of apps/scme/server.ts confirming zero Supabase fallback',
    trustedVerificationSource: 'Repository static validator (STRUCTURALLY_VALIDATED)',
    piamApprovalRequired: false,
    acceptanceCondition: 'Zero @supabase/supabase-js or SUPABASE_SERVICE_ROLE_KEY references in apps/scme/server.ts'
  },
  {
    controlId: 'GATE_04_STANDALONE_SCHOOL_DB_SEPARATION_GUARD',
    groupId: 'GROUP_01',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[0].title,
    category: 'DATABASE',
    verificationKind: 'STATIC_REPOSITORY',
    requiredEvidence: 'Static repository inspection of server/tenantDatabaseProvisioner.ts guard',
    trustedVerificationSource: 'Repository static validator (STRUCTURALLY_VALIDATED)',
    piamApprovalRequired: false,
    acceptanceCondition: 'assertNotReservedScmeDatabaseResource blocks tenant provisioning collisions with curriculum_scme'
  },
  {
    controlId: 'GATE_05_DEDICATED_SECRET_MANAGER_DB_SECRETS',
    groupId: 'GROUP_03',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[2].title,
    category: 'SECRETS_KMS',
    verificationKind: 'LIVE_AUTHENTICATED_EVIDENCE',
    requiredEvidence: 'Signed Secret Manager version & runtime consumption evidence for curriculum-scme-postgres-runtime-url',
    trustedVerificationSource: 'GCP Secret Manager API via Cloud Build / SCME verifier',
    piamApprovalRequired: false,
    acceptanceCondition: 'Authenticated evidence confirms scme-runtime consumes dedicated DB secret without exposing plaintext'
  },
  {
    controlId: 'GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS',
    groupId: 'GROUP_03',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[2].title,
    category: 'SECRETS_KMS',
    verificationKind: 'LIVE_AUTHENTICATED_EVIDENCE',
    requiredEvidence:
      'Signed Secret Manager runtime consumption evidence for installed curriculum-control-plane-secret and SCME vault secrets',
    trustedVerificationSource: 'GCP Secret Manager API & SCME runtime verifier',
    piamApprovalRequired: false,
    acceptanceCondition:
      'Authenticated evidence confirms scme-runtime consumes installed curriculum-control-plane-secret; PERMISSION_DENIED is classified as BLOCKED access limitation, never absence'
  },
  {
    controlId: 'GATE_07_CLOUD_KMS_KEY_AND_RUNTIME_IAM',
    groupId: 'GROUP_04',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[3].title,
    category: 'SECRETS_KMS',
    verificationKind: 'LIVE_AUTHENTICATED_EVIDENCE',
    requiredEvidence: 'Signed Cloud KMS key ring, cryptoKeyVersion & least-privilege IAM binding inspection',
    trustedVerificationSource: 'GCP Cloud KMS API via Cloud Build / SCME verifier',
    piamApprovalRequired: false,
    acceptanceCondition: 'Authenticated evidence confirms KMS cryptoKey active with encrypt/decrypt-only runtime IAM'
  },
  {
    controlId: 'GATE_08_SCME_SCHEMA_MIGRATIONS_APPLIED',
    groupId: 'GROUP_05',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[4].title,
    category: 'DATABASE',
    verificationKind: 'LIVE_AUTHENTICATED_EVIDENCE',
    requiredEvidence: 'Signed SCME migration job execution evidence against curriculum_scme database',
    trustedVerificationSource: 'Cloud Build / CS-IIME DB verifier',
    piamApprovalRequired: false,
    acceptanceCondition: 'Authenticated evidence confirms SCME schema migrations applied cleanly with zero drift'
  },
  {
    controlId: 'GATE_09_INTERNAL_INGRESS_AND_ZERO_PUBLIC_IAM',
    groupId: 'GROUP_06',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[5].title,
    category: 'NETWORK_IAM',
    verificationKind: 'LIVE_AUTHENTICATED_EVIDENCE',
    requiredEvidence: 'Signed Cloud Run v2 API ingress inspection (INGRESS_TRAFFIC_INTERNAL_ONLY) & IAM policy check',
    trustedVerificationSource: 'GCP Cloud Run v2 API & Private Connectivity Verifier',
    piamApprovalRequired: false,
    acceptanceCondition: 'Live ingress verified internal-only and zero public IAM invokers exist'
  },
  {
    controlId: 'GATE_10_OIDC_INVOKER_BINDING_BACKEND_ONLY',
    groupId: 'GROUP_07',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[6].title,
    category: 'NETWORK_IAM',
    verificationKind: 'LIVE_AUTHENTICATED_EVIDENCE',
    requiredEvidence: 'Signed Cloud Run IAM check & authenticated backend-runtime -> curriculum-scme OIDC call test',
    trustedVerificationSource: 'GCP Cloud Run IAM & Private Connectivity Verifier',
    piamApprovalRequired: false,
    acceptanceCondition: 'Only backend-runtime SA holds roles/run.invoker and live OIDC call succeeds'
  },
  {
    controlId: 'GATE_11_PIAM_AND_AUDIT_SEPARATION_OF_DUTIES',
    groupId: 'GROUP_08',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[7].title,
    category: 'GOVERNANCE',
    verificationKind: 'STATIC_REPOSITORY',
    requiredEvidence: 'Static repository verification of PIAM authorization middleware and audit SoD in apps/scme/server.ts',
    trustedVerificationSource: 'Repository static validator (STRUCTURALLY_VALIDATED)',
    piamApprovalRequired: false,
    acceptanceCondition: 'SCME service binds PIAM authorization middleware and enforces requester != approver'
  },
  {
    controlId: 'GATE_12_SHARED_CORE_CONNECTION_POOL_BUDGET',
    groupId: 'GROUP_01',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[0].title,
    category: 'OPERATIONS',
    verificationKind: 'STATIC_REPOSITORY',
    requiredEvidence: 'Static repository inspection of curriculum-scme-service.yaml pool & scaling limits',
    trustedVerificationSource: 'Repository static validator (STRUCTURALLY_VALIDATED)',
    piamApprovalRequired: false,
    acceptanceCondition: 'PG_POOL_MAX <= 3 and maxScale <= 6 (total <= 18 bounded connections to curriculum-scme-postgres) declared in Cloud Run manifest'
  },
  {
    controlId: 'GATE_13_TENANT_CREDENTIAL_ISOLATION_TESTS_PASSED',
    groupId: 'GROUP_08',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[7].title,
    category: 'OPERATIONS',
    verificationKind: 'LIVE_AUTHENTICATED_EVIDENCE',
    requiredEvidence: 'Signed live operational tenant credential isolation test suite execution evidence',
    trustedVerificationSource: 'Cloud Build / SCME Verifier',
    piamApprovalRequired: false,
    acceptanceCondition: 'Authenticated live operational isolation tests pass with zero cross-tenant access'
  },
  {
    controlId: 'GATE_14_SAFE_READYZ_AND_GRACEFUL_SHUTDOWN',
    groupId: 'GROUP_08',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[7].title,
    category: 'OPERATIONS',
    verificationKind: 'STATIC_REPOSITORY',
    requiredEvidence: 'Static repository inspection of apps/scme/server.ts /readyz and SIGTERM drain handlers',
    trustedVerificationSource: 'Repository static validator (STRUCTURALLY_VALIDATED)',
    piamApprovalRequired: false,
    acceptanceCondition: '/readyz returns zero secrets and SIGTERM graceful drain is implemented'
  },
  {
    controlId: 'GATE_15_EXPLICIT_HUMAN_COMMISSIONING_APPROVAL',
    groupId: 'GROUP_09',
    groupTitle: SCME_GROUPED_DOCUMENTATION_CRITERIA[8].title,
    category: 'GOVERNANCE',
    verificationKind: 'PIAM_APPROVAL',
    requiredEvidence:
      'Independently retrieved, cryptographically verified PIAM approval record with separation of duties and evidence bundle hash correlation',
    trustedVerificationSource: 'PIAM Authoritative Approval Registry',
    piamApprovalRequired: true,
    acceptanceCondition:
      'Valid signed PIAM approval (operation=scme.commissioning.approve, target=curriculum-scme, approver!=requester, active & unexpired) verified; separate deployment authorization still required before deploy'
  }
] as const;

export const AUTHORIZED_SCME_APPROVER_ROLES = [
  'SECURITY_GOVERNANCE_APPROVER',
  'PLATFORM_CAB_APPROVER',
  'PRINCIPAL_SECURITY_ARCHITECT'
] as const;

export interface ScmePiamApprovalRecord {
  readonly schemaVersion: '1.0';
  readonly approvalId: string;
  readonly issuer: 'PIAM' | string;
  readonly authenticatedIssuerId: string;
  readonly operation: 'scme.commissioning.approve' | string;
  readonly targetService: 'curriculum-scme' | string;
  readonly gcpProjectId: string;
  readonly gcpProjectNumber: string;
  readonly requesterIdentity: string;
  readonly approverIdentity: string;
  readonly approverAuthorityRole: string;
  readonly status: 'ACTIVE' | 'REVOKED' | 'EXPIRED' | 'PENDING' | string;
  readonly approvedAt: string;
  readonly validFrom: string;
  readonly expiresAt: string;
  readonly executionId: string;
  readonly evidenceBundleSha256: string;
  readonly signature: EvidenceSignature;
}

export type ScmePiamApprovalRetrievalResult =
  | { readonly status: 'FOUND'; readonly record: ScmePiamApprovalRecord }
  | { readonly status: 'NOT_FOUND'; readonly reason?: string }
  | { readonly status: 'PERMISSION_DENIED'; readonly reason: string }
  | { readonly status: 'UNAVAILABLE'; readonly reason: string };

export interface ScmePiamApprovalSource {
  retrieveApprovalById(approvalId: string): ScmePiamApprovalRetrievalResult;
}

export interface ScmePiamApprovalVerificationResult {
  readonly verified: boolean;
  readonly classification: EvidenceClassification;
  readonly failureCategory:
    | 'NONE'
    | 'MISSING_APPROVAL_ID'
    | 'NOT_FOUND'
    | 'PERMISSION_DENIED'
    | 'PROVIDER_UNAVAILABLE'
    | 'NON_PIAM_ISSUER'
    | 'UNTRUSTED_KEY_OR_SIGNATURE'
    | 'UNAUTHORIZED_APPROVER'
    | 'SEPARATION_OF_DUTIES_VIOLATION'
    | 'WRONG_OPERATION_OR_TARGET'
    | 'EXPIRED_OR_INACTIVE'
    | 'REVOKED'
    | 'CORRELATION_MISMATCH';
  readonly reason: string | null;
  readonly approvalId: string | null;
  readonly approverIdentity: string | null;
}

export function buildScmePiamApprovalSigningEnvelope(
  record: Omit<ScmePiamApprovalRecord, 'signature'>
): string {
  return canonicalizeJson({
    schemaVersion: record.schemaVersion,
    approvalId: record.approvalId,
    issuer: record.issuer,
    authenticatedIssuerId: record.authenticatedIssuerId,
    operation: record.operation,
    targetService: record.targetService,
    gcpProjectId: record.gcpProjectId,
    gcpProjectNumber: record.gcpProjectNumber,
    requesterIdentity: record.requesterIdentity,
    approverIdentity: record.approverIdentity,
    approverAuthorityRole: record.approverAuthorityRole,
    status: record.status,
    approvedAt: record.approvedAt,
    validFrom: record.validFrom,
    expiresAt: record.expiresAt,
    executionId: record.executionId,
    evidenceBundleSha256: record.evidenceBundleSha256
  });
}

export function verifyScmePiamApproval(options: {
  readonly approvalId?: string | null;
  readonly piamApprovalSource?: ScmePiamApprovalSource;
  readonly issuerRegistry?: TrustedEvidenceIssuerRegistry;
  readonly revocationChecker?: EvidenceRevocationChecker;
  readonly expectedExecutionId?: string;
  readonly expectedEvidenceBundleSha256?: string;
  readonly now?: Date;
}): ScmePiamApprovalVerificationResult {
  const nowMs = (options.now ?? new Date()).getTime();
  if (!options.approvalId || options.approvalId.trim().length < 6) {
    return {
      verified: false,
      classification: 'BLOCKED',
      failureCategory: 'MISSING_APPROVAL_ID',
      reason: 'No PIAM commissioning approval record ID was provided.',
      approvalId: null,
      approverIdentity: null
    };
  }

  if (!options.piamApprovalSource) {
    return {
      verified: false,
      classification: 'BLOCKED',
      failureCategory: 'PROVIDER_UNAVAILABLE',
      reason:
        'PIAM authoritative approval source is unavailable; bare approval references are never trusted.',
      approvalId: options.approvalId,
      approverIdentity: null
    };
  }

  const retrieved = options.piamApprovalSource.retrieveApprovalById(options.approvalId);
  if (retrieved.status === 'PERMISSION_DENIED') {
    return {
      verified: false,
      classification: 'BLOCKED',
      failureCategory: 'PERMISSION_DENIED',
      reason: `PIAM approval retrieval returned PERMISSION_DENIED: ${retrieved.reason}`,
      approvalId: options.approvalId,
      approverIdentity: null
    };
  }
  if (retrieved.status === 'UNAVAILABLE') {
    return {
      verified: false,
      classification: 'UNVERIFIED',
      failureCategory: 'PROVIDER_UNAVAILABLE',
      reason: `PIAM approval service unavailable: ${retrieved.reason}`,
      approvalId: options.approvalId,
      approverIdentity: null
    };
  }
  if (retrieved.status === 'NOT_FOUND') {
    return {
      verified: false,
      classification: 'FAILED',
      failureCategory: 'NOT_FOUND',
      reason: retrieved.reason ?? `PIAM approval record "${options.approvalId}" was not found.`,
      approvalId: options.approvalId,
      approverIdentity: null
    };
  }

  const record = retrieved.record;

  // Issuer MUST strictly be PIAM
  if (record.issuer !== 'PIAM') {
    return {
      verified: false,
      classification: 'FAILED',
      failureCategory: 'NON_PIAM_ISSUER',
      reason: `Approval issuer "${record.issuer}" is rejected; only authoritative "PIAM" records are accepted.`,
      approvalId: record.approvalId,
      approverIdentity: record.approverIdentity
    };
  }

  // Verify cryptographic signature against trusted PIAM issuer key
  if (!options.issuerRegistry) {
    return {
      verified: false,
      classification: 'BLOCKED',
      failureCategory: 'PROVIDER_UNAVAILABLE',
      reason: 'No trusted issuer key registry configured to verify PIAM approval signature.',
      approvalId: record.approvalId,
      approverIdentity: record.approverIdentity
    };
  }
  const keyEntry = options.issuerRegistry.getKey(record.signature?.keyId ?? '');
  if (
    !keyEntry ||
    !keyEntry.active ||
    keyEntry.issuer !== 'PIAM' ||
    keyEntry.authenticatedIssuerId !== record.authenticatedIssuerId
  ) {
    return {
      verified: false,
      classification: 'FAILED',
      failureCategory: 'UNTRUSTED_KEY_OR_SIGNATURE',
      reason: `PIAM signing key "${record.signature?.keyId ?? 'missing'}" is untrusted, inactive, or not bound to PIAM.`,
      approvalId: record.approvalId,
      approverIdentity: record.approverIdentity
    };
  }

  const envelope = buildScmePiamApprovalSigningEnvelope({
    schemaVersion: record.schemaVersion,
    approvalId: record.approvalId,
    issuer: record.issuer,
    authenticatedIssuerId: record.authenticatedIssuerId,
    operation: record.operation,
    targetService: record.targetService,
    gcpProjectId: record.gcpProjectId,
    gcpProjectNumber: record.gcpProjectNumber,
    requesterIdentity: record.requesterIdentity,
    approverIdentity: record.approverIdentity,
    approverAuthorityRole: record.approverAuthorityRole,
    status: record.status,
    approvedAt: record.approvedAt,
    validFrom: record.validFrom,
    expiresAt: record.expiresAt,
    executionId: record.executionId,
    evidenceBundleSha256: record.evidenceBundleSha256
  });

  if (!verifySignatureWithKey(envelope, record.signature, keyEntry)) {
    return {
      verified: false,
      classification: 'FAILED',
      failureCategory: 'UNTRUSTED_KEY_OR_SIGNATURE',
      reason: `PIAM approval record "${record.approvalId}" failed cryptographic signature verification.`,
      approvalId: record.approvalId,
      approverIdentity: record.approverIdentity
    };
  }

  // Exact operation & target binding
  if (
    record.operation !== 'scme.commissioning.approve' ||
    record.targetService !== 'curriculum-scme' ||
    record.gcpProjectId !== CANONICAL_GCP_PROJECT_ID ||
    record.gcpProjectNumber !== CANONICAL_GCP_PROJECT_NUMBER
  ) {
    return {
      verified: false,
      classification: 'FAILED',
      failureCategory: 'WRONG_OPERATION_OR_TARGET',
      reason: `PIAM approval target/operation (${record.operation} / ${record.targetService} / ${record.gcpProjectId}) does not match curriculum-scme commissioning in ${CANONICAL_GCP_PROJECT_ID}.`,
      approvalId: record.approvalId,
      approverIdentity: record.approverIdentity
    };
  }

  // Approver authority role
  if (
    !(AUTHORIZED_SCME_APPROVER_ROLES as readonly string[]).includes(record.approverAuthorityRole)
  ) {
    return {
      verified: false,
      classification: 'FAILED',
      failureCategory: 'UNAUTHORIZED_APPROVER',
      reason: `Approver authority role "${record.approverAuthorityRole}" is not authorized for SCME commissioning approval.`,
      approvalId: record.approvalId,
      approverIdentity: record.approverIdentity
    };
  }

  // Separation of duties (requester !== approver, both non-empty)
  if (
    !record.requesterIdentity?.trim() ||
    !record.approverIdentity?.trim() ||
    record.requesterIdentity.trim().toLowerCase() === record.approverIdentity.trim().toLowerCase()
  ) {
    return {
      verified: false,
      classification: 'FAILED',
      failureCategory: 'SEPARATION_OF_DUTIES_VIOLATION',
      reason: `Separation of duties violated: approver (${record.approverIdentity}) must be distinct from requester (${record.requesterIdentity}).`,
      approvalId: record.approvalId,
      approverIdentity: record.approverIdentity
    };
  }

  // Revocation & status checks
  if (record.status === 'REVOKED') {
    return {
      verified: false,
      classification: 'FAILED',
      failureCategory: 'REVOKED',
      reason: `PIAM approval record "${record.approvalId}" is revoked.`,
      approvalId: record.approvalId,
      approverIdentity: record.approverIdentity
    };
  }
  if (options.revocationChecker) {
    const rev = options.revocationChecker.checkRevocation(record.approvalId);
    if (rev.status === 'REVOKED') {
      return {
        verified: false,
        classification: 'FAILED',
        failureCategory: 'REVOKED',
        reason: `PIAM approval record "${record.approvalId}" has been revoked: ${rev.reason}`,
        approvalId: record.approvalId,
        approverIdentity: record.approverIdentity
      };
    }
    if (rev.status === 'PERMISSION_DENIED') {
      return {
        verified: false,
        classification: 'BLOCKED',
        failureCategory: 'PERMISSION_DENIED',
        reason: `PIAM revocation check returned PERMISSION_DENIED: ${rev.reason}`,
        approvalId: record.approvalId,
        approverIdentity: record.approverIdentity
      };
    }
    if (rev.status === 'UNAVAILABLE') {
      return {
        verified: false,
        classification: 'UNVERIFIED',
        failureCategory: 'PROVIDER_UNAVAILABLE',
        reason: `PIAM revocation check unavailable: ${rev.reason}`,
        approvalId: record.approvalId,
        approverIdentity: record.approverIdentity
      };
    }
  }
  if (record.status !== 'ACTIVE') {
    return {
      verified: false,
      classification: 'FAILED',
      failureCategory: 'EXPIRED_OR_INACTIVE',
      reason: `PIAM approval record status is "${record.status}", expected "ACTIVE".`,
      approvalId: record.approvalId,
      approverIdentity: record.approverIdentity
    };
  }

  // Timestamps & expiry
  const validFromMs = Date.parse(record.validFrom);
  const expiresAtMs = Date.parse(record.expiresAt);
  if (
    !Number.isFinite(validFromMs) ||
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs <= validFromMs ||
    nowMs < validFromMs ||
    nowMs >= expiresAtMs
  ) {
    return {
      verified: false,
      classification: 'FAILED',
      failureCategory: 'EXPIRED_OR_INACTIVE',
      reason: `PIAM approval record "${record.approvalId}" is expired or outside its validity window.`,
      approvalId: record.approvalId,
      approverIdentity: record.approverIdentity
    };
  }

  // Correlation to execution and authenticated evidence bundle
  if (options.expectedExecutionId && record.executionId !== options.expectedExecutionId) {
    return {
      verified: false,
      classification: 'FAILED',
      failureCategory: 'CORRELATION_MISMATCH',
      reason: `PIAM approval executionId "${record.executionId}" does not match expected execution "${options.expectedExecutionId}".`,
      approvalId: record.approvalId,
      approverIdentity: record.approverIdentity
    };
  }
  if (
    options.expectedEvidenceBundleSha256 &&
    record.evidenceBundleSha256 !== options.expectedEvidenceBundleSha256
  ) {
    return {
      verified: false,
      classification: 'FAILED',
      failureCategory: 'CORRELATION_MISMATCH',
      reason: 'PIAM approval evidenceBundleSha256 does not correlate to the verified SCME commissioning evidence bundle.',
      approvalId: record.approvalId,
      approverIdentity: record.approverIdentity
    };
  }

  return {
    verified: true,
    classification: 'LIVE_VERIFIED',
    failureCategory: 'NONE',
    reason: null,
    approvalId: record.approvalId,
    approverIdentity: record.approverIdentity
  };
}

/**
 * Legacy boolean input shape kept only to detect & explicitly reject untrusted caller booleans.
 */
export interface DeprecatedUntrustedScmeLiveEvidenceBooleans {
  dedicatedCloudSqlDbProvisionedOnExistingSharedCore?: boolean;
  dedicatedNonOwnerScmeRoleVerified?: boolean;
  dedicatedSecretManagerDbSecretsBound?: boolean;
  vaultAndControlPlaneSecretsBound?: boolean;
  kmsKeyAndRuntimeIamVerified?: boolean;
  scmeSchemaMigrationsApplied?: boolean;
  liveInternalIngressAndZeroPublicIamVerified?: boolean;
  oidcInvokerBindingVerified?: boolean;
  tenantCredentialIsolationTestsPassed?: boolean;
  humanCommissioningApproved?: boolean;
  humanApprovalRef?: string;
}

export interface ScmeCommissioningGateCheck {
  readonly id: string;
  readonly groupId: ScmeGroupCriterionId;
  readonly category: 'DATABASE' | 'SECRETS_KMS' | 'NETWORK_IAM' | 'GOVERNANCE' | 'OPERATIONS';
  readonly passed: boolean;
  readonly evidenceClassification: EvidenceClassification;
  readonly commissioningStage: ScmeCommissioningStage;
  readonly detail: string;
  readonly remediation?: string;
  readonly failureCategory?: string | null;
}

export interface ScmeGroupedCriterionSummary {
  readonly groupId: ScmeGroupCriterionId;
  readonly title: string;
  readonly controlIds: readonly string[];
  readonly totalControls: number;
  readonly passedControls: number;
  readonly passed: boolean;
}

export interface ScmeCommissioningGateResult {
  readonly service: 'curriculum-scme';
  readonly passed: boolean;
  readonly status: 'COMMISSIONING_APPROVED_AND_VERIFIED' | 'NOT_COMMISSIONED_BLOCKED';
  readonly currentMaturityStage: ScmeCommissioningStage;
  readonly deploymentSeparatelyAuthorized: boolean;
  readonly totalChecks: number;
  readonly passedChecks: number;
  readonly failedChecks: number;
  readonly blockedReasons: string[];
  readonly securityViolations: string[];
  readonly checks: ScmeCommissioningGateCheck[];
  readonly controlToGroupMapping: readonly ScmeControlMappingEntry[];
  readonly groupedCriteriaSummary: readonly ScmeGroupedCriterionSummary[];
  readonly evaluatedAt: string;
}

export interface EvaluateScmeCommissioningGateOptions {
  readonly repoRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Deprecated untrusted boolean flags — NEVER trusted to pass any gate.
   * Supplying true values here triggers explicit rejection (`UNTRUSTED_BOOLEAN_EVIDENCE_REJECTED`).
   */
  readonly liveEvidence?: DeprecatedUntrustedScmeLiveEvidenceBooleans;
  /** Map of SCME GATE_* ID -> AuthenticatedReadinessEvidence or { evidenceId } */
  readonly authenticatedEvidenceByGate?: Readonly<
    Record<string, AuthenticatedReadinessEvidence | { readonly evidenceId: string } | unknown>
  >;
  readonly piamApprovalId?: string | null;
  readonly piamApprovalSource?: ScmePiamApprovalSource;
  readonly issuerRegistry?: TrustedEvidenceIssuerRegistry;
  readonly trustedSource?: TrustedEvidenceSource;
  readonly ledgerCorrelator?: EvidenceLedgerCorrelator;
  readonly revocationChecker?: EvidenceRevocationChecker;
  readonly replayGuard?: EvidenceReplayGuard;
  readonly expectedExecutionId?: string;
  readonly now?: Date;
}

const LIVE_SCME_GATE_BINDINGS: Readonly<
  Record<
    string,
    {
      readonly expectedResourceTypes: string[];
      readonly expectedResourceIdentity?: RegExp;
      readonly allowedIssuers: string[];
      readonly passedStage: ScmeCommissioningStage;
      readonly unverifiedStage: ScmeCommissioningStage;
      readonly defaultDetail: string;
      readonly remediation: string;
    }
  >
> = {
  GATE_01_DEDICATED_CLOUD_SQL_DB_ON_EXISTING_SHARED_CORE: {
    expectedResourceTypes: ['cloud_sql_database'],
    expectedResourceIdentity: /curriculum_scme/,
    allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER', 'SCME_VERIFIER'],
    passedStage: 'EVIDENCE_AUTHENTICATED',
    unverifiedStage: 'DECLARED',
    defaultDetail:
      'Dedicated database curriculum_scme on dedicated Cloud SQL PG17 instance curriculum-scme-postgres has no authenticated live inspection evidence.',
    remediation:
      'Provision dedicated private-IP Cloud SQL PG17 instance curriculum-scme-postgres and database curriculum_scme via provision-scme-cloud-sql.cloudbuild.yaml (human-approved) and attach signed live inspection evidence.'
  },
  GATE_02_DEDICATED_NON_OWNER_SCME_ROLE: {
    expectedResourceTypes: ['cloud_sql_role', 'postgresql_role'],
    expectedResourceIdentity: /scme_runtime_user/,
    allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER', 'SCME_VERIFIER'],
    passedStage: 'EVIDENCE_AUTHENTICATED',
    unverifiedStage: 'DECLARED',
    defaultDetail:
      'Dedicated non-owner role scme_runtime_user has no authenticated live privilege verification evidence.',
    remediation:
      'Create scme_runtime_user with least-privilege grants and attach signed inspection evidence.'
  },
  GATE_05_DEDICATED_SECRET_MANAGER_DB_SECRETS: {
    expectedResourceTypes: ['secret_manager_secret', 'secret_manager_access'],
    expectedResourceIdentity: /curriculum-scme-postgres-runtime-url/,
    allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER', 'SCME_VERIFIER'],
    passedStage: 'EVIDENCE_AUTHENTICATED',
    unverifiedStage: 'CONFIG_PRESENT',
    defaultDetail:
      'Dedicated Secret Manager DB secret curriculum-scme-postgres-runtime-url has no authenticated live runtime consumption evidence.',
    remediation:
      'Bind curriculum-scme-postgres-runtime-url and verify runtime consumption by scme-runtime SA with signed evidence.'
  },
  GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS: {
    expectedResourceTypes: ['secret_manager_secret', 'secret_manager_access'],
    expectedResourceIdentity: /curriculum-control-plane-secret|curriculum-scme-vault/,
    allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER', 'SCME_VERIFIER'],
    passedStage: 'EVIDENCE_AUTHENTICATED',
    unverifiedStage: 'CONFIG_PRESENT',
    defaultDetail:
      'curriculum-control-plane-secret is installed in Secret Manager, but live runtime consumption by scme-runtime is UNVERIFIED without authenticated evidence.',
    remediation:
      'Verify scme-runtime Secret Manager access to installed curriculum-control-plane-secret and SCME vault secrets with signed evidence (permission-denied inspection is an access limitation, never proof of absence).'
  },
  GATE_07_CLOUD_KMS_KEY_AND_RUNTIME_IAM: {
    expectedResourceTypes: ['cloud_kms_key'],
    expectedResourceIdentity: /scme|curriculum/i,
    allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER', 'SCME_VERIFIER'],
    passedStage: 'EVIDENCE_AUTHENTICATED',
    unverifiedStage: 'DECLARED',
    defaultDetail:
      'Cloud KMS master envelope key and encrypt/decrypt-only IAM binding for scme-runtime have no authenticated live inspection evidence.',
    remediation:
      'Inspect live Cloud KMS key ring and IAM bindings via read-only GCP API and supply signed evidence.'
  },
  GATE_08_SCME_SCHEMA_MIGRATIONS_APPLIED: {
    expectedResourceTypes: ['scme_schema_migration', 'cloud_sql_database'],
    expectedResourceIdentity: /curriculum_scme/,
    allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'SCME_VERIFIER'],
    passedStage: 'EVIDENCE_AUTHENTICATED',
    unverifiedStage: 'DECLARED',
    defaultDetail:
      'Dedicated SCME schema migrations against curriculum_scme have no authenticated execution evidence.',
    remediation:
      'Execute SCME schema migrations via approved Cloud Build job and attach signed verification evidence.'
  },
  GATE_09_INTERNAL_INGRESS_AND_ZERO_PUBLIC_IAM: {
    expectedResourceTypes: ['cloud_run_service', 'cloud_run_private_connectivity'],
    expectedResourceIdentity: /curriculum-scme/,
    allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER', 'PRIVATE_CONNECTIVITY_VERIFIER', 'SCME_VERIFIER'],
    passedStage: 'EVIDENCE_AUTHENTICATED',
    unverifiedStage: 'CONFIG_PRESENT',
    defaultDetail:
      'Cloud Run internal-only ingress (INGRESS_TRAFFIC_INTERNAL_ONLY) and zero public IAM invokers have no authenticated live GCP inspection evidence.',
    remediation:
      'Run independent Cloud Run v2 API ingress and IAM inspection for curriculum-scme and attach signed evidence.'
  },
  GATE_10_OIDC_INVOKER_BINDING_BACKEND_ONLY: {
    expectedResourceTypes: ['cloud_run_iam_policy', 'oidc_auth_verification', 'cloud_run_private_connectivity'],
    expectedResourceIdentity: /curriculum-scme/,
    allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER', 'PRIVATE_CONNECTIVITY_VERIFIER', 'SCME_VERIFIER'],
    passedStage: 'EVIDENCE_AUTHENTICATED',
    unverifiedStage: 'CONFIG_PRESENT',
    defaultDetail:
      'Backend-runtime-only OIDC invoker binding and live authenticated backend-to-SCME call test have no authenticated evidence.',
    remediation:
      'Verify Cloud Run IAM invoker allowlist and execute authenticated backend-runtime -> curriculum-scme OIDC call test with signed evidence.'
  },
  GATE_13_TENANT_CREDENTIAL_ISOLATION_TESTS_PASSED: {
    expectedResourceTypes: ['scme_tenant_isolation_test'],
    expectedResourceIdentity: /curriculum-scme/,
    allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'SCME_VERIFIER'],
    passedStage: 'EVIDENCE_AUTHENTICATED',
    unverifiedStage: 'DECLARED',
    defaultDetail:
      'Live tenant credential isolation operational tests have no authenticated execution evidence.',
    remediation:
      'Run live tenant credential isolation verification suite against commissioned SCME staging/prod and attach signed evidence.'
  }
};

export function validateScmeControlToGroupMappingIntegrity(
  mapping: readonly ScmeControlMappingEntry[] = SCME_CONTROL_TO_GROUP_MAPPING
): { readonly valid: boolean; readonly errors: string[] } {
  const errors: string[] = [];
  const validGroupIds = new Set(SCME_GROUPED_DOCUMENTATION_CRITERIA.map((g) => g.groupId));
  const seenControls = new Set<string>();
  const coveredGroups = new Set<ScmeGroupCriterionId>();

  if (mapping.length !== 15) {
    errors.push(`Expected exactly 15 SCME controls in mapping; found ${mapping.length}.`);
  }

  for (const entry of mapping) {
    if (seenControls.has(entry.controlId)) {
      errors.push(`Duplicate controlId in mapping: ${entry.controlId}`);
    }
    seenControls.add(entry.controlId);

    if (!validGroupIds.has(entry.groupId)) {
      errors.push(`Control ${entry.controlId} references unknown groupId "${entry.groupId}".`);
    } else {
      coveredGroups.add(entry.groupId);
    }
  }

  for (const g of SCME_GROUPED_DOCUMENTATION_CRITERIA) {
    if (!coveredGroups.has(g.groupId)) {
      errors.push(`Documentation group ${g.groupId} (${g.title}) has zero mapped source controls.`);
    }
  }

  return { valid: errors.length === 0, errors };
}

export function computeScmeEvidenceBundleHash(verifiedEvidenceIds: readonly string[]): string {
  const sorted = [...verifiedEvidenceIds].sort();
  return computeSha256Hex(canonicalizeJson({ service: 'curriculum-scme', evidenceIds: sorted }));
}

export function evaluateScmeCommissioningGate(
  options: EvaluateScmeCommissioningGateOptions = {}
): ScmeCommissioningGateResult {
  const repoRoot = options.repoRoot ?? process.cwd();
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const replayGuard = options.replayGuard ?? new InMemoryEvidenceReplayGuard();
  const securityViolations: string[] = [];

  // 1. Detect and explicitly reject untrusted caller override flags / booleans
  if (env.SCME_COMMISSIONING_APPROVED === 'true' || env._SCME_COMMISSIONING_APPROVED === 'true') {
    securityViolations.push(
      'UNTRUSTED_OVERRIDE_REJECTED: Environment variable SCME_COMMISSIONING_APPROVED/_SCME_COMMISSIONING_APPROVED=true is rejected. Commissioning requires cryptographically authenticated evidence and independently verified PIAM approval.'
    );
  }
  if (env._EXECUTE_DEPLOY === 'true' || env.EXECUTE_DEPLOY === 'true') {
    securityViolations.push(
      'UNTRUSTED_DEPLOY_OVERRIDE_REJECTED: Environment variable _EXECUTE_DEPLOY/EXECUTE_DEPLOY=true is rejected without separate deployment authorization.'
    );
  }
  if (options.liveEvidence && Object.values(options.liveEvidence).some((v) => v === true || (typeof v === 'string' && v.trim().length > 0 && v !== 'UNSET'))) {
    securityViolations.push(
      'UNTRUSTED_BOOLEAN_EVIDENCE_REJECTED: Caller-supplied boolean liveEvidence flags and bare humanApprovalRef strings are ignored and never satisfy SCME commissioning controls.'
    );
  }

  // 2. Inspect Cloud Build SCME pipeline defaults on disk (must stay false)
  const scmeCloudBuildPath = path.join(repoRoot, 'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml');
  const scmeCloudBuildContent = fs.existsSync(scmeCloudBuildPath)
    ? fs.readFileSync(scmeCloudBuildPath, 'utf8')
    : '';
  const safeCloudBuildDefaults =
    scmeCloudBuildContent.includes("_SCME_COMMISSIONING_APPROVED: 'false'") &&
    scmeCloudBuildContent.includes("_EXECUTE_DEPLOY: 'false'");
  if (!safeCloudBuildDefaults) {
    securityViolations.push(
      "UNSAFE_CLOUD_BUILD_DEFAULTS: deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml must retain _SCME_COMMISSIONING_APPROVED: 'false' and _EXECUTE_DEPLOY: 'false'."
    );
  }

  // 3. Read static repository files for the 5 structural repository checks
  const scmeServerPath = path.join(repoRoot, 'apps/scme/server.ts');
  const scmeServerContent = fs.existsSync(scmeServerPath)
    ? fs.readFileSync(scmeServerPath, 'utf8')
    : '';
  const scmeManifestPath = path.join(repoRoot, 'deploy/cloud-run/curriculum-scme-service.yaml');
  const scmeManifestContent = fs.existsSync(scmeManifestPath)
    ? fs.readFileSync(scmeManifestPath, 'utf8')
    : '';
  const provisionerPath = path.join(repoRoot, 'server/tenantDatabaseProvisioner.ts');
  const provisionerContent = fs.existsSync(provisionerPath) ? fs.readFileSync(provisionerPath, 'utf8') : '';

  const mappingByControlId = new Map(SCME_CONTROL_TO_GROUP_MAPPING.map((m) => [m.controlId, m]));
  const checks: ScmeCommissioningGateCheck[] = [];
  const verifiedLiveEvidenceIds: string[] = [];

  const evaluateLiveControl = (controlId: string): ScmeCommissioningGateCheck => {
    const mapEntry = mappingByControlId.get(controlId)!;
    const bindingSpec = LIVE_SCME_GATE_BINDINGS[controlId]!;
    const submitted = options.authenticatedEvidenceByGate?.[controlId];

    if (submitted === undefined || submitted === null) {
      return {
        id: controlId,
        groupId: mapEntry.groupId,
        category: mapEntry.category,
        passed: false,
        evidenceClassification: 'UNVERIFIED',
        commissioningStage: bindingSpec.unverifiedStage,
        detail: bindingSpec.defaultDetail,
        remediation: bindingSpec.remediation,
        failureCategory: null
      };
    }

    const evidenceId =
      typeof submitted === 'object' &&
      submitted !== null &&
      'evidenceId' in submitted &&
      typeof (submitted as { evidenceId?: unknown }).evidenceId === 'string'
        ? (submitted as { evidenceId: string }).evidenceId
        : undefined;

    const decision = verifyAuthenticatedReadinessEvidence({
      submittedEvidence:
        typeof submitted === 'object' &&
        submitted !== null &&
        Object.keys(submitted as Record<string, unknown>).length === 1 &&
        'evidenceId' in (submitted as Record<string, unknown>)
          ? undefined
          : submitted,
      evidenceId,
      binding: {
        gateId: controlId,
        gcpProjectId: CANONICAL_GCP_PROJECT_ID,
        gcpProjectNumber: CANONICAL_GCP_PROJECT_NUMBER,
        expectedResourceTypes: bindingSpec.expectedResourceTypes,
        expectedResourceIdentity: bindingSpec.expectedResourceIdentity,
        expectedExecutionId: options.expectedExecutionId,
        allowedIssuers: bindingSpec.allowedIssuers
      },
      issuerRegistry: options.issuerRegistry,
      trustedSource: options.trustedSource,
      ledgerCorrelator: options.ledgerCorrelator,
      revocationChecker: options.revocationChecker,
      replayGuard,
      now
    });

    if (decision.accepted && decision.verifiedEvidenceId) {
      verifiedLiveEvidenceIds.push(decision.verifiedEvidenceId);
      return {
        id: controlId,
        groupId: mapEntry.groupId,
        category: mapEntry.category,
        passed: true,
        evidenceClassification: 'LIVE_VERIFIED',
        commissioningStage: bindingSpec.passedStage,
        detail: `Cryptographically authenticated evidence ${decision.verifiedEvidenceId} verified (ledger ${decision.verifiedLedgerRecordId}).`,
        failureCategory: 'NONE'
      };
    }

    const accessLimitationNote =
      decision.failureCategory === 'PERMISSION_DENIED'
        ? ' [ACCESS_LIMITATION: PERMISSION_DENIED does NOT prove resource/secret absence]'
        : '';

    return {
      id: controlId,
      groupId: mapEntry.groupId,
      category: mapEntry.category,
      passed: false,
      evidenceClassification: decision.classification,
      commissioningStage: bindingSpec.unverifiedStage,
      detail: `${decision.failureReason ?? bindingSpec.defaultDetail}${accessLimitationNote}`,
      remediation: bindingSpec.remediation,
      failureCategory: decision.failureCategory
    };
  };

  // Evaluate controls 1..14 in canonical order
  checks.push(evaluateLiveControl('GATE_01_DEDICATED_CLOUD_SQL_DB_ON_EXISTING_SHARED_CORE'));
  checks.push(evaluateLiveControl('GATE_02_DEDICATED_NON_OWNER_SCME_ROLE'));

  // GATE_03 (Static)
  const zeroSupabaseFallback =
    scmeServerContent.length > 0 &&
    !scmeServerContent.includes('@supabase/supabase-js') &&
    !scmeServerContent.includes('SUPABASE_SERVICE_ROLE_KEY');
  checks.push({
    id: 'GATE_03_ZERO_SUPABASE_FALLBACK',
    groupId: 'GROUP_02',
    category: 'DATABASE',
    passed: zeroSupabaseFallback,
    evidenceClassification: zeroSupabaseFallback ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
    commissioningStage: zeroSupabaseFallback ? 'CONFIG_PRESENT' : 'DECLARED',
    detail: zeroSupabaseFallback
      ? 'apps/scme/server.ts structurally validated with zero Supabase runtime fallback.'
      : 'apps/scme/server.ts missing or contains forbidden Supabase fallback references.',
    remediation: zeroSupabaseFallback ? undefined : 'Remove all Supabase runtime fallback code from apps/scme/server.ts.'
  });

  // GATE_04 (Static)
  const separationGuardPresent =
    provisionerContent.includes('assertNotReservedScmeDatabaseResource') &&
    provisionerContent.includes('curriculum_scme');
  checks.push({
    id: 'GATE_04_STANDALONE_SCHOOL_DB_SEPARATION_GUARD',
    groupId: 'GROUP_01',
    category: 'DATABASE',
    passed: separationGuardPresent,
    evidenceClassification: separationGuardPresent ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
    commissioningStage: separationGuardPresent ? 'CONFIG_PRESENT' : 'DECLARED',
    detail: separationGuardPresent
      ? 'Standalone school-instance DB separation guard structurally validated in tenantDatabaseProvisioner.ts.'
      : 'Standalone school-instance DB separation guard missing.',
    remediation: separationGuardPresent ? undefined : 'Enforce assertNotReservedScmeDatabaseResource before DB provisioning.'
  });

  checks.push(evaluateLiveControl('GATE_05_DEDICATED_SECRET_MANAGER_DB_SECRETS'));
  checks.push(evaluateLiveControl('GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS'));
  checks.push(evaluateLiveControl('GATE_07_CLOUD_KMS_KEY_AND_RUNTIME_IAM'));
  checks.push(evaluateLiveControl('GATE_08_SCME_SCHEMA_MIGRATIONS_APPLIED'));
  checks.push(evaluateLiveControl('GATE_09_INTERNAL_INGRESS_AND_ZERO_PUBLIC_IAM'));
  checks.push(evaluateLiveControl('GATE_10_OIDC_INVOKER_BINDING_BACKEND_ONLY'));

  // GATE_11 (Static)
  const piamAndSodBound =
    scmeServerContent.includes('createStandaloneScmeAuthorizationMiddleware') &&
    scmeServerContent.includes('assertScmeNoAuditSigningPrivateKeyAccess');
  checks.push({
    id: 'GATE_11_PIAM_AND_AUDIT_SEPARATION_OF_DUTIES',
    groupId: 'GROUP_08',
    category: 'GOVERNANCE',
    passed: piamAndSodBound,
    evidenceClassification: piamAndSodBound ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
    commissioningStage: piamAndSodBound ? 'CONFIG_PRESENT' : 'DECLARED',
    detail: piamAndSodBound
      ? 'PIAM authorization middleware and fail-closed startup binding structurally validated in apps/scme/server.ts.'
      : 'PIAM authorization or fail-closed binding missing from apps/scme/server.ts.',
    remediation: piamAndSodBound ? undefined : 'Bind PIAM authorization middleware in apps/scme/server.ts.'
  });

  // GATE_12 (Static)
  const poolMaxMatch = scmeManifestContent.match(/name:\s*(?:PG_POOL_MAX|SCME_DB_POOL_MAX)[\s\S]*?value:\s*['"]?(\d+)['"]?/);
  const maxScaleMatch = scmeManifestContent.match(/autoscaling\.knative\.dev\/maxScale:\s*['"]?(\d+)['"]?/);
  const poolMax = poolMaxMatch ? Number(poolMaxMatch[1]) : NaN;
  const maxScale = maxScaleMatch ? Number(maxScaleMatch[1]) : NaN;
  const poolBudgetValid =
    Number.isFinite(poolMax) &&
    poolMax > 0 &&
    poolMax <= 3 &&
    Number.isFinite(maxScale) &&
    maxScale > 0 &&
    maxScale <= 6 &&
    poolMax * maxScale <= 18;
  checks.push({
    id: 'GATE_12_SHARED_CORE_CONNECTION_POOL_BUDGET',
    groupId: 'GROUP_01',
    category: 'OPERATIONS',
    passed: poolBudgetValid,
    evidenceClassification: poolBudgetValid ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
    commissioningStage: poolBudgetValid ? 'CONFIG_PRESENT' : 'DECLARED',
    detail: poolBudgetValid
      ? `Dedicated SCME DB pool budget structurally validated (PG_POOL_MAX=${poolMax}, maxScale=${maxScale}, total=${poolMax * maxScale}<=18).`
      : 'SCME Cloud Run manifest missing bounded PG_POOL_MAX (<=3) or maxScale (<=6).',
    remediation: poolBudgetValid ? undefined : 'Set PG_POOL_MAX <= 3 and maxScale <= 6 in curriculum-scme-service.yaml.'
  });

  checks.push(evaluateLiveControl('GATE_13_TENANT_CREDENTIAL_ISOLATION_TESTS_PASSED'));

  // GATE_14 (Static)
  const safeReadyzAndShutdown =
    scmeServerContent.includes("app.get('/readyz'") &&
    scmeServerContent.includes('SIGTERM') &&
    scmeServerContent.includes('SCME_SHUTTING_DOWN');
  checks.push({
    id: 'GATE_14_SAFE_READYZ_AND_GRACEFUL_SHUTDOWN',
    groupId: 'GROUP_08',
    category: 'OPERATIONS',
    passed: safeReadyzAndShutdown,
    evidenceClassification: safeReadyzAndShutdown ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
    commissioningStage: safeReadyzAndShutdown ? 'CONFIG_PRESENT' : 'DECLARED',
    detail: safeReadyzAndShutdown
      ? 'Safe /readyz probe and SIGTERM graceful drain structurally validated in apps/scme/server.ts.'
      : 'Safe /readyz or graceful SIGTERM shutdown missing from apps/scme/server.ts.',
    remediation: safeReadyzAndShutdown ? undefined : 'Implement safe /readyz and SIGTERM graceful shutdown in apps/scme/server.ts.'
  });

  // GATE_15 (Independently Retrievable & Cryptographically Verifiable PIAM Approval)
  const allPrior14Passed = checks.every((c) => c.passed);
  const expectedBundleHash =
    verifiedLiveEvidenceIds.length > 0
      ? computeScmeEvidenceBundleHash(verifiedLiveEvidenceIds)
      : undefined;

  const piamDecision = verifyScmePiamApproval({
    approvalId: options.piamApprovalId ?? null,
    piamApprovalSource: options.piamApprovalSource,
    issuerRegistry: options.issuerRegistry,
    revocationChecker: options.revocationChecker,
    expectedExecutionId: options.expectedExecutionId,
    expectedEvidenceBundleSha256: allPrior14Passed ? expectedBundleHash : undefined,
    now
  });

  const gate15Passed = piamDecision.verified && securityViolations.length === 0 && safeCloudBuildDefaults;
  checks.push({
    id: 'GATE_15_EXPLICIT_HUMAN_COMMISSIONING_APPROVAL',
    groupId: 'GROUP_09',
    category: 'GOVERNANCE',
    passed: gate15Passed,
    evidenceClassification: gate15Passed
      ? 'LIVE_VERIFIED'
      : piamDecision.verified
        ? 'FAILED'
        : piamDecision.classification,
    commissioningStage: gate15Passed ? 'PIAM_APPROVAL_VERIFIED' : 'DECLARED',
    detail: gate15Passed
      ? `Independently verified PIAM approval ${piamDecision.approvalId} by ${piamDecision.approverIdentity} (separate deployment authorization still required before deployment).`
      : securityViolations.length > 0 && piamDecision.verified
        ? `PIAM approval blocked due to security violation: ${securityViolations.join(' | ')}`
        : piamDecision.reason ?? 'Independently verified PIAM commissioning approval record is required.',
    remediation: gate15Passed
      ? undefined
      : 'Obtain a signed, active, non-revoked PIAM commissioning approval record with separation of duties correlated to the authenticated evidence bundle.',
    failureCategory: gate15Passed ? 'NONE' : piamDecision.failureCategory
  });

  // Build grouped 9-criterion summary
  const groupedCriteriaSummary: ScmeGroupedCriterionSummary[] =
    SCME_GROUPED_DOCUMENTATION_CRITERIA.map((group) => {
      const groupChecks = checks.filter((c) => c.groupId === group.groupId);
      const passedCount = groupChecks.filter((c) => c.passed).length;
      return {
        groupId: group.groupId,
        title: group.title,
        controlIds: groupChecks.map((c) => c.id),
        totalControls: groupChecks.length,
        passedControls: passedCount,
        passed: groupChecks.length > 0 && passedCount === groupChecks.length
      };
    });

  const passedChecks = checks.filter((c) => c.passed).length;
  const failedChecks = checks.length - passedChecks;
  const passed = failedChecks === 0 && securityViolations.length === 0;

  const blockedReasons = [
    ...securityViolations,
    ...checks.filter((c) => !c.passed).map((c) => `${c.id} (${c.groupId}): ${c.detail}`)
  ];

  // Determine honest overall maturity stage
  let currentMaturityStage: ScmeCommissioningStage = 'DECLARED';
  if (passed) {
    currentMaturityStage = 'COMMISSIONING_APPROVED';
  } else if (checks.some((c) => c.evidenceClassification === 'LIVE_VERIFIED')) {
    currentMaturityStage = 'EVIDENCE_AUTHENTICATED';
  } else if (checks.some((c) => c.evidenceClassification === 'STRUCTURALLY_VALIDATED')) {
    currentMaturityStage = 'CONFIG_PRESENT';
  }

  return {
    service: 'curriculum-scme',
    passed,
    status: passed ? 'COMMISSIONING_APPROVED_AND_VERIFIED' : 'NOT_COMMISSIONED_BLOCKED',
    currentMaturityStage,
    deploymentSeparatelyAuthorized: false,
    totalChecks: checks.length,
    passedChecks,
    failedChecks,
    blockedReasons,
    securityViolations,
    checks,
    controlToGroupMapping: SCME_CONTROL_TO_GROUP_MAPPING,
    groupedCriteriaSummary,
    evaluatedAt: now.toISOString()
  };
}

const isDirectCliExecution = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectCliExecution) {
  const result = evaluateScmeCommissioningGate({ env: process.env });
  const summary = {
    service: result.service,
    status: result.status,
    passed: result.passed,
    currentMaturityStage: result.currentMaturityStage,
    deploymentSeparatelyAuthorized: result.deploymentSeparatelyAuthorized,
    passedChecks: result.passedChecks,
    failedChecks: result.failedChecks,
    totalChecks: result.totalChecks,
    securityViolations: result.securityViolations,
    blockedReasons: result.blockedReasons,
    evaluatedAt: result.evaluatedAt
  };
  const output = JSON.stringify(summary, null, 2);
  if (result.passed) {
    process.stdout.write(`${output}\n`);
    process.exit(0);
  } else {
    process.stderr.write(`${output}\n`);
    process.exit(1);
  }
}
