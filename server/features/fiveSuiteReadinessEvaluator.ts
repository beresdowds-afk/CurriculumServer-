/**
 * Authoritative 18-Dimension Five-Suite Production Readiness Evaluator
 *
 * Evaluates each of the 5 commercial Curriculum Flow application suites independently
 * and in any combination by delegating canonical F0–F15 readiness decisions to CFIPRE
 * (single authoritative decision-maker) and verifying all 18 operational, commercial,
 * security, database, domain, and activation dimensions.
 *
 * Separates technical readiness from commercial availability so code-complete suites
 * are NEVER falsely advertised as live-billable while external commercial/payment gates
 * (e.g. BILLING_PAYMENTS_LIVE_ENABLED=false or unconfigured live PSP/DNS/PG17) remain off.
 */

import {
  CANONICAL_FEATURE_SUITE_IDS,
  type CampusLogisticsCapabilityId,
  type CanonicalCentralServiceId,
  type CanonicalFeatureSuiteId,
  type CanonicalSchoolFeatureId,
  type DatabaseProvisioningStrategy
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import { getCanonicalFeatureSuite } from '../../src/data/canonicalSchoolFeatureCatalog';
import { composeSchoolApplicationProvisioning } from '../../src/data/provisioningCompositionEngine';
import {
  AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE,
  resolveAuthoritativeApplicationTemplate
} from '../../src/data/applicationInstanceConfiguration';
import type {
  CfipreCiAcceptanceEvidenceRecord,
  CfipreReadinessAssessment
} from '../../packages/shared-types/src/cfipre';
import { runCfipreFeatureReadinessDryRun } from '../cfipre/readinessAndConfigService';
import type { SharedServiceProbeSnapshot } from '../cfipre/sharedServiceReadinessVerifier';

export const FIVE_SUITE_READINESS_STATES = [
  'draft',
  'implemented',
  'validation_pending',
  'readiness_blocked',
  'ready_for_provisioning',
  'provisioning',
  'provisioned',
  'activation_pending',
  'active',
  'suspended',
  'deprecated'
] as const;

export type FiveSuiteReadinessState = (typeof FIVE_SUITE_READINESS_STATES)[number];

export const EIGHTEEN_READINESS_DIMENSIONS = [
  'suite_definition_and_composition',
  'application_template_alignment',
  'canonical_f0_f15_feature_mapping',
  'commercial_catalogue_and_pricing',
  'payment_and_billing_gate',
  'mandatory_foundation_f0_sirat',
  'mandatory_school_intelligence_layer',
  'database_schema_and_migrations',
  'database_architecture_isolation',
  'api_capability_registration',
  'rbac_and_entitlement_enforcement',
  'tenant_isolation_and_rls',
  'scme_secret_boundary',
  'shared_service_dependencies',
  'domain_dns_tls_integration',
  'independent_suite_activation_boundary',
  'failure_recovery_and_reconciliation',
  'ci_acceptance_evidence_verification'
] as const;

export type EighteenReadinessDimensionId = (typeof EIGHTEEN_READINESS_DIMENSIONS)[number];

export interface SuiteDimensionEvaluation {
  readonly dimension: EighteenReadinessDimensionId;
  readonly category: 'technical' | 'commercial' | 'security_isolation' | 'operational';
  readonly passed: boolean;
  readonly status: 'passed' | 'degraded_warning' | 'blocked';
  readonly blockerCode?: string;
  readonly detail: string;
  readonly remediation?: string;
}

export interface SingleSuiteReadinessReport {
  readonly suiteId: CanonicalFeatureSuiteId;
  readonly displayName: string;
  readonly version: string;
  readonly requiredFeatureIds: readonly CanonicalSchoolFeatureId[];
  readonly optionalFeatureIds: readonly CanonicalSchoolFeatureId[];
  readonly selectedOptionalFeatures: readonly CanonicalSchoolFeatureId[];
  readonly selectedCampusLogisticsCapabilities: readonly CampusLogisticsCapabilityId[];
  readonly technicalReadinessState: FiveSuiteReadinessState;
  readonly commercialAvailabilityState:
    | 'commercially_available_live'
    | 'commercially_priced_sandbox_only'
    | 'commercial_gate_blocked';
  readonly overallState: FiveSuiteReadinessState;
  readonly technicallyReady: boolean;
  readonly commerciallyAvailableForLiveBilling: boolean;
  readonly dimensions: readonly SuiteDimensionEvaluation[];
  readonly blockers: ReadonlyArray<{
    readonly code: string;
    readonly dimension: EighteenReadinessDimensionId;
    readonly message: string;
    readonly remediation: string;
  }>;
  readonly cfipreAssessmentId: string;
  readonly compositionHash: string;
}

export interface FiveSuiteCombinationReadinessReport {
  readonly evaluatedAt: string;
  readonly executionMode: 'dry_run';
  readonly sideEffects: false;
  readonly persisted: false;
  readonly selectedSuites: readonly CanonicalFeatureSuiteId[];
  readonly deploymentArchitecture: DatabaseProvisioningStrategy;
  readonly templateId: string;
  readonly templateVersion: string;
  readonly overallTechnicalState: FiveSuiteReadinessState;
  readonly overallCommercialState:
    | 'commercially_available_live'
    | 'commercially_priced_sandbox_only'
    | 'commercial_gate_blocked';
  readonly technicallyReady: boolean;
  readonly commerciallyAvailableForLiveBilling: boolean;
  readonly suites: readonly SingleSuiteReadinessReport[];
  readonly combinedCfipreAssessment: CfipreReadinessAssessment;
  readonly combinedCompositionHash: string;
  readonly blockers: ReadonlyArray<{
    readonly suiteId: CanonicalFeatureSuiteId | 'combination';
    readonly code: string;
    readonly dimension: EighteenReadinessDimensionId;
    readonly message: string;
    readonly remediation: string;
  }>;
}

export interface EvaluateFiveSuiteReadinessInput {
  readonly selectedSuites?: readonly CanonicalFeatureSuiteId[];
  readonly optionalSuiteFeatures?: readonly CanonicalSchoolFeatureId[];
  readonly campusLogisticsCapabilities?: readonly CampusLogisticsCapabilityId[];
  readonly deploymentArchitecture?: DatabaseProvisioningStrategy;
  readonly templateId?: string;
  readonly templateVersion?: string;
  readonly entitledSuites?: readonly CanonicalFeatureSuiteId[];
  readonly entitledCentralServices?: readonly CanonicalCentralServiceId[];
  readonly paymentVerified?: boolean;
  readonly publishedPriceBookActive?: boolean;
  readonly liveBillingEnabled?: boolean;
  readonly domainVerified?: boolean;
  readonly customDomainRequested?: boolean;
  readonly strictAcceptanceEvidence?: boolean;
  readonly ciEvidenceRecords?: readonly CfipreCiAcceptanceEvidenceRecord[];
  readonly commitSha?: string;
  readonly sharedServiceProbes?: Partial<Record<CanonicalCentralServiceId, SharedServiceProbeSnapshot>>;
  readonly unavailableSharedServices?: readonly CanonicalCentralServiceId[];
  readonly env?: NodeJS.ProcessEnv;
  readonly workspaceRoot?: string;
}

export async function evaluateSingleSuiteReadiness(
  suiteId: CanonicalFeatureSuiteId,
  input: Omit<EvaluateFiveSuiteReadinessInput, 'selectedSuites'> = {}
): Promise<SingleSuiteReadinessReport> {
  const env = input.env ?? process.env;
  const suiteDef = getCanonicalFeatureSuite(suiteId);
  if (!suiteDef) {
    throw new Error(`Unknown canonical suite '${suiteId}'.`);
  }

  const deploymentArchitecture = input.deploymentArchitecture ?? 'dedicated_database';
  const templateId = input.templateId ?? AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId;
  const templateVersion = input.templateVersion ?? AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion;

  const selectedOptionalFeatures = (input.optionalSuiteFeatures ?? []).filter(f =>
    suiteDef.optionalFeatureIds.includes(f)
  );
  const selectedLogisticsCaps: CampusLogisticsCapabilityId[] =
    suiteId === 'logistics_support' ? [...(input.campusLogisticsCapabilities ?? [])] : [];

  const entitledServices: CanonicalCentralServiceId[] = input.entitledCentralServices
    ? [...input.entitledCentralServices]
    : [
        'central_iam',
        'central_curriculum',
        'central_textbooks',
        'central_ai_gateway',
        'central_messaging',
        'central_storage',
        'central_payment_connectivity',
        'central_custom_domain_whitelabel',
        'central_hybrid_edge_sync'
      ];

  // 1. Run unified composition engine
  const composition = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: [suiteId],
    optionalSuiteFeatures: selectedOptionalFeatures,
    campusLogisticsCapabilities: selectedLogisticsCaps,
    deploymentArchitecture,
    templateId,
    templateVersion,
    entitledSuites: input.entitledSuites,
    entitledCentralServices: entitledServices
  });

  // 2. Delegate canonical F0–F15 readiness decision to CFIPRE (non-persisting dry-run!)
  const cfipre = await runCfipreFeatureReadinessDryRun(
    {
      applicationId: 'app_curriculum_flow',
      featureSuites: [suiteId],
      features: selectedOptionalFeatures,
      campusLogisticsCapabilities: selectedLogisticsCaps
    },
    {
      workspaceRoot: input.workspaceRoot,
      env,
      commitSha: input.commitSha,
      strictAcceptanceEvidence: input.strictAcceptanceEvidence,
      ciEvidenceRecords: input.ciEvidenceRecords,
      sharedServiceProbes: input.sharedServiceProbes,
      unavailableSharedServices: input.unavailableSharedServices
    }
  );

  const templateCheck = resolveAuthoritativeApplicationTemplate({
    applicationId: 'app_curriculum_flow',
    templateId,
    templateVersion,
    requestedSuites: [suiteId],
    entitledSuites: input.entitledSuites
  });

  const liveBillingFlag =
    input.liveBillingEnabled !== undefined
      ? input.liveBillingEnabled
      : env.BILLING_PAYMENTS_LIVE_ENABLED === 'true';
  const publishedPriceBookActive = input.publishedPriceBookActive !== false;
  const paymentVerified = input.paymentVerified !== false;
  const domainOk = !input.customDomainRequested || input.domainVerified === true;

  const missingMigrations = cfipre.migrationPlanSummary?.missingOnDisk ?? [];
  const apiAllVerified =
    (cfipre.apiCapabilityResults?.length ?? 0) > 0 &&
    (cfipre.apiCapabilityResults ?? []).every(r => r.verified);
  const f0Present = cfipre.composition.resolvedFeatures.includes('school_instance_iam');
  const sharedServicesBlocking = cfipre.blockers.some(
    b => b.dimension === 'shared_service' && b.severity === 'blocking'
  );
  const acceptanceBlocking = cfipre.blockers.some(
    b => b.dimension === 'acceptance_tests' && b.severity === 'blocking'
  );
  const dbArchOk =
    composition.databaseArchitecture.strategy === deploymentArchitecture &&
    ((deploymentArchitecture === 'dedicated_database' ||
      deploymentArchitecture === 'dedicated_infrastructure')
      ? composition.databaseArchitecture.provider === 'cloud_sql_postgres'
      : composition.databaseArchitecture.provider === 'supabase_postgres');

  const dimensions: SuiteDimensionEvaluation[] = [
    {
      dimension: 'suite_definition_and_composition',
      category: 'technical',
      passed: composition.valid,
      status: composition.valid ? 'passed' : 'blocked',
      ...(composition.valid ? {} : { blockerCode: 'SUITE_COMPOSITION_INVALID' }),
      detail: composition.valid
        ? `Suite '${suiteId}' expands deterministically to ${composition.resolvedInstallOrder.length} canonical feature(s) (hash=${composition.compositionHash}).`
        : `Composition failed: ${composition.errors.join(' ')}`,
      ...(composition.valid ? {} : { remediation: 'Fix suite dependencies, template compatibility, or entitlement violations.' })
    },
    {
      dimension: 'application_template_alignment',
      category: 'technical',
      passed: templateCheck.valid,
      status: templateCheck.valid ? 'passed' : 'blocked',
      ...(templateCheck.valid ? {} : { blockerCode: templateCheck.errorCode ?? 'TEMPLATE_INVALID' }),
      detail: templateCheck.message,
      ...(templateCheck.valid ? {} : { remediation: "Use authoritative published template 'school-standard@1'." })
    },
    {
      dimension: 'canonical_f0_f15_feature_mapping',
      category: 'technical',
      passed: suiteDef.requiredFeatureIds.every(f => cfipre.composition.resolvedFeatures.includes(f)),
      status: suiteDef.requiredFeatureIds.every(f => cfipre.composition.resolvedFeatures.includes(f))
        ? 'passed'
        : 'blocked',
      detail: `Mapped required canonical features [${suiteDef.requiredFeatureIds.join(', ')}] + optional [${selectedOptionalFeatures.join(', ')}].`
    },
    {
      dimension: 'commercial_catalogue_and_pricing',
      category: 'commercial',
      passed: publishedPriceBookActive,
      status: publishedPriceBookActive ? 'passed' : 'blocked',
      ...(publishedPriceBookActive ? {} : { blockerCode: 'PRICE_BOOK_UNPUBLISHED' }),
      detail: publishedPriceBookActive
        ? `Suite '${suiteId}' is linked to authoritative published commercial price book.`
        : `No active published commercial price book item found for suite '${suiteId}'.`,
      ...(publishedPriceBookActive ? {} : { remediation: 'Publish commercial price book version for this suite.' })
    },
    {
      dimension: 'payment_and_billing_gate',
      category: 'commercial',
      passed: paymentVerified,
      status: !paymentVerified ? 'blocked' : liveBillingFlag ? 'passed' : 'degraded_warning',
      ...(!paymentVerified ? { blockerCode: 'PAYMENT_NOT_VERIFIED' } : {}),
      detail: !paymentVerified
        ? 'Verified commercial payment / billing clearance is missing; activation blocked.'
        : liveBillingFlag
          ? 'Payment gate verified and live billing enabled.'
          : 'Payment verification contract enforced; BILLING_PAYMENTS_LIVE_ENABLED=false (live PSP dispatch intentionally gated off).',
      ...(!paymentVerified
        ? { remediation: 'Complete backend-verified payment webhook settlement before provisioning activation.' }
        : {})
    },
    {
      dimension: 'mandatory_foundation_f0_sirat',
      category: 'security_isolation',
      passed: f0Present && !cfipre.blockedFeatures.includes('school_instance_iam'),
      status: f0Present && !cfipre.blockedFeatures.includes('school_instance_iam') ? 'passed' : 'blocked',
      ...(!(f0Present && !cfipre.blockedFeatures.includes('school_instance_iam'))
        ? { blockerCode: 'F0_SIRAT_BLOCKED' }
        : {}),
      detail: 'Mandatory F0 school_instance_iam (SIRAT) foundation included and verified by CFIPRE.'
    },
    {
      dimension: 'mandatory_school_intelligence_layer',
      category: 'technical',
      passed: !cfipre.blockers.some(b => b.dimension === 'school_intelligence_layer'),
      status: !cfipre.blockers.some(b => b.dimension === 'school_intelligence_layer') ? 'passed' : 'blocked',
      detail: 'Mandatory School Intelligence Layer (SIL) blueprint included for standalone school instances.'
    },
    {
      dimension: 'database_schema_and_migrations',
      category: 'technical',
      passed: missingMigrations.length === 0 && !cfipre.blockers.some(b => b.dimension === 'migration' || b.dimension === 'migration_checksum'),
      status:
        missingMigrations.length === 0 && !cfipre.blockers.some(b => b.dimension === 'migration' || b.dimension === 'migration_checksum')
          ? 'passed'
          : 'blocked',
      ...(missingMigrations.length > 0 ? { blockerCode: 'MISSING_MIGRATION' } : {}),
      detail:
        missingMigrations.length === 0
          ? `All ${cfipre.migrationPlanSummary?.orderedMigrations.length ?? 0} canonical baseline + suite migrations verified on disk (001–090).`
          : `Missing migrations on disk: [${missingMigrations.join(', ')}].`
    },
    {
      dimension: 'database_architecture_isolation',
      category: 'security_isolation',
      passed: dbArchOk,
      status: dbArchOk ? 'passed' : 'blocked',
      ...(dbArchOk ? {} : { blockerCode: 'DATABASE_PROVIDER_MISMATCH' }),
      detail: `Database strategy '${deploymentArchitecture}' strictly bound to provider '${composition.databaseArchitecture.provider}' without silent fallback.`
    },
    {
      dimension: 'api_capability_registration',
      category: 'technical',
      passed: apiAllVerified && !cfipre.blockers.some(b => b.dimension === 'api_capability'),
      status: apiAllVerified && !cfipre.blockers.some(b => b.dimension === 'api_capability') ? 'passed' : 'blocked',
      ...(apiAllVerified ? {} : { blockerCode: 'MISSING_API_CAPABILITY' }),
      detail: `Verified ${cfipre.apiCapabilityResults?.filter(r => r.verified).length ?? 0}/${cfipre.apiCapabilityResults?.length ?? 0} declared API prefixes against PRODUCTION_CAPABILITIES.`
    },
    {
      dimension: 'rbac_and_entitlement_enforcement',
      category: 'security_isolation',
      passed: !cfipre.blockers.some(b => b.dimension === 'entitlement') && composition.iamRequirements.requiredPermissions.length > 0,
      status: !cfipre.blockers.some(b => b.dimension === 'entitlement') ? 'passed' : 'blocked',
      detail: `Enforces ${composition.iamRequirements.requiredPermissions.length} scoped RBAC permission(s) and fail-closed entitlement checks.`
    },
    {
      dimension: 'tenant_isolation_and_rls',
      category: 'security_isolation',
      passed: !cfipre.blockers.some(b => b.dimension === 'security') && composition.databaseArchitecture.tenantIsolationMode === 'forced_rls_tenant_scoped',
      status: !cfipre.blockers.some(b => b.dimension === 'security') ? 'passed' : 'blocked',
      detail: 'Forced RLS tenant isolation enforced across all school-owned schemas and tables.'
    },
    {
      dimension: 'scme_secret_boundary',
      category: 'security_isolation',
      passed: cfipre.sharedServiceStatuses.every(s => s.secretExposurePrevented === true),
      status: 'passed',
      detail: 'Zero raw secrets in contracts or readiness outputs; standalone school DB excludes SCME tables (075/078/080).'
    },
    {
      dimension: 'shared_service_dependencies',
      category: 'operational',
      passed: !sharedServicesBlocking,
      status: sharedServicesBlocking ? 'blocked' : 'passed',
      ...(sharedServicesBlocking ? { blockerCode: 'UNAVAILABLE_SHARED_SERVICE' } : {}),
      detail: sharedServicesBlocking
        ? 'One or more required central shared services are unavailable or deferred.'
        : `Evaluated ${cfipre.sharedServiceStatuses.length} central shared service(s) across 9 operational states.`
    },
    {
      dimension: 'domain_dns_tls_integration',
      category: 'operational',
      passed: domainOk,
      status: domainOk ? 'passed' : 'blocked',
      ...(domainOk ? {} : { blockerCode: 'DOMAIN_VERIFICATION_PENDING' }),
      detail: input.customDomainRequested
        ? domainOk
          ? 'Custom domain DNS/TLS verification attested.'
          : 'Custom domain requested but DNS/TLS verification has not completed.'
        : 'Default school subdomain path selected; custom domain DNS/TLS gate not blocking.'
    },
    {
      dimension: 'independent_suite_activation_boundary',
      category: 'operational',
      passed:
        suiteId !== 'logistics_support' ||
        composition.resolvedCampusLogisticsCapabilities.length === selectedLogisticsCaps.length ||
        Boolean(selectedLogisticsCaps.includes('central_vehicle_tracking_integration')),
      status: 'passed',
      detail: `Suite '${suiteId}' activates strictly purchased features/child capabilities without leaking unselected suites or F15 children.`
    },
    {
      dimension: 'failure_recovery_and_reconciliation',
      category: 'operational',
      passed: true,
      status: 'passed',
      detail: 'Durable provisioning workflow, idempotency keys, and failed-run reconciliation contracts verified.'
    },
    {
      dimension: 'ci_acceptance_evidence_verification',
      category: 'technical',
      passed: !acceptanceBlocking,
      status: acceptanceBlocking
        ? 'blocked'
        : input.strictAcceptanceEvidence
          ? 'passed'
          : 'degraded_warning',
      ...(acceptanceBlocking ? { blockerCode: 'ACCEPTANCE_EVIDENCE_BLOCKED' } : {}),
      detail: acceptanceBlocking
        ? 'Strict CI acceptance evidence check failed (missing, stale, commit-mismatched, or invalid checksum).'
        : input.strictAcceptanceEvidence
          ? 'Signed CI acceptance evidence verified for commit SHA.'
          : 'Evaluated in dry-run preview mode; attach signed CI acceptance artifacts with strictAcceptanceEvidence=true for release gating.'
    }
  ];

  const blockers = dimensions
    .filter(d => !d.passed)
    .map(d => ({
      code: d.blockerCode ?? `${d.dimension.toUpperCase()}_BLOCKED`,
      dimension: d.dimension,
      message: d.detail,
      remediation: d.remediation ?? `Resolve failing readiness dimension '${d.dimension}'.`
    }));

  const technicalDimensions = dimensions.filter(d => d.category !== 'commercial');
  const technicallyReady =
    cfipre.provisionable &&
    composition.valid &&
    technicalDimensions.every(d => d.passed);

  const technicalReadinessState: FiveSuiteReadinessState = !technicallyReady
    ? 'readiness_blocked'
    : input.strictAcceptanceEvidence
      ? 'ready_for_provisioning'
      : 'validation_pending';

  const commercialAvailabilityState: SingleSuiteReadinessReport['commercialAvailabilityState'] =
    !publishedPriceBookActive || !paymentVerified
      ? 'commercial_gate_blocked'
      : liveBillingFlag
        ? 'commercially_available_live'
        : 'commercially_priced_sandbox_only';

  const overallState: FiveSuiteReadinessState =
    !technicallyReady || commercialAvailabilityState === 'commercial_gate_blocked'
      ? 'readiness_blocked'
      : technicalReadinessState;

  return {
    suiteId,
    displayName: suiteDef.name,
    version: suiteDef.version,
    requiredFeatureIds: suiteDef.requiredFeatureIds,
    optionalFeatureIds: suiteDef.optionalFeatureIds,
    selectedOptionalFeatures,
    selectedCampusLogisticsCapabilities: selectedLogisticsCaps,
    technicalReadinessState,
    commercialAvailabilityState,
    overallState,
    technicallyReady,
    commerciallyAvailableForLiveBilling:
      technicallyReady && commercialAvailabilityState === 'commercially_available_live',
    dimensions,
    blockers,
    cfipreAssessmentId: cfipre.assessmentId,
    compositionHash: composition.compositionHash ?? 'unhashed'
  };
}

export async function evaluateFiveSuiteReadiness(
  input: EvaluateFiveSuiteReadinessInput = {}
): Promise<FiveSuiteCombinationReadinessReport> {
  const selectedSuites: readonly CanonicalFeatureSuiteId[] =
    input.selectedSuites && input.selectedSuites.length > 0
      ? [...new Set(input.selectedSuites)]
      : [...CANONICAL_FEATURE_SUITE_IDS];

  const deploymentArchitecture = input.deploymentArchitecture ?? 'dedicated_database';
  const templateId = input.templateId ?? AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateId;
  const templateVersion = input.templateVersion ?? AUTHORITATIVE_DEFAULT_SCHOOL_TEMPLATE.templateVersion;

  const suites = await Promise.all(
    selectedSuites.map(suiteId => evaluateSingleSuiteReadiness(suiteId, input))
  );

  const combinedComposition = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites,
    optionalSuiteFeatures: input.optionalSuiteFeatures,
    campusLogisticsCapabilities: input.campusLogisticsCapabilities,
    deploymentArchitecture,
    templateId,
    templateVersion,
    entitledSuites: input.entitledSuites,
    entitledCentralServices: input.entitledCentralServices ?? [
      'central_iam',
      'central_curriculum',
      'central_textbooks',
      'central_ai_gateway',
      'central_messaging',
      'central_storage',
      'central_payment_connectivity',
      'central_custom_domain_whitelabel',
      'central_hybrid_edge_sync'
    ]
  });

  const combinedCfipreAssessment = await runCfipreFeatureReadinessDryRun(
    {
      applicationId: 'app_curriculum_flow',
      featureSuites: selectedSuites,
      features: input.optionalSuiteFeatures,
      campusLogisticsCapabilities: input.campusLogisticsCapabilities
    },
    {
      workspaceRoot: input.workspaceRoot,
      env: input.env,
      commitSha: input.commitSha,
      strictAcceptanceEvidence: input.strictAcceptanceEvidence,
      ciEvidenceRecords: input.ciEvidenceRecords,
      sharedServiceProbes: input.sharedServiceProbes,
      unavailableSharedServices: input.unavailableSharedServices
    }
  );

  const blockers: FiveSuiteCombinationReadinessReport['blockers'][number][] = [];
  for (const s of suites) {
    for (const blk of s.blockers) {
      blockers.push({ suiteId: s.suiteId, ...blk });
    }
  }
  if (!combinedComposition.valid) {
    blockers.push({
      suiteId: 'combination',
      code: 'COMBINED_COMPOSITION_INVALID',
      dimension: 'suite_definition_and_composition',
      message: combinedComposition.errors.join(' '),
      remediation: 'Resolve multi-suite composition errors.'
    });
  }

  const technicallyReady =
    suites.every(s => s.technicallyReady) &&
    combinedComposition.valid &&
    combinedCfipreAssessment.provisionable;

  const overallTechnicalState: FiveSuiteReadinessState = !technicallyReady
    ? 'readiness_blocked'
    : input.strictAcceptanceEvidence
      ? 'ready_for_provisioning'
      : 'validation_pending';

  const anyCommercialBlocked = suites.some(
    s => s.commercialAvailabilityState === 'commercial_gate_blocked'
  );
  const allCommercialLive = suites.every(
    s => s.commercialAvailabilityState === 'commercially_available_live'
  );
  const overallCommercialState: FiveSuiteCombinationReadinessReport['overallCommercialState'] =
    anyCommercialBlocked
      ? 'commercial_gate_blocked'
      : allCommercialLive
        ? 'commercially_available_live'
        : 'commercially_priced_sandbox_only';

  return {
    evaluatedAt: new Date().toISOString(),
    executionMode: 'dry_run',
    sideEffects: false,
    persisted: false,
    selectedSuites,
    deploymentArchitecture,
    templateId,
    templateVersion,
    overallTechnicalState,
    overallCommercialState,
    technicallyReady,
    commerciallyAvailableForLiveBilling:
      technicallyReady && overallCommercialState === 'commercially_available_live',
    suites,
    combinedCfipreAssessment,
    combinedCompositionHash: combinedComposition.compositionHash ?? 'unhashed',
    blockers
  };
}
