/**
 * Deterministic 9-Dimension ASAM/TDAA School-Instance Provisioning & Readiness Contract
 *
 * Establishes CF-HR (`cf_hr`, F3) as the canonical owner of school-local Automated Staff
 * Attendance Management (ASAM) / Twin-Device Attendance Assurance (TDAA), and evaluates
 * readiness across 9 explicit dimensions while strictly separating:
 *   - Provisioned (schema + runtime + durable persistence + isolation installed)
 *   - Commissioned (campus geofences, policy, onboarding/device commissioning complete)
 *   - Operational (production activation verified with live PostgreSQL durability)
 *
 * Pure and side-effect-free: never touches live cloud resources, never fabricates
 * operational readiness from manifest presence alone, and treats biometric/RFID
 * hardware corroboration as strictly optional.
 */

import {
  resolveCanonicalMigrationClosure,
  type BrokenStandaloneDependencyViolation
} from '../../packages/shared-types/src/canonicalMigrationRegistry';
import type {
  CanonicalFeatureOrFoundationId,
  DatabaseProvisioningStrategy
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';

export const ASAM_READINESS_CONTRACT_VERSION = 'asam-readiness-v1.0.0' as const;

export const ASAM_CANONICAL_OWNER_FEATURE_ID = 'cf_hr' as const;

export const ASAM_REQUIRED_SCHOOL_LOCAL_MIGRATIONS = [102, 108, 114] as const;
export const ASAM_CONTROL_PLANE_MIGRATION = 104 as const;

export const ASAM_REQUIRED_SCHOOL_LOCAL_TABLES = [
  'attendance.asam_policy_configs',
  'attendance.asam_campus_geofences',
  'attendance.asam_staff_profiles',
  'attendance.asam_devices',
  'attendance.asam_device_pairings',
  'attendance.asam_device_events',
  'attendance.asam_workstation_sessions',
  'attendance.asam_daily_records',
  'attendance.asam_exeat_records',
  'attendance.asam_leave_records',
  'attendance.asam_exceptions',
  'attendance.asam_disputes',
  'attendance.asam_corrections',
  'attendance.asam_fraud_signals',
  'attendance.asam_biometric_corroborations',
  'attendance.asam_commissioning_status',
  'attendance.asam_audit_logs',
  'attendance.asam_teacher_onboarding_otp_refs',
  'attendance.asam_location_consents',
  'attendance.asam_qr_commissioning_transactions',
  'attendance.asam_device_reassignments',
  'production.asam_durable_state_snapshots',
  'production.asam_device_nonces',
  'production.asam_attendance_outbox_events'
] as const;

export const ASAM_CONTROL_PLANE_ONLY_TABLES = [
  'control_plane.teacher_school_employment_associations',
  'control_plane.trcn_verification_evidence'
] as const;

export type AsamReadinessDimensionId =
  | 'feature_selection'
  | 'feature_entitlement'
  | 'migration_closure'
  | 'database_installation'
  | 'production_runtime_registration'
  | 'durable_persistence'
  | 'school_isolation'
  | 'commissioning'
  | 'production_activation';

export type AsamDimensionStatus = 'pass' | 'pending' | 'blocked' | 'not_applicable';

export interface AsamReadinessDimensionResult {
  readonly dimension: AsamReadinessDimensionId;
  readonly status: AsamDimensionStatus;
  readonly summary: string;
  readonly blockers: readonly string[];
  readonly evidence: Readonly<Record<string, unknown>>;
}

export type AsamLifecycleStage =
  | 'not_selected'
  | 'selected_not_provisioned'
  | 'schema_installed'
  | 'runtime_unavailable'
  | 'provisioned'
  | 'commissioning_incomplete'
  | 'commissioned'
  | 'operational';

export interface AsamProvisioningReadinessInput {
  readonly tenantId: string;
  readonly schoolInstanceId: string;
  readonly deploymentArchitecture: DatabaseProvisioningStrategy;
  readonly resolvedFeatures: readonly CanonicalFeatureOrFoundationId[];
  readonly cfHrEntitled: boolean;
  readonly optionalBiometricHardwareRequested?: boolean;
  readonly optionalBiometricHardwareConfigured?: boolean;
  readonly installedMigrations?: readonly number[];
  readonly verifiedSchoolLocalTables?: readonly string[];
  readonly forcedRlsVerified?: boolean;
  readonly runtimeRegistration?: {
    readonly mountedOnce: boolean;
    readonly basePath: string;
    readonly authContextEnforced: boolean;
    readonly demoSeedingDisabled: boolean;
  };
  readonly durablePersistence?: {
    readonly persistenceMode: 'postgresql' | 'transactional_test_store' | 'unavailable';
    readonly databaseReachable: boolean;
    readonly outboxConfigured: boolean;
    readonly pubsubTopic?: string;
    readonly fallbackToTestStoreBlocked: boolean;
  };
  readonly schoolIsolation?: {
    readonly tenantScopedRlsActive: boolean;
    readonly spoofedHeaderRejected: boolean;
    readonly crossSchoolReadBlocked: boolean;
  };
  readonly commissioning?: {
    readonly started?: boolean;
    readonly campusGeofenceConfigured: boolean;
    readonly policyConfigured: boolean;
    readonly adminCommissioningChecklistComplete: boolean;
    readonly commissionedAt?: string | null;
    readonly demoDataAbsent: boolean;
  };
  readonly productionActivation?: {
    readonly activated: boolean;
    readonly activatedAt?: string | null;
    readonly activatedBy?: string | null;
  };
}

export interface AsamProvisioningReadinessReport {
  readonly contractVersion: typeof ASAM_READINESS_CONTRACT_VERSION;
  readonly evaluatedAt: string;
  readonly tenantId: string;
  readonly schoolInstanceId: string;
  readonly ownerFeatureId: typeof ASAM_CANONICAL_OWNER_FEATURE_ID;
  readonly deploymentArchitecture: DatabaseProvisioningStrategy;
  readonly standaloneSchoolDatabaseOnly: boolean;
  readonly lifecycleStage: AsamLifecycleStage;
  readonly provisioned: boolean;
  readonly commissioned: boolean;
  readonly operational: boolean;
  readonly optionalCapabilities: {
    readonly biometricOrRfidHardwareRequested: boolean;
    readonly biometricOrRfidHardwareConfigured: boolean;
    readonly blocksCoreAsamReadiness: false;
  };
  readonly migrationClosureSummary: {
    readonly requiredAsamSchoolMigrations: readonly number[];
    readonly controlPlaneOnlyMigrationsExcluded: readonly number[];
    readonly orderedMigrationsCount: number;
    readonly brokenStandaloneDependencies: readonly BrokenStandaloneDependencyViolation[];
  };
  readonly dimensions: Readonly<Record<AsamReadinessDimensionId, AsamReadinessDimensionResult>>;
  readonly orderedDimensions: readonly AsamReadinessDimensionResult[];
  readonly blockers: readonly string[];
}

export function evaluateAsamProvisioningReadiness(
  input: AsamProvisioningReadinessInput
): AsamProvisioningReadinessReport {
  const evaluatedAt = new Date().toISOString();
  const standaloneSchoolDatabaseOnly = input.deploymentArchitecture !== 'shared_database';
  const cfHrSelected = input.resolvedFeatures.includes(ASAM_CANONICAL_OWNER_FEATURE_ID);

  const closure = resolveCanonicalMigrationClosure({
    features: input.resolvedFeatures,
    standaloneSchoolDatabaseOnly
  });

  // 1. feature_selection
  const featureSelection: AsamReadinessDimensionResult = cfHrSelected
    ? {
        dimension: 'feature_selection',
        status: 'pass',
        summary: 'CF-HR (cf_hr) is selected in the canonical school provisioning composition; ASAM/TDAA ownership resolved.',
        blockers: [],
        evidence: {
          ownerFeatureId: ASAM_CANONICAL_OWNER_FEATURE_ID,
          resolvedFeatureCount: input.resolvedFeatures.length
        }
      }
    : {
        dimension: 'feature_selection',
        status: 'not_applicable',
        summary: 'CF-HR (cf_hr) is not selected; ASAM/TDAA staff attendance is not provisioned or activated.',
        blockers: [],
        evidence: {
          ownerFeatureId: ASAM_CANONICAL_OWNER_FEATURE_ID,
          cfHrSelected: false
        }
      };

  // 2. feature_entitlement
  const featureEntitlement: AsamReadinessDimensionResult = !cfHrSelected
    ? {
        dimension: 'feature_entitlement',
        status: 'not_applicable',
        summary: 'Not applicable because CF-HR (cf_hr) is not selected.',
        blockers: [],
        evidence: { cfHrEntitled: input.cfHrEntitled }
      }
    : input.cfHrEntitled
      ? {
          dimension: 'feature_entitlement',
          status: 'pass',
          summary: 'School instance holds active commercial/feature entitlement for CF-HR (including school-local ASAM/TDAA).',
          blockers: [],
          evidence: { cfHrEntitled: true }
        }
      : {
          dimension: 'feature_entitlement',
          status: 'blocked',
          summary: 'CF-HR entitlement is absent or revoked; ASAM/TDAA activation is blocked.',
          blockers: ['CF-HR commercial/feature entitlement is not active for this school instance.'],
          evidence: { cfHrEntitled: false }
        };

  // 3. migration_closure
  const orderedSet = new Set<number>(closure.orderedMigrations);
  const missingClosureSchoolMigs = cfHrSelected
    ? ASAM_REQUIRED_SCHOOL_LOCAL_MIGRATIONS.filter(v => !orderedSet.has(v))
    : [];
  const controlPlane104IncorrectlyInStandalone =
    standaloneSchoolDatabaseOnly && orderedSet.has(ASAM_CONTROL_PLANE_MIGRATION);
  const sharedMissing104 =
    cfHrSelected && !standaloneSchoolDatabaseOnly && !orderedSet.has(ASAM_CONTROL_PLANE_MIGRATION);
  const migrationClosureBlockers: string[] = [];
  if (missingClosureSchoolMigs.length > 0) {
    migrationClosureBlockers.push(
      `Missing required ASAM school-local migration(s) in closure: [${missingClosureSchoolMigs.join(', ')}].`
    );
  }
  if (controlPlane104IncorrectlyInStandalone) {
    migrationClosureBlockers.push(
      `Control-plane-only migration ${ASAM_CONTROL_PLANE_MIGRATION} must be excluded from standalone school database closures.`
    );
  }
  if (sharedMissing104) {
    migrationClosureBlockers.push(
      `Shared database closure missing migration ${ASAM_CONTROL_PLANE_MIGRATION}.`
    );
  }
  const asamVersionSet = new Set<number>([...ASAM_REQUIRED_SCHOOL_LOCAL_MIGRATIONS, ASAM_CONTROL_PLANE_MIGRATION]);
  const asamBrokenStandaloneDeps = closure.brokenStandaloneDependencies.filter(
    d => asamVersionSet.has(d.migrationVersion) || asamVersionSet.has(d.excludedDependencyVersion)
  );
  if (asamBrokenStandaloneDeps.length > 0) {
    migrationClosureBlockers.push(
      `Broken ASAM standalone migration dependencies: ${asamBrokenStandaloneDeps
        .map(d => `${d.migrationVersion}->${d.excludedDependencyVersion}`)
        .join(', ')}.`
    );
  }

  const migrationClosure: AsamReadinessDimensionResult = !cfHrSelected
    ? {
        dimension: 'migration_closure',
        status: 'not_applicable',
        summary: 'CF-HR is not selected; ASAM migrations are excluded from closure.',
        blockers: [],
        evidence: {
          standaloneSchoolDatabaseOnly,
          asamMigrationsInClosure: ASAM_REQUIRED_SCHOOL_LOCAL_MIGRATIONS.filter(v => orderedSet.has(v))
        }
      }
    : migrationClosureBlockers.length === 0
      ? {
          dimension: 'migration_closure',
          status: 'pass',
          summary: standaloneSchoolDatabaseOnly
            ? 'Standalone school DB migration closure cleanly includes [102, 108, 114] and excludes control-plane-only [104] with zero broken ASAM dependencies.'
            : 'Shared DB migration closure cleanly includes [102, 104, 108, 114] with full deterministic dependency ordering.',
          blockers: [],
          evidence: {
            standaloneSchoolDatabaseOnly,
            requiredAsamSchoolMigrations: [...ASAM_REQUIRED_SCHOOL_LOCAL_MIGRATIONS],
            excludedControlPlaneOnlyMigrations: closure.excludedControlPlaneOnlyMigrations,
            brokenStandaloneDependencies: asamBrokenStandaloneDeps
          }
        }
      : {
          dimension: 'migration_closure',
          status: 'blocked',
          summary: 'ASAM migration closure failed integrity validation.',
          blockers: migrationClosureBlockers,
          evidence: {
            standaloneSchoolDatabaseOnly,
            missingClosureSchoolMigs,
            brokenStandaloneDependencies: asamBrokenStandaloneDeps
          }
        };

  // 4. database_installation
  const installedSet = new Set<number>(input.installedMigrations ?? []);
  const verifiedTableSet = new Set<string>(input.verifiedSchoolLocalTables ?? []);
  const missingInstalledMigs = ASAM_REQUIRED_SCHOOL_LOCAL_MIGRATIONS.filter(v => !installedSet.has(v));
  const missingInstalledTables = ASAM_REQUIRED_SCHOOL_LOCAL_TABLES.filter(t => !verifiedTableSet.has(t));
  const dbInstallProvided =
    input.installedMigrations !== undefined || input.verifiedSchoolLocalTables !== undefined;

  let databaseInstallation: AsamReadinessDimensionResult;
  if (!cfHrSelected) {
    databaseInstallation = {
      dimension: 'database_installation',
      status: 'not_applicable',
      summary: 'CF-HR is not selected; ASAM database objects are not required.',
      blockers: [],
      evidence: {}
    };
  } else if (!dbInstallProvided) {
    databaseInstallation = {
      dimension: 'database_installation',
      status: 'pending',
      summary: 'ASAM database migrations and tables have not yet been verified as installed.',
      blockers: ['Database installation evidence for migrations [102, 108, 114] has not been recorded.'],
      evidence: {
        expectedMigrations: [...ASAM_REQUIRED_SCHOOL_LOCAL_MIGRATIONS],
        expectedTableCount: ASAM_REQUIRED_SCHOOL_LOCAL_TABLES.length
      }
    };
  } else {
    const dbBlockers: string[] = [];
    if (missingInstalledMigs.length > 0) {
      dbBlockers.push(`Unapplied ASAM school-local migrations: [${missingInstalledMigs.join(', ')}].`);
    }
    if (input.verifiedSchoolLocalTables !== undefined && missingInstalledTables.length > 0) {
      dbBlockers.push(`Missing ASAM school-local tables (${missingInstalledTables.length}): ${missingInstalledTables.slice(0, 5).join(', ')}.`);
    }
    if (input.forcedRlsVerified === false) {
      dbBlockers.push('Forced Row-Level Security verification failed on ASAM tables.');
    }
    databaseInstallation =
      dbBlockers.length === 0
        ? {
            dimension: 'database_installation',
            status: 'pass',
            summary: 'All required ASAM school-local migrations [102, 108, 114] and tables are installed with Forced RLS.',
            blockers: [],
            evidence: {
              installedAsamMigrations: ASAM_REQUIRED_SCHOOL_LOCAL_MIGRATIONS.filter(v => installedSet.has(v)),
              verifiedTableCount: ASAM_REQUIRED_SCHOOL_LOCAL_TABLES.length - missingInstalledTables.length,
              forcedRlsVerified: input.forcedRlsVerified ?? true
            }
          }
        : {
            dimension: 'database_installation',
            status: 'blocked',
            summary: 'ASAM database installation is incomplete.',
            blockers: dbBlockers,
            evidence: {
              missingInstalledMigs,
              missingInstalledTableCount: missingInstalledTables.length,
              forcedRlsVerified: input.forcedRlsVerified ?? null
            }
          };
  }

  // 5. production_runtime_registration
  let productionRuntimeRegistration: AsamReadinessDimensionResult;
  if (!cfHrSelected) {
    productionRuntimeRegistration = {
      dimension: 'production_runtime_registration',
      status: 'not_applicable',
      summary: 'CF-HR is not selected; ASAM runtime endpoints are not required for this school instance.',
      blockers: [],
      evidence: {}
    };
  } else if (!input.runtimeRegistration) {
    productionRuntimeRegistration = {
      dimension: 'production_runtime_registration',
      status: 'pending',
      summary: 'Production backend ASAM router registration has not been verified.',
      blockers: ['Production ASAM router registration evidence is missing.'],
      evidence: {}
    };
  } else {
    const rt = input.runtimeRegistration;
    const rtBlockers: string[] = [];
    if (!rt.mountedOnce) rtBlockers.push('ASAM router is not mounted cleanly once in production runtime.');
    if (!rt.authContextEnforced) rtBlockers.push('Production ASAM routes do not enforce verified authenticated tenant context.');
    if (!rt.demoSeedingDisabled) rtBlockers.push('Demo ASAM school seeding must be disabled in production.');
    productionRuntimeRegistration =
      rtBlockers.length === 0
        ? {
            dimension: 'production_runtime_registration',
            status: 'pass',
            summary: `ASAM router mounted once at '${rt.basePath}' with verified auth enforcement and demo seeding disabled.`,
            blockers: [],
            evidence: rt
          }
        : {
            dimension: 'production_runtime_registration',
            status: 'blocked',
            summary: 'Production ASAM runtime registration failed security or mount checks.',
            blockers: rtBlockers,
            evidence: rt
          };
  }

  // 6. durable_persistence
  let durablePersistence: AsamReadinessDimensionResult;
  if (!cfHrSelected) {
    durablePersistence = {
      dimension: 'durable_persistence',
      status: 'not_applicable',
      summary: 'CF-HR is not selected; ASAM durable persistence is not required for this school instance.',
      blockers: [],
      evidence: {}
    };
  } else if (!input.durablePersistence) {
    durablePersistence = {
      dimension: 'durable_persistence',
      status: 'pending',
      summary: 'Durable PostgreSQL persistence and outbox readiness have not been verified.',
      blockers: ['Durable persistence verification evidence is missing.'],
      evidence: {}
    };
  } else {
    const dp = input.durablePersistence;
    const dpBlockers: string[] = [];
    if (dp.persistenceMode !== 'postgresql') {
      dpBlockers.push(`ASAM persistenceMode is '${dp.persistenceMode}'; production requires 'postgresql' (never test store).`);
    }
    if (!dp.databaseReachable) {
      dpBlockers.push('PostgreSQL database backing ASAM durable persistence is unreachable.');
    }
    if (!dp.fallbackToTestStoreBlocked) {
      dpBlockers.push('Silent fallback to TransactionalTestAsamStore is not blocked in production.');
    }
    if (!dp.outboxConfigured) {
      dpBlockers.push('ASAM transactional outbox dispatcher is not configured.');
    }
    durablePersistence =
      dpBlockers.length === 0
        ? {
            dimension: 'durable_persistence',
            status: 'pass',
            summary: 'Durable PostgreSQL repository and transactional outbox are active with fail-closed test-store protection.',
            blockers: [],
            evidence: {
              persistenceMode: dp.persistenceMode,
              databaseReachable: dp.databaseReachable,
              outboxConfigured: dp.outboxConfigured,
              pubsubTopic: dp.pubsubTopic ?? 'curriculum-attendance-events',
              fallbackToTestStoreBlocked: dp.fallbackToTestStoreBlocked
            }
          }
        : {
            dimension: 'durable_persistence',
            status: 'blocked',
            summary: 'ASAM durable persistence failed production durability requirements.',
            blockers: dpBlockers,
            evidence: dp
          };
  }

  // 7. school_isolation
  let schoolIsolation: AsamReadinessDimensionResult;
  if (!cfHrSelected) {
    schoolIsolation = {
      dimension: 'school_isolation',
      status: 'not_applicable',
      summary: 'CF-HR is not selected; ASAM school isolation check is not applicable.',
      blockers: [],
      evidence: {}
    };
  } else if (!input.schoolIsolation) {
    schoolIsolation = {
      dimension: 'school_isolation',
      status: 'pending',
      summary: 'School-instance isolation invariants have not yet been verified.',
      blockers: ['School isolation verification evidence is missing.'],
      evidence: {}
    };
  } else {
    const iso = input.schoolIsolation;
    const isoBlockers: string[] = [];
    if (!iso.tenantScopedRlsActive) isoBlockers.push('Tenant-scoped Forced RLS is not verified active.');
    if (!iso.spoofedHeaderRejected) isoBlockers.push('Spoofed cross-tenant header rejection is not verified.');
    if (!iso.crossSchoolReadBlocked) isoBlockers.push('Cross-school attendance read isolation is not verified.');
    schoolIsolation =
      isoBlockers.length === 0
        ? {
            dimension: 'school_isolation',
            status: 'pass',
            summary: 'Tenant-scoped Forced RLS, verified principal binding, and cross-school isolation are verified.',
            blockers: [],
            evidence: iso
          }
        : {
            dimension: 'school_isolation',
            status: 'blocked',
            summary: 'School isolation checks failed.',
            blockers: isoBlockers,
            evidence: iso
          };
  }

  // 8. commissioning
  let commissioning: AsamReadinessDimensionResult;
  if (!cfHrSelected) {
    commissioning = {
      dimension: 'commissioning',
      status: 'not_applicable',
      summary: 'CF-HR is not selected; ASAM school commissioning is not applicable.',
      blockers: [],
      evidence: {}
    };
  } else if (!input.commissioning) {
    commissioning = {
      dimension: 'commissioning',
      status: 'pending',
      summary: 'School-specific ASAM commissioning (campus geofences, policy, device pairing) has not started.',
      blockers: ['School commissioning prerequisites (geofence, attendance policy, checklist) are not yet completed.'],
      evidence: { started: false }
    };
  } else {
    const cm = input.commissioning;
    const cmBlockers: string[] = [];
    if (!cm.campusGeofenceConfigured) cmBlockers.push('School campus geofence polygon is not configured.');
    if (!cm.policyConfigured) cmBlockers.push('School staff attendance policy is not configured.');
    if (!cm.adminCommissioningChecklistComplete) cmBlockers.push('Administrative ASAM commissioning checklist is incomplete.');
    if (!cm.demoDataAbsent) cmBlockers.push('Fictional/demo ASAM school records must not be present in commissioned school instances.');
    commissioning =
      cmBlockers.length === 0
        ? {
            dimension: 'commissioning',
            status: 'pass',
            summary: 'School-specific ASAM commissioning is complete (campus geofences, policy, checklist verified, zero demo data).',
            blockers: [],
            evidence: cm
          }
        : {
            dimension: 'commissioning',
            status: cm.started ? 'blocked' : 'pending',
            summary: cm.started
              ? 'ASAM commissioning is in progress with remaining prerequisites.'
              : 'ASAM is provisioned/awaiting school-specific commissioning.',
            blockers: cmBlockers,
            evidence: cm
          };
  }

  // 9. production_activation
  const provisioned =
    featureSelection.status === 'pass' &&
    featureEntitlement.status === 'pass' &&
    migrationClosure.status === 'pass' &&
    databaseInstallation.status === 'pass' &&
    productionRuntimeRegistration.status === 'pass' &&
    durablePersistence.status === 'pass' &&
    schoolIsolation.status === 'pass';

  const commissioned = provisioned && commissioning.status === 'pass';

  let productionActivation: AsamReadinessDimensionResult;
  if (!cfHrSelected) {
    productionActivation = {
      dimension: 'production_activation',
      status: 'not_applicable',
      summary: 'CF-HR is not selected; ASAM production activation is not applicable.',
      blockers: [],
      evidence: {}
    };
  } else if (!commissioned) {
    productionActivation = {
      dimension: 'production_activation',
      status: 'blocked',
      summary: 'Production activation cannot proceed until provisioning and school commissioning are both complete.',
      blockers: ['Provisioning and commissioning must both pass before ASAM production activation.'],
      evidence: {
        provisioned,
        commissioned,
        requestedActivation: Boolean(input.productionActivation?.activated)
      }
    };
  } else if (input.productionActivation?.activated) {
    productionActivation = {
      dimension: 'production_activation',
      status: 'pass',
      summary: 'ASAM/TDAA is provisioned, commissioned, and activated for live school attendance operations.',
      blockers: [],
      evidence: {
        activated: true,
        activatedAt: input.productionActivation.activatedAt ?? null,
        activatedBy: input.productionActivation.activatedBy ?? null
      }
    };
  } else {
    productionActivation = {
      dimension: 'production_activation',
      status: 'pending',
      summary: 'ASAM/TDAA is provisioned and commissioned, awaiting explicit school production activation.',
      blockers: ['Explicit school production activation has not been recorded yet.'],
      evidence: { activated: false }
    };
  }

  const operational = commissioned && productionActivation.status === 'pass';

  let lifecycleStage: AsamLifecycleStage;
  if (!cfHrSelected || featureEntitlement.status === 'blocked') {
    lifecycleStage = 'not_selected';
  } else if (operational) {
    lifecycleStage = 'operational';
  } else if (commissioned) {
    lifecycleStage = 'commissioned';
  } else if (provisioned) {
    lifecycleStage = input.commissioning?.started ? 'commissioning_incomplete' : 'provisioned';
  } else if (
    databaseInstallation.status === 'pass' &&
    (productionRuntimeRegistration.status === 'blocked' || durablePersistence.status === 'blocked')
  ) {
    lifecycleStage = 'runtime_unavailable';
  } else if (databaseInstallation.status === 'pass') {
    lifecycleStage = 'schema_installed';
  } else {
    lifecycleStage = 'selected_not_provisioned';
  }

  const dimensions: Record<AsamReadinessDimensionId, AsamReadinessDimensionResult> = {
    feature_selection: featureSelection,
    feature_entitlement: featureEntitlement,
    migration_closure: migrationClosure,
    database_installation: databaseInstallation,
    production_runtime_registration: productionRuntimeRegistration,
    durable_persistence: durablePersistence,
    school_isolation: schoolIsolation,
    commissioning,
    production_activation: productionActivation
  };

  const orderedDimensions: AsamReadinessDimensionResult[] = [
    featureSelection,
    featureEntitlement,
    migrationClosure,
    databaseInstallation,
    productionRuntimeRegistration,
    durablePersistence,
    schoolIsolation,
    commissioning,
    productionActivation
  ];

  const blockers = orderedDimensions.flatMap(d => d.blockers);

  return {
    contractVersion: ASAM_READINESS_CONTRACT_VERSION,
    evaluatedAt,
    tenantId: input.tenantId,
    schoolInstanceId: input.schoolInstanceId,
    ownerFeatureId: ASAM_CANONICAL_OWNER_FEATURE_ID,
    deploymentArchitecture: input.deploymentArchitecture,
    standaloneSchoolDatabaseOnly,
    lifecycleStage,
    provisioned,
    commissioned,
    operational,
    optionalCapabilities: {
      biometricOrRfidHardwareRequested: Boolean(input.optionalBiometricHardwareRequested),
      biometricOrRfidHardwareConfigured: Boolean(input.optionalBiometricHardwareConfigured),
      blocksCoreAsamReadiness: false
    },
    migrationClosureSummary: {
      requiredAsamSchoolMigrations: [...ASAM_REQUIRED_SCHOOL_LOCAL_MIGRATIONS],
      controlPlaneOnlyMigrationsExcluded: closure.excludedControlPlaneOnlyMigrations,
      orderedMigrationsCount: closure.orderedMigrations.length,
      brokenStandaloneDependencies: closure.brokenStandaloneDependencies
    },
    dimensions,
    orderedDimensions,
    blockers
  };
}
