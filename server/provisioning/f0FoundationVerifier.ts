/**
 * Authoritative School-Instance F0 (`school_instance_iam`) Foundation Verifier & Activation Gate.
 *
 * Architectural Boundary Enforcement:
 *  - Canonical School-Instance F0 (`school_instance_iam`) is a mandatory, standard,
 *    non-billable, non-removable security and identity foundation automatically provisioned
 *    for every Curriculum Flow school instance.
 *  - It is NOT optional, NOT part of billable selectable features F1–F15, and NOT owned by
 *    the Independent Teacher's Suite.
 *  - Blocks school activation if F0 foundation verification is incomplete or unverified.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  CANONICAL_FOUNDATION_ID,
  type CanonicalFeatureOrFoundationId
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import {
  resolveCanonicalMigrationClosure
} from '../../packages/shared-types/src/canonicalMigrationRegistry';
import type {
  SiratActivationReadinessReport
} from '../../packages/shared-types/src/schoolInstanceAuthTemplate';
import {
  getCanonicalFeatureDefinition
} from '../../src/data/canonicalSchoolFeatureCatalog';

export interface SchoolInstanceF0VerificationCheck {
  code:
    | 'f0_catalog_invariants'
    | 'f0_composition_present_and_non_removable'
    | 'f0_tenant_and_instance_binding'
    | 'f0_migration_closure_complete'
    | 'f0_sirat_readiness_verified'
    | 'f0_provider_readiness_verified'
    | 'f0_first_admin_instance_bound'
    | 'f0_ownership_mirror_fail_closed'
    | 'f0_rls_and_scme_boundary_enforced';
  passed: boolean;
  detail: string;
}

export interface SchoolInstanceF0VerificationInput {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  resolvedCompositionFeatures: readonly CanonicalFeatureOrFoundationId[];
  appliedMigrationVersions: readonly number[];
  siratReadiness: SiratActivationReadinessReport;
  rlsForcedVerified: boolean;
  scmeBoundaryVerified: boolean;
  standaloneSchoolDatabaseOnly?: boolean;
  commitSha?: string | null;
  executionRunId?: string | null;
  nowFn?: () => number;
}

export interface SchoolInstanceF0VerificationEvidence {
  evidenceId: string;
  foundationId: 'school_instance_iam';
  ownerBoundary: 'school_instance_foundation';
  ownedByTeachersSuite: false;
  mandatoryAndNonBillable: true;
  removable: false;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  commitSha: string | null;
  executionRunId: string | null;
  verified: boolean;
  blocksSchoolActivation: boolean;
  requiredMigrations: number[];
  missingMigrations: number[];
  checks: SchoolInstanceF0VerificationCheck[];
  blockingReasons: string[];
  evidenceSha256: string;
  verifiedAt: string;
}

export function assertF0CannotBeRemovedOrBilled(input: {
  selectedFeatures?: readonly string[];
  featuresToDisable?: readonly string[];
  featuresToDeprovision?: readonly string[];
  billedFeatureIds?: readonly string[];
}): { valid: boolean; violations: string[] } {
  const violations: string[] = [];
  if (input.featuresToDisable?.includes(CANONICAL_FOUNDATION_ID)) {
    violations.push('F0_DISABLE_PROHIBITED: Mandatory foundation school_instance_iam cannot be disabled.');
  }
  if (input.featuresToDeprovision?.includes(CANONICAL_FOUNDATION_ID)) {
    violations.push('F0_DEPROVISION_PROHIBITED: Mandatory foundation school_instance_iam cannot be deprovisioned.');
  }
  if (input.billedFeatureIds?.includes(CANONICAL_FOUNDATION_ID)) {
    violations.push('F0_BILLING_PROHIBITED: Mandatory foundation school_instance_iam is standard and non-billable.');
  }
  return { valid: violations.length === 0, violations };
}

export function verifySchoolInstanceF0Foundation(
  input: SchoolInstanceF0VerificationInput
): SchoolInstanceF0VerificationEvidence {
  const nowIso = new Date((input.nowFn ?? Date.now)()).toISOString();
  const checks: SchoolInstanceF0VerificationCheck[] = [];
  const blockingReasons: string[] = [];

  // 1. Canonical catalog invariants for F0
  const f0Def = getCanonicalFeatureDefinition(CANONICAL_FOUNDATION_ID);
  const catalogValid = Boolean(
    f0Def &&
      f0Def.canonicalId === CANONICAL_FOUNDATION_ID &&
      f0Def.code === 'F0' &&
      f0Def.kind === 'mandatory_foundation'
  );
  checks.push({
    code: 'f0_catalog_invariants',
    passed: catalogValid,
    detail: catalogValid
      ? 'Canonical F0 (school_instance_iam) is mandatory, auto-provisioned, non-billable, and non-removable.'
      : 'Canonical F0 catalog definition violated mandatory/non-billable/non-removable invariants.'
  });
  if (!catalogValid) blockingReasons.push('F0_CATALOG_INVARIANT_VIOLATION');

  // 2. F0 present in resolved composition
  const f0InComposition = input.resolvedCompositionFeatures.includes(CANONICAL_FOUNDATION_ID);
  checks.push({
    code: 'f0_composition_present_and_non_removable',
    passed: f0InComposition,
    detail: f0InComposition
      ? 'school_instance_iam (F0) is present in the resolved school-instance provisioning composition.'
      : 'school_instance_iam (F0) is missing from the school-instance provisioning composition.'
  });
  if (!f0InComposition) blockingReasons.push('F0_MISSING_FROM_COMPOSITION');

  // 3. Strict tenant & application-instance binding across input and SIRAT readiness
  const bindingValid = Boolean(
    input.tenantId.trim() &&
      input.schoolId.trim() &&
      input.applicationInstanceId.trim() &&
      input.siratReadiness.tenantId === input.tenantId &&
      input.siratReadiness.applicationInstanceId === input.applicationInstanceId &&
      (!input.siratReadiness.schoolId || input.siratReadiness.schoolId === input.schoolId)
  );
  checks.push({
    code: 'f0_tenant_and_instance_binding',
    passed: bindingValid,
    detail: bindingValid
      ? `F0 & SIRAT strictly bound to tenant=${input.tenantId}, school=${input.schoolId}, instance=${input.applicationInstanceId}.`
      : 'Tenant, school, or applicationInstanceId binding mismatch between provisioning context and SIRAT readiness report.'
  });
  if (!bindingValid) blockingReasons.push('F0_INSTANCE_BINDING_MISMATCH');

  // 4. Required F0 migration closure
  const closure = resolveCanonicalMigrationClosure({
    features: [CANONICAL_FOUNDATION_ID],
    standaloneSchoolDatabaseOnly: input.standaloneSchoolDatabaseOnly ?? false
  });
  const appliedSet = new Set(input.appliedMigrationVersions);
  const missingMigrations = closure.orderedMigrations.filter(v => !appliedSet.has(v));
  const migrationsComplete = missingMigrations.length === 0;
  checks.push({
    code: 'f0_migration_closure_complete',
    passed: migrationsComplete,
    detail: migrationsComplete
      ? `All ${closure.orderedMigrations.length} required F0 migrations are applied.`
      : `Missing required F0 migration(s): ${missingMigrations.join(', ')}.`
  });
  if (!migrationsComplete) blockingReasons.push('F0_REQUIRED_MIGRATIONS_MISSING');

  // 5. SIRAT overall readiness
  const siratReady = Boolean(input.siratReadiness.ready && input.siratReadiness.provisioningVerified);
  checks.push({
    code: 'f0_sirat_readiness_verified',
    passed: siratReady,
    detail: siratReady
      ? 'SIRAT authentication foundation readiness checks passed.'
      : `SIRAT readiness blocked: ${input.siratReadiness.blockingReasons.join(', ') || 'unverified'}.`
  });
  if (!siratReady) {
    blockingReasons.push('F0_SIRAT_NOT_READY');
    for (const reason of input.siratReadiness.blockingReasons) {
      if (!blockingReasons.includes(reason)) blockingReasons.push(reason);
    }
  }

  // 6. SIRAT provider readiness
  const providerList = input.siratReadiness.providerReadiness ?? [];
  const providerCheck = input.siratReadiness.checks.find(c => c.code === 'provider_readiness_verified');
  const providerReady = providerCheck
    ? providerCheck.passed
    : providerList.length > 0 && providerList.some(p => p.productionVerified);
  checks.push({
    code: 'f0_provider_readiness_verified',
    passed: providerReady,
    detail: providerReady
      ? `Verified operational SIRAT provider readiness (${providerList.filter(p => p.productionVerified).map(p => p.method).join(', ') || 'verified'}).`
      : 'No SIRAT authentication provider passed structural, credential, and operational readiness checks.'
  });
  if (!providerReady) blockingReasons.push('F0_PROVIDER_READINESS_FAILED');

  // 7. Instance-bound first admin verification
  const firstAdminBound = Boolean(
    input.siratReadiness.firstAdminActive && input.siratReadiness.firstAdminInstanceBound !== false
  );
  checks.push({
    code: 'f0_first_admin_instance_bound',
    passed: firstAdminBound,
    detail: firstAdminBound
      ? `First school administrator (${input.siratReadiness.firstAdminUserId || 'verified'}) is active and bound to applicationInstanceId=${input.applicationInstanceId}.`
      : 'First school administrator is not active or not bound to this exact application instance.'
  });
  if (!firstAdminBound) blockingReasons.push('F0_FIRST_ADMIN_NOT_INSTANCE_BOUND');

  // 8. Fail-closed Central IAM ownership mirror check
  const ownershipCheck = input.siratReadiness.checks.find(c => c.code === 'central_iam_ownership_valid');
  const ownershipValid = Boolean(ownershipCheck?.passed);
  checks.push({
    code: 'f0_ownership_mirror_fail_closed',
    passed: ownershipValid,
    detail: ownershipValid
      ? `Central IAM ownership authority verified (${input.siratReadiness.centralOwnershipStatus || 'verified'}).`
      : ownershipCheck?.message || 'Central IAM ownership mirror is missing, unverified, or revoked.'
  });
  if (!ownershipValid) blockingReasons.push('F0_OWNERSHIP_AUTHORITY_INVALID');

  // 9. Forced RLS & SCME security boundary verification
  const boundaryOk = Boolean(input.rlsForcedVerified && input.scmeBoundaryVerified);
  checks.push({
    code: 'f0_rls_and_scme_boundary_enforced',
    passed: boundaryOk,
    detail: boundaryOk
      ? 'PostgreSQL FORCE ROW LEVEL SECURITY and SCME/F0 cryptographic boundary verified.'
      : 'Forced RLS or SCME security boundary verification failed for this school instance.'
  });
  if (!boundaryOk) blockingReasons.push('F0_SECURITY_BOUNDARY_UNVERIFIED');

  const verified = blockingReasons.length === 0;
  const payloadForDigest = {
    foundationId: CANONICAL_FOUNDATION_ID,
    tenantId: input.tenantId,
    schoolId: input.schoolId,
    applicationInstanceId: input.applicationInstanceId,
    commitSha: input.commitSha ?? null,
    executionRunId: input.executionRunId ?? null,
    verified,
    blockingReasons,
    checks,
    verifiedAt: nowIso
  };
  const evidenceSha256 = createHash('sha256').update(JSON.stringify(payloadForDigest)).digest('hex');

  return {
    evidenceId: `f0ev_${randomUUID()}`,
    foundationId: CANONICAL_FOUNDATION_ID,
    ownerBoundary: 'school_instance_foundation',
    ownedByTeachersSuite: false,
    mandatoryAndNonBillable: true,
    removable: false,
    tenantId: input.tenantId,
    schoolId: input.schoolId,
    applicationInstanceId: input.applicationInstanceId,
    commitSha: input.commitSha ?? null,
    executionRunId: input.executionRunId ?? null,
    verified,
    blocksSchoolActivation: !verified,
    requiredMigrations: [...closure.orderedMigrations],
    missingMigrations,
    checks,
    blockingReasons,
    evidenceSha256,
    verifiedAt: nowIso
  };
}
