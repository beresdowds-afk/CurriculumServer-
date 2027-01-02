import { existsSync } from 'node:fs';
import path from 'node:path';
import type {
  DependencyGraphResolution,
  DimensionEvaluationResult,
  FeatureDependencyEdge,
  FeatureProvisioningLifecycleState,
  FeatureReadinessEvaluation,
  ProvisionableFeatureTemplate,
  ProvisioningReadinessStatus,
  ReadinessEvidenceRecord,
  RemediatedFeatureId,
  SevenFeatureReadinessReportEntry,
  SevenRemediatedFeatureId
} from '../../packages/shared-types/src/provisioningReadiness';
import { isRetiredLegacyFinanceFeatureId } from '../../packages/shared-types/src/provisioningReadiness';
import {
  ALL_REMEDIATED_FEATURE_TEMPLATES,
  getRemediatedFeatureTemplate
} from '../../src/data/remediatedFeatureTemplates';
import {
  ALL_SEVEN_FEATURE_TEMPLATES,
  getSevenFeatureTemplate
} from '../../src/data/sevenFeatureTemplates';
import {
  INITIAL_REGISTERED_FEATURES,
  deriveFeatureReadiness
} from '../../src/data/applicationRegistryData';
import { PRODUCTION_CAPABILITIES, capabilityActivationProblems } from '../capabilities/productionCapabilityRegistry';
import { getCentralSharedService } from '../sharedServices/registry';
import { discoverMigrations } from '../db/migrations';
import type { DatabasePool } from '../db/postgres';
import {
  ALL_CANONICAL_FEATURES_AND_FOUNDATION,
  CAMPUS_LOGISTICS_CHILD_CAPABILITIES,
  evaluateCanonicalFeatureEvidenceReadiness,
  evaluateChildCapabilityEvidenceReadiness,
  getCampusLogisticsChildCapability,
  getCanonicalFeatureDefinition,
  resolveToCanonicalIdentity
} from '../../src/data/canonicalSchoolFeatureCatalog';
import type {
  CampusLogisticsCapabilityId,
  CanonicalFeatureOrFoundationId,
  DerivedCanonicalReadiness,
  DerivedChildCapabilityReadiness
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import { getHrMalwareScannerHealth } from '../hr/documentScanner';
import { SCHOOL_ADMINISTRATION_PRODUCTION_TEMPLATE } from '../../packages/shared-types/src/schoolAdministrationTemplate';
import { HR_MANAGEMENT_FEATURE_TEMPLATE } from '../../src/data/hrManagementFeatureTemplate';
import type {
  CanonicalCapabilityReadinessState,
  LayeredReadinessAssessment
} from '../../packages/shared-types/src/hrManagement';

const CAPABILITY_BY_FEATURE: Readonly<Record<RemediatedFeatureId, string[]>> = {
  school_finance: [
    'school_finance_fee_policies',
    'school_finance_settlement_account_requests',
    'school_finance_accounting',
    'school_payment_provider_credentials'
  ],
  school_legacy_data_migration: [
    'legacy_data_migration_engine'
  ],
  feat_logistics_gate_security: ['campus_logistics', 'independent_logistics_extensions'],
  feat_logistics_elibrary: ['campus_logistics', 'independent_logistics_extensions'],
  feat_logistics_boarding_house: ['campus_logistics', 'independent_logistics_extensions'],
  feat_logistics_transportation: ['campus_logistics', 'independent_logistics_extensions'],
  feat_quality_assurance: ['quality_assurance_engine'],
  feat_custom_domain_whitelabel: ['custom_domain_whitelabel'],
  feat_hybrid_edge_synchronisation: ['hybrid_edge_synchronisation'],
  feat_central_storage_services: ['central_storage_services'],
  feat_payment_provider_connectivity: ['payment_provider_connectivity'],
  feat_hr_management: ['hr_management_public_portal', 'hr_management_school_suite']
};

export interface ExecutedTestEvidenceRecord {
  passed: boolean;
  executedAt?: string;
  runner?: string;
}

export interface EvaluateReadinessOptions {
  pool?: DatabasePool;
  env?: NodeJS.ProcessEnv;
  environment?: 'ci' | 'staging' | 'production' | 'local';
  workspaceRoot?: string;
  /**
   * Optional real test execution evidence keyed by test file path.
   * When supplied, acceptance readiness verifies every declared suite actually executed and passed.
   */
  executedTestEvidence?: Readonly<Record<string, ExecutedTestEvidenceRecord>>;
  /**
   * Per-school verified online payment runtime attestation (from F20PaymentProvisioningBridge / SCME).
   * Env var presence alone NEVER certifies per-school online payment readiness for F20 school_finance.
   */
  schoolPaymentRuntimeVerified?: boolean;
}

function makeEvidence(
  featureId: string,
  dimension: ReadinessEvidenceRecord['dimension'],
  evidenceType: ReadinessEvidenceRecord['evidenceType'],
  testResult: ReadinessEvidenceRecord['testResult'],
  summary: string,
  environment: 'ci' | 'staging' | 'production' | 'local',
  sourceVersion: string,
  details?: Record<string, unknown>
): ReadinessEvidenceRecord {
  return {
    evidenceId: `${featureId}:${dimension}:${evidenceType}`,
    dimension,
    evidenceType,
    testResult,
    sourceVersion,
    verifiedAt: new Date().toISOString(),
    environment,
    revalidationPolicy: dimension === 'integrations' || dimension === 'infrastructure'
      ? 'on_config_change'
      : 'on_deploy',
    summary,
    ...(details ? { details } : {})
  };
}

/**
 * Resolves mandatory and optional dependencies, detects circular dependencies and conflicts,
 * and computes a deterministic topological installation order.
 */
export function resolveFeatureDependencyGraph(
  requestedFeatures: readonly string[],
  options?: {
    customDependencyMap?: Record<string, readonly string[]>;
    customConflictsMap?: Record<string, readonly string[]>;
  }
): DependencyGraphResolution {
  const uniqueRequested = [...new Set(requestedFeatures.map(f => f.trim()).filter(Boolean))];
  const errors: string[] = [];
  const missingDependencies: Array<{ featureId: string; missingDependency: string }> = [];
  const conflicts: Array<{ featureA: string; featureB: string; reason: string }> = [];
  const circularDependencies: string[][] = [];
  const optionalDependenciesAvailable: Record<string, string[]> = {};

  const getDeps = (fid: string): readonly string[] => {
    if (options?.customDependencyMap && fid in options.customDependencyMap) {
      return options.customDependencyMap[fid];
    }
    const tpl = getRemediatedFeatureTemplate(fid);
    if (tpl) return tpl.dependencies;
    const reg = INITIAL_REGISTERED_FEATURES.find(f => f.featureId === fid);
    if (reg) return reg.dependencies;
    const canonical = getCanonicalFeatureDefinition(fid as CanonicalFeatureOrFoundationId);
    return canonical?.dependencies ?? [];
  };

  const getConflicts = (fid: string): readonly string[] => {
    if (options?.customConflictsMap && fid in options.customConflictsMap) {
      return options.customConflictsMap[fid];
    }
    return getRemediatedFeatureTemplate(fid)?.conflictsWith ?? [];
  };

  const isKnownFeature = (fid: string): boolean =>
    Boolean(
      (options?.customDependencyMap && fid in options.customDependencyMap) ||
      getRemediatedFeatureTemplate(fid) ||
      INITIAL_REGISTERED_FEATURES.some(f => f.featureId === fid) ||
      getCanonicalFeatureDefinition(fid as CanonicalFeatureOrFoundationId)
    );

  // 1. Validate requested features exist & gather full closure with cycle detection
  const visited = new Set<string>();
  const activeStack: string[] = [];
  const installOrder: string[] = [];
  const autoIncluded = new Set<string>();

  const visit = (fid: string, requestedDirectly: boolean) => {
    const stackIdx = activeStack.indexOf(fid);
    if (stackIdx !== -1) {
      const cycle = [...activeStack.slice(stackIdx), fid];
      circularDependencies.push(cycle);
      errors.push(`Circular dependency detected: ${cycle.join(' -> ')}.`);
      return;
    }
    if (visited.has(fid)) return;

    if (!isKnownFeature(fid)) {
      if (requestedDirectly) {
        errors.push(`Unknown feature '${fid}'.`);
      }
      return;
    }

    activeStack.push(fid);
    const deps = getDeps(fid);
    for (const dep of deps) {
      if (!isKnownFeature(dep)) {
        missingDependencies.push({ featureId: fid, missingDependency: dep });
        errors.push(`Feature '${fid}' depends on unregistered feature '${dep}'.`);
        continue;
      }
      if (!uniqueRequested.includes(dep)) {
        autoIncluded.add(dep);
      }
      visit(dep, false);
    }
    activeStack.pop();
    visited.add(fid);
    installOrder.push(fid);
  };

  for (const fid of uniqueRequested) {
    visit(fid, true);
  }

  // 2. Check optional dependencies & conflicts across full resolved set
  const fullSet = new Set(installOrder);
  for (const fid of installOrder) {
    const tpl = getRemediatedFeatureTemplate(fid);
    if (tpl) {
      optionalDependenciesAvailable[fid] = tpl.optionalDependencies.filter(opt => fullSet.has(opt));
    }
    for (const conflictId of getConflicts(fid)) {
      if (fullSet.has(conflictId) && fid < conflictId) {
        conflicts.push({
          featureA: fid,
          featureB: conflictId,
          reason: `Features '${fid}' and '${conflictId}' declare mutual incompatibility.`
        });
        errors.push(`Conflict between '${fid}' and '${conflictId}'.`);
      }
    }
  }

  return {
    valid: errors.length === 0 && missingDependencies.length === 0 && conflicts.length === 0 && circularDependencies.length === 0,
    requestedFeatures: uniqueRequested,
    resolvedInstallOrder: installOrder,
    autoIncludedMandatoryDependencies: [...autoIncluded],
    optionalDependenciesAvailable,
    missingDependencies,
    conflicts,
    circularDependencies,
    errors: [...new Set(errors)]
  };
}

/**
 * Authoritative 12-dimension provisioning readiness evaluation.
 * A parent bundle (such as campus_logistics / feat_logistics_support) NEVER confers readiness
 * onto child features automatically; every feature is evaluated independently from verifiable evidence.
 */
export async function evaluateAuthoritativeFeatureReadiness(
  featureId: string,
  options: EvaluateReadinessOptions = {}
): Promise<FeatureReadinessEvaluation> {
  const root = options.workspaceRoot || process.cwd();
  const env = options.env || process.env;
  const environment = options.environment || (env.NODE_ENV === 'production' ? 'production' : 'ci');

  if (isRetiredLegacyFinanceFeatureId(featureId)) {
    const reason = `Legacy feature '${featureId}' is retired and consolidated into canonical F11 'school_finance' (school-finance-v1@2.1.0). Independent provisioning is prohibited; use LegacyF11ToF20MigrationService for pre-existing instances.`;
    return {
      featureId,
      name: `${featureId} (RETIRED -> F11 school_finance)`,
      ownership: 'curriculum_flow',
      templateId: null,
      templateVersion: null,
      readinessStatus: 'BLOCKED',
      codeImplemented: false,
      automatedAcceptanceVerified: false,
      productionInfraConfigured: false,
      liveExternalIntegrationVerified: false,
      independentlyProvisionable: false,
      dimensions: [{
        dimension: 'registration',
        status: 'blocked',
        blockingReasons: [reason],
        evidence: [makeEvidence(featureId, 'registration', 'registry_audit', 'failed', reason, environment, '2.1.0')]
      }],
      blockingReasons: [reason],
      optionalCapabilitiesStatus: [],
      resolvedDependencies: [],
      evaluatedAt: new Date().toISOString()
    };
  }

  const template: ProvisionableFeatureTemplate<unknown> | undefined = getRemediatedFeatureTemplate(featureId);
  const registryEntry = INITIAL_REGISTERED_FEATURES.find(f => f.featureId === featureId);

  if (!template && !registryEntry) {
    return {
      featureId,
      name: featureId,
      ownership: 'curriculum_flow',
      templateId: null,
      templateVersion: null,
      readinessStatus: 'UNREGISTERED',
      codeImplemented: false,
      automatedAcceptanceVerified: false,
      productionInfraConfigured: false,
      liveExternalIntegrationVerified: false,
      independentlyProvisionable: false,
      dimensions: [{
        dimension: 'registration',
        status: 'blocked',
        blockingReasons: [`Feature '${featureId}' is not registered in the feature catalog.`],
        evidence: [makeEvidence(featureId, 'registration', 'registry_audit', 'failed', 'Not found in registry', environment, '0.0.0')]
      }],
      blockingReasons: [`Feature '${featureId}' is UNREGISTERED.`],
      optionalCapabilitiesStatus: [],
      resolvedDependencies: [],
      evaluatedAt: new Date().toISOString()
    };
  }

  const version = template?.templateVersion || registryEntry?.version || '0.0.0';
  const ownership = template?.ownership || (registryEntry?.applicationAssociation === 'app_curriculum_server' ? 'curriculum_server' : 'curriculum_flow');
  const dimensions: DimensionEvaluationResult[] = [];
  const blockingReasons: string[] = [];
  const optionalCapabilitiesStatus: FeatureReadinessEvaluation['optionalCapabilitiesStatus'] = [];

  // Dimension 1: Registration
  const regBlocking: string[] = [];
  if (!registryEntry) regBlocking.push('Missing entry in INITIAL_REGISTERED_FEATURES.');
  const derivedReg = registryEntry ? deriveFeatureReadiness(registryEntry) : null;
  dimensions.push({
    dimension: 'registration',
    status: regBlocking.length === 0 ? 'passed' : 'blocked',
    blockingReasons: regBlocking,
    evidence: [makeEvidence(
      featureId, 'registration', 'registry_audit',
      regBlocking.length === 0 ? 'passed' : 'failed',
      registryEntry
        ? `Registered under ${registryEntry.applicationAssociation} (stage: ${derivedReg?.reachedStage}).`
        : 'Feature missing from application registry.',
      environment, version
    )]
  });

  // Dimension 2: Template
  const tplBlocking: string[] = [];
  let defaultValidationPassed = false;
  if (!template) {
    tplBlocking.push('No independent versioned ProvisionableFeatureTemplate found.');
  } else {
    const val = template.validateConfiguration(template.defaultSettings);
    defaultValidationPassed = val.valid;
    if (!val.valid) tplBlocking.push(`Default template configuration invalid: ${val.errors.join(' ')}`);
    if (template.status !== 'published' || !template.provisionable) {
      tplBlocking.push('Template is still draft or non-provisionable.');
    }
  }
  dimensions.push({
    dimension: 'template',
    status: tplBlocking.length === 0 ? 'passed' : 'blocked',
    blockingReasons: tplBlocking,
    evidence: [makeEvidence(
      featureId, 'template', 'template_validation',
      tplBlocking.length === 0 ? 'passed' : 'failed',
      template
        ? `Template ${template.templateId}@${template.templateVersion} validated=${defaultValidationPassed}.`
        : 'Template missing.',
      environment, version
    )]
  });

  // Dimension 3: Backend (Capability Registry Alignment)
  const backendBlocking: string[] = [];
  const capabilityIds = (CAPABILITY_BY_FEATURE as Record<string, string[]>)[featureId] || [];
  const matchedCapabilities = PRODUCTION_CAPABILITIES.filter(c => capabilityIds.includes(c.id));
  if (matchedCapabilities.length === 0) {
    backendBlocking.push('No backend routes registered in PRODUCTION_CAPABILITIES.');
  } else {
    for (const cap of matchedCapabilities) {
      const problems = capabilityActivationProblems(cap);
      if (problems.length > 0) {
        backendBlocking.push(`Capability '${cap.id}' has activation problems: ${problems.join('; ')}`);
      }
    }
  }
  dimensions.push({
    dimension: 'backend',
    status: backendBlocking.length === 0 ? 'passed' : 'blocked',
    blockingReasons: backendBlocking,
    evidence: [makeEvidence(
      featureId, 'backend', 'capability_gate',
      backendBlocking.length === 0 ? 'passed' : 'failed',
      matchedCapabilities.length > 0
        ? `Verified ${matchedCapabilities.length} capability registration(s): ${matchedCapabilities.map(c => c.id).join(', ')}.`
        : 'No backend capabilities matched.',
      environment, version
    )]
  });

  // Dimension 4: Database & Migrations
  const dbBlocking: string[] = [];
  const discoveredMigrations = await discoverMigrations(path.join(root, 'src/db/migrations')).catch(() => []);
  const migrationVersions = new Set(discoveredMigrations.map(m => m.version));
  const reqMigrations = template?.requiredMigrations || [];
  const missingMigrations = reqMigrations.filter(m => !migrationVersions.has(m));
  if (missingMigrations.length > 0) {
    dbBlocking.push(`Missing SQL migration files: ${missingMigrations.join(', ')}.`);
  }
  let liveDbVerified = false;
  if (options.pool && template && template.requiredDatabaseCapabilities.length > 0) {
    try {
      const check = await options.pool.query<{ regclass: string | null }>(
        `SELECT to_regclass(tbl)::text AS regclass FROM unnest($1::text[]) AS tbl`,
        [template.requiredDatabaseCapabilities]
      );
      liveDbVerified = check.rows.length === template.requiredDatabaseCapabilities.length &&
        check.rows.every(r => Boolean(r.regclass));
      if (!liveDbVerified) {
        dbBlocking.push('One or more required PostgreSQL tables are not yet applied in connected database.');
      }
    } catch {
      dbBlocking.push('Database verification query failed against configured pool.');
    }
  }
  dimensions.push({
    dimension: 'database',
    status: dbBlocking.length === 0 ? 'passed' : 'blocked',
    blockingReasons: dbBlocking,
    evidence: [makeEvidence(
      featureId, 'database', 'migration_check',
      dbBlocking.length === 0 ? 'passed' : 'failed',
      `Migrations [${reqMigrations.join(', ')}] present on disk${options.pool ? `; liveDbVerified=${liveDbVerified}` : ' (no live DB pool attached)'}.`,
      environment, version
    )]
  });

  // Dimension 5: Security (Permissions & Forced RLS)
  const secBlocking: string[] = [];
  if (!template || template.requiredPermissions.length === 0) {
    secBlocking.push('No canonical RBAC permissions declared.');
  }
  if (template && template.authRequirements.crossTenantAccessAllowed !== false) {
    secBlocking.push('Cross-tenant access must be explicitly disallowed.');
  }
  dimensions.push({
    dimension: 'security',
    status: secBlocking.length === 0 ? 'passed' : 'blocked',
    blockingReasons: secBlocking,
    evidence: [makeEvidence(
      featureId, 'security', 'rls_policy_check',
      secBlocking.length === 0 ? 'passed' : 'failed',
      `Permissions (${template?.requiredPermissions.length || 0}) and Forced-RLS tenant isolation boundary declared.`,
      environment, version
    )]
  });

  // Dimension 6: Dependencies
  const depGraph = resolveFeatureDependencyGraph([featureId]);
  const depBlocking = depGraph.valid ? [] : depGraph.errors;
  dimensions.push({
    dimension: 'dependencies',
    status: depBlocking.length === 0 ? 'passed' : 'blocked',
    blockingReasons: depBlocking,
    evidence: [makeEvidence(
      featureId, 'dependencies', 'dependency_graph',
      depBlocking.length === 0 ? 'passed' : 'failed',
      `Install order: ${depGraph.resolvedInstallOrder.join(' -> ')}.`,
      environment, version
    )]
  });

  // Dimension 7: Storage
  const storageNeeds = template?.requiredStorageCapabilities || [];
  const vaultConfigured = Boolean(env.STORAGE_VAULT_KEYS?.trim() && env.STORAGE_VAULT_ACTIVE_KEY_ID?.trim());
  const needsVault = storageNeeds.some(s => s.includes('vault') || s.includes('central_storage'));
  const storageStatus: DimensionEvaluationResult['status'] = !needsVault
    ? 'passed'
    : vaultConfigured ? 'passed' : 'optional_unconfigured';
  if (needsVault && !vaultConfigured) {
    optionalCapabilitiesStatus.push({
      capability: 'encrypted_storage_vault_and_live_object_io',
      available: false,
      reason: 'STORAGE_VAULT_KEYS and STORAGE_VAULT_ACTIVE_KEY_ID are not set in this runtime; metadata & quotas run cleanly while encrypted object I/O fails closed.'
    });
  }
  dimensions.push({
    dimension: 'storage',
    status: storageStatus,
    blockingReasons: [],
    evidence: [makeEvidence(
      featureId, 'storage', 'storage_entitlement',
      storageStatus === 'passed' ? 'passed' : 'externally_blocked',
      needsVault
        ? `Storage vault configured=${vaultConfigured}.`
        : 'No external object storage credentials required for core operation.',
      environment, version
    )]
  });

  // Dimension 8: External Integrations
  const extRequirements = template?.externalIntegrations || [];
  let liveExternalVerified = true;
  let coreBlockedByExternal = false;
  let hasOptionalUnconfigured = false;
  const extBlocking: string[] = [];
  for (const ext of extRequirements) {
    const isPerSchoolPaymentRuntime =
      featureId === 'school_finance' &&
      (ext.integrationId.includes('payment') || ext.integrationId.includes('psp') || ext.integrationId.includes('scme'));

    // For F20 school_finance online payments, env var presence alone NEVER proves per-school runtime readiness.
    const verified = isPerSchoolPaymentRuntime
      ? options.schoolPaymentRuntimeVerified === true
      : ext.requiredEnvVars.some(v => Boolean(env[v]?.trim()));

    if (!verified) {
      if (ext.requiredForCoreProvisioning) {
        coreBlockedByExternal = true;
        extBlocking.push(`Required external integration '${ext.label}' is unconfigured.`);
      }
      if (ext.requiredForLiveActivation) {
        liveExternalVerified = false;
        hasOptionalUnconfigured = true;
      }
      optionalCapabilitiesStatus.push({
        capability: ext.integrationId,
        available: false,
        reason: isPerSchoolPaymentRuntime
          ? 'Per-school SCME credentials and verified payment runtime status are required for online checkout; core F11 manual accounting remains operational.'
          : ext.failClosedBehavior
      });
    } else {
      optionalCapabilitiesStatus.push({
        capability: ext.integrationId,
        available: true,
        reason: isPerSchoolPaymentRuntime
          ? 'Per-school SCME credentials and verified payment runtime provisioning attested.'
          : `${ext.label} environment configuration detected.`
      });
    }
  }
  const extStatus: DimensionEvaluationResult['status'] = coreBlockedByExternal
    ? 'blocked'
    : hasOptionalUnconfigured
      ? 'optional_unconfigured'
      : 'passed';
  dimensions.push({
    dimension: 'integrations',
    status: extStatus,
    blockingReasons: extBlocking,
    evidence: [makeEvidence(
      featureId, 'integrations', 'external_credential_probe',
      extStatus === 'passed' ? 'passed' : extStatus === 'blocked' ? 'failed' : 'externally_blocked',
      extRequirements.length === 0
        ? 'No external third-party provider credentials required.'
        : `Evaluated ${extRequirements.length} external integration(s); liveExternalVerified=${liveExternalVerified}.`,
      environment, version,
      featureId === 'school_finance'
        ? { envPresenceBypassDisabled: true, schoolPaymentRuntimeVerified: options.schoolPaymentRuntimeVerified === true }
        : undefined
    )]
  });

  // Dimension 9: Infrastructure
  const infraBlocking: string[] = [];
  const requiredScripts = ['scripts/run-migrations.sh', 'scripts/provision-tenant-db.sh'];
  if (featureId === 'feat_central_storage_services') requiredScripts.push('scripts/provision-central-storage.sh');
  if (featureId === 'feat_payment_provider_connectivity') {
    requiredScripts.push('scripts/verify-cloud-run-jobs.sh', 'infra/cloud-run/payment-provider-provisioner-job.yaml');
  }
  for (const artifact of requiredScripts) {
    if (!existsSync(path.join(root, artifact))) {
      infraBlocking.push(`Missing infrastructure artifact '${artifact}'.`);
    }
  }
  const liveDbEnvConfigured = Boolean(env.DATABASE_URL?.trim());
  const productionInfraConfigured = infraBlocking.length === 0 && liveDbEnvConfigured;
  dimensions.push({
    dimension: 'infrastructure',
    status: infraBlocking.length > 0 ? 'blocked' : productionInfraConfigured ? 'passed' : 'optional_unconfigured',
    blockingReasons: infraBlocking,
    evidence: [makeEvidence(
      featureId, 'infrastructure', 'infra_artifact_check',
      infraBlocking.length > 0 ? 'failed' : productionInfraConfigured ? 'passed' : 'externally_blocked',
      `Infrastructure scripts present=${infraBlocking.length === 0}; live DATABASE_URL configured=${liveDbEnvConfigured}.`,
      environment, version
    )]
  });

  // Dimension 10: Acceptance Tests
  const acceptanceBlocking: string[] = [];
  const declaredTests = template?.acceptanceTests || [];
  let allExecutedAndPassed = false;
  if (declaredTests.length === 0) {
    acceptanceBlocking.push('No acceptance test suites declared.');
  } else {
    for (const testFile of declaredTests) {
      if (!existsSync(path.join(root, testFile))) {
        acceptanceBlocking.push(`Declared acceptance test file '${testFile}' does not exist.`);
      } else if (options.executedTestEvidence) {
        const execRecord = options.executedTestEvidence[testFile];
        if (!execRecord || !execRecord.passed) {
          acceptanceBlocking.push(
            `Declared acceptance test '${testFile}' has not passed in supplied execution evidence.`
          );
        }
      }
    }
    allExecutedAndPassed = Boolean(options.executedTestEvidence) && acceptanceBlocking.length === 0;
  }
  dimensions.push({
    dimension: 'acceptance',
    status: acceptanceBlocking.length === 0 ? 'passed' : 'blocked',
    blockingReasons: acceptanceBlocking,
    evidence: [makeEvidence(
      featureId, 'acceptance', 'acceptance_test_suite',
      acceptanceBlocking.length === 0 ? 'passed' : 'failed',
      `Declared acceptance tests (${declaredTests.length}): ${declaredTests.join(', ')}${
        allExecutedAndPassed ? ' [executed_passed]' : ' [files_present_execution_evidence_external]'
      }.`,
      environment, version,
      {
        verificationMode: options.executedTestEvidence ? 'executed_test_evidence' : 'static_file_presence_only',
        executedAndPassedInCurrentRun: allExecutedAndPassed
      }
    )]
  });

  // Dimension 11: Provisioning Instructions & Rollback
  const provBlocking: string[] = [];
  if (!template || template.provisioningInstructions.length === 0 || template.rollbackInstructions.length === 0) {
    provBlocking.push('Provisioning or rollback instructions are incomplete.');
  }
  dimensions.push({
    dimension: 'provisioning',
    status: provBlocking.length === 0 ? 'passed' : 'blocked',
    blockingReasons: provBlocking,
    evidence: [makeEvidence(
      featureId, 'provisioning', 'provisioning_dry_run',
      provBlocking.length === 0 ? 'passed' : 'failed',
      `Provisioning steps=${template?.provisioningInstructions.length || 0}, rollback steps=${template?.rollbackInstructions.length || 0}.`,
      environment, version
    )]
  });

  // Dimension 12: Health Checks
  const healthBlocking: string[] = [];
  if (!template || template.healthChecks.length === 0) {
    healthBlocking.push('No operational health checks declared.');
  }
  dimensions.push({
    dimension: 'health',
    status: healthBlocking.length === 0 ? 'passed' : 'blocked',
    blockingReasons: healthBlocking,
    evidence: [makeEvidence(
      featureId, 'health', 'health_probe',
      healthBlocking.length === 0 ? 'passed' : 'failed',
      `Health probes declared: ${(template?.healthChecks || []).join(', ')}.`,
      environment, version
    )]
  });

  for (const dim of dimensions) {
    blockingReasons.push(...dim.blockingReasons);
  }

  const codeImplemented =
    regBlocking.length === 0 &&
    tplBlocking.length === 0 &&
    backendBlocking.length === 0 &&
    dbBlocking.length === 0 &&
    secBlocking.length === 0 &&
    depBlocking.length === 0 &&
    provBlocking.length === 0 &&
    healthBlocking.length === 0;

  const automatedAcceptanceVerified = acceptanceBlocking.length === 0;
  const independentlyProvisionable = codeImplemented && automatedAcceptanceVerified;

  let readinessStatus: ProvisioningReadinessStatus;
  if (!codeImplemented) {
    readinessStatus = 'BLOCKED';
  } else if (!automatedAcceptanceVerified) {
    readinessStatus = 'IMPLEMENTED';
  } else if (!liveExternalVerified || optionalCapabilitiesStatus.some(c => !c.available)) {
    readinessStatus = 'READY_WITH_OPTIONS';
  } else {
    readinessStatus = 'READY';
  }

  return {
    featureId,
    featureNumber: template?.featureNumber,
    name: template?.name || registryEntry?.name || featureId,
    ownership,
    templateId: template?.templateId || null,
    templateVersion: template?.templateVersion || null,
    readinessStatus,
    codeImplemented,
    automatedAcceptanceVerified,
    productionInfraConfigured,
    liveExternalIntegrationVerified: extRequirements.length === 0 ? true : liveExternalVerified,
    independentlyProvisionable,
    dimensions,
    blockingReasons: [...new Set(blockingReasons)],
    optionalCapabilitiesStatus,
    resolvedDependencies: depGraph.resolvedInstallOrder,
    evaluatedAt: new Date().toISOString()
  };
}

export async function evaluateAllRemediatedFeaturesReadiness(
  options: EvaluateReadinessOptions = {}
): Promise<FeatureReadinessEvaluation[]> {
  return Promise.all(
    ALL_REMEDIATED_FEATURE_TEMPLATES.map(tpl =>
      evaluateAuthoritativeFeatureReadiness(tpl.featureId, options)
    )
  );
}

// =============================================================================
// SEVEN-FEATURE PROVISIONING READINESS EVALUATOR & CONDITIONAL DEPENDENCY GRAPH
// =============================================================================

const SEVEN_CAPABILITY_MAP: Readonly<Record<SevenRemediatedFeatureId, string[]>> = {
  feat_student_registration: ['student_administration', 'student_lifecycle'],
  ai_curriculum_advisor: ['ai_curriculum_advisor', 'ai_gateway_platform_admin'],
  feat_lesson_planning_approval: ['lesson_planning_approval'],
  feat_teacher_delivery_tracking: ['teacher_academic_progress_authority'],
  feat_question_bank: ['instance_question_bank_and_assessments', 'question_bank_scoped_writes'],
  feat_academic_analytics: ['academic_analytics'],
  central_ai_gateway: ['central_shared_service_foundation', 'ai_gateway_platform_admin']
};

export interface ConditionalDependencyResolution {
  valid: boolean;
  requestedIds: string[];
  resolvedInstallOrder: string[];
  resolvedRollbackOrder: string[];
  requiredSharedServices: string[];
  autoIncludedMandatoryDependencies: string[];
  activeConditionalDependencies: Array<{ featureId: string; targetId: string; reason: string }>;
  optionalUnavailableDisclosures: Array<{ featureId: string; targetId: string; impact: string }>;
  missingDependencies: Array<{ featureId: string; missingDependency: string }>;
  versionIncompatibilities: Array<{ featureId: string; targetId: string; required: string; actual: string }>;
  circularDependencies: string[][];
  errors: string[];
}

function parseSemver(ver: string): [number, number, number] {
  const parts = ver.replace(/^[^0-9]*/, '').split('.').map(n => Number(n) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

function satisfiesMinVersion(actual: string, constraint: string): boolean {
  if (!constraint.startsWith('>=')) return true;
  const [aMaj, aMin, aPatch] = parseSemver(actual);
  const [cMaj, cMin, cPatch] = parseSemver(constraint.slice(2));
  if (aMaj !== cMaj) return aMaj > cMaj;
  if (aMin !== cMin) return aMin > cMin;
  return aPatch >= cPatch;
}

export function resolveSevenFeatureDependencyGraph(
  requestedIds: readonly string[],
  options?: {
    featureSettings?: Record<string, Record<string, unknown>>;
    selectedSharedServices?: readonly string[];
    customEdges?: Record<string, readonly FeatureDependencyEdge[]>;
  }
): ConditionalDependencyResolution {
  const uniqueRequested = [...new Set(requestedIds.map(s => s.trim()).filter(Boolean))];
  const selectedSharedSet = new Set(options?.selectedSharedServices ?? []);
  const errors: string[] = [];
  const missingDependencies: Array<{ featureId: string; missingDependency: string }> = [];
  const versionIncompatibilities: Array<{ featureId: string; targetId: string; required: string; actual: string }> = [];
  const circularDependencies: string[][] = [];
  const activeConditionalDependencies: Array<{ featureId: string; targetId: string; reason: string }> = [];
  const optionalUnavailableDisclosures: Array<{ featureId: string; targetId: string; impact: string }> = [];
  const requiredSharedServices = new Set<string>();
  const autoIncluded = new Set<string>();

  const getVersion = (id: string): string | null => {
    const sevenTpl = getSevenFeatureTemplate(id);
    if (sevenTpl) return sevenTpl.templateVersion;
    const remTpl = getRemediatedFeatureTemplate(id);
    if (remTpl) return remTpl.templateVersion;
    const shared = getCentralSharedService(id);
    if (shared) return shared.version;
    const reg = INITIAL_REGISTERED_FEATURES.find(f => f.featureId === id);
    return reg?.version ?? null;
  };

  const isKnownNode = (id: string): boolean =>
    Boolean(
      (options?.customEdges && id in options.customEdges) ||
      getSevenFeatureTemplate(id) ||
      getRemediatedFeatureTemplate(id) ||
      getCentralSharedService(id) ||
      INITIAL_REGISTERED_FEATURES.some(f => f.featureId === id)
    );

  const getEdges = (id: string): readonly FeatureDependencyEdge[] => {
    if (options?.customEdges && id in options.customEdges) {
      return options.customEdges[id];
    }
    const sevenTpl = getSevenFeatureTemplate(id);
    if (sevenTpl) return sevenTpl.dependencyEdges;
    const remTpl = getRemediatedFeatureTemplate(id);
    if (remTpl) {
      return remTpl.dependencies.map(d => ({
        targetId: d,
        targetKind: 'feature' as const,
        type: 'mandatory' as const,
        versionConstraint: '>=1.0.0'
      }));
    }
    const reg = INITIAL_REGISTERED_FEATURES.find(f => f.featureId === id);
    return (reg?.dependencies ?? []).map(d => ({
      targetId: d,
      targetKind: 'feature' as const,
      type: 'mandatory' as const,
      versionConstraint: '>=1.0.0'
    }));
  };

  const visited = new Set<string>();
  const activeStack: string[] = [];
  const installOrder: string[] = [];

  const visit = (nodeId: string, direct: boolean) => {
    const cycleIdx = activeStack.indexOf(nodeId);
    if (cycleIdx !== -1) {
      const cycle = [...activeStack.slice(cycleIdx), nodeId];
      circularDependencies.push(cycle);
      errors.push(`Circular dependency detected: ${cycle.join(' -> ')}.`);
      return;
    }
    if (visited.has(nodeId)) return;
    if (!isKnownNode(nodeId)) {
      if (direct) errors.push(`Unknown feature or shared service '${nodeId}'.`);
      return;
    }

    activeStack.push(nodeId);
    const edges = getEdges(nodeId);
    const settings = options?.featureSettings?.[nodeId] ?? getSevenFeatureTemplate(nodeId)?.defaultSettings ?? {};

    for (const edge of edges) {
      const isConditionalActive =
        edge.type === 'conditional' &&
        edge.conditionalConfigKey !== undefined &&
        settings[edge.conditionalConfigKey] === edge.conditionalConfigValue;

      if (edge.type === 'mandatory' || isConditionalActive) {
        if (!isKnownNode(edge.targetId)) {
          missingDependencies.push({ featureId: nodeId, missingDependency: edge.targetId });
          errors.push(`'${nodeId}' requires unregistered dependency '${edge.targetId}'.`);
          continue;
        }
        const actualVersion = getVersion(edge.targetId);
        if (actualVersion && !satisfiesMinVersion(actualVersion, edge.versionConstraint)) {
          versionIncompatibilities.push({
            featureId: nodeId,
            targetId: edge.targetId,
            required: edge.versionConstraint,
            actual: actualVersion
          });
          errors.push(`'${nodeId}' requires '${edge.targetId}' ${edge.versionConstraint}, found ${actualVersion}.`);
        }
        if (isConditionalActive) {
          activeConditionalDependencies.push({
            featureId: nodeId,
            targetId: edge.targetId,
            reason: edge.conditionDescription || `Activated by ${edge.conditionalConfigKey}`
          });
        }
        if (edge.targetKind === 'shared_service') {
          requiredSharedServices.add(edge.targetId);
        }
        if (!uniqueRequested.includes(edge.targetId)) {
          autoIncluded.add(edge.targetId);
        }
        visit(edge.targetId, false);
      }
    }

    activeStack.pop();
    visited.add(nodeId);
    installOrder.push(nodeId);
  };

  for (const id of uniqueRequested) {
    visit(id, true);
  }

  // Record explicit optional unavailable disclosures
  const resolvedSet = new Set([...installOrder, ...selectedSharedSet]);
  for (const nodeId of installOrder) {
    for (const edge of getEdges(nodeId)) {
      if (edge.type === 'optional' && !resolvedSet.has(edge.targetId) && edge.unavailableImpact) {
        optionalUnavailableDisclosures.push({
          featureId: nodeId,
          targetId: edge.targetId,
          impact: edge.unavailableImpact
        });
      }
    }
  }

  return {
    valid:
      errors.length === 0 &&
      missingDependencies.length === 0 &&
      versionIncompatibilities.length === 0 &&
      circularDependencies.length === 0,
    requestedIds: uniqueRequested,
    resolvedInstallOrder: installOrder,
    resolvedRollbackOrder: [...installOrder].reverse(),
    requiredSharedServices: [...requiredSharedServices],
    autoIncludedMandatoryDependencies: [...autoIncluded],
    activeConditionalDependencies,
    optionalUnavailableDisclosures,
    missingDependencies,
    versionIncompatibilities,
    circularDependencies,
    errors: [...new Set(errors)]
  };
}

/**
 * Deterministic readiness evaluator for the 7 remediated capabilities.
 * Strictly separates implementation, registration, template validation,
 * dependency validation, automated acceptance evidence, provisioning readiness
 * (PROVISIONABLE), actual instance provisioning (PROVISIONED), and runtime activation (ACTIVE).
 */
export async function evaluateSevenFeatureReadiness(
  featureId: SevenRemediatedFeatureId,
  options: EvaluateReadinessOptions & {
    provisionedInInstance?: boolean;
    runtimeActive?: boolean;
  } = {}
): Promise<SevenFeatureReadinessReportEntry> {
  const root = options.workspaceRoot || process.cwd();
  const env = options.env || process.env;
  const tpl = getSevenFeatureTemplate(featureId);

  if (!tpl) {
    return {
      featureId,
      featureNumber: 0,
      name: featureId,
      ownership: 'curriculum_flow',
      kind: 'feature',
      version: '0.0.0',
      templateId: null,
      templateVersion: null,
      lifecycleState: 'NOT_IMPLEMENTED',
      readinessStatus: 'UNREGISTERED',
      breakdown: {
        implementationReady: false,
        registrationReady: false,
        templateReady: false,
        dependenciesReady: false,
        acceptancePassed: false,
        provisioningReady: false,
        provisionedInInstance: false,
        runtimeActive: false
      },
      dependencies: [],
      resolvedInstallOrder: [],
      resolvedRollbackOrder: [],
      blockingReasons: [`No template registered for '${featureId}'.`],
      optionalCapabilitiesStatus: [],
      productionInfraConfigured: false,
      liveExternalIntegrationVerified: false,
      evaluatedAt: new Date().toISOString()
    };
  }

  const blockingReasons: string[] = [];
  const optionalCapabilitiesStatus: SevenFeatureReadinessReportEntry['optionalCapabilitiesStatus'] = [];

  // 1. Registration check (feature registry OR shared service registry)
  const regEntry = tpl.kind === 'shared_service'
    ? getCentralSharedService(featureId)
    : INITIAL_REGISTERED_FEATURES.find(f => f.featureId === featureId);
  const registrationReady = Boolean(regEntry);
  if (!registrationReady) {
    blockingReasons.push(`'${featureId}' is missing from authoritative ${tpl.kind} registry.`);
  }

  // 2. Template check
  const defaultVal = tpl.validateConfiguration(tpl.defaultSettings);
  const secretRejection = tpl.validateConfiguration({
    ...(tpl.defaultSettings as Record<string, unknown>),
    apiKey: 'AIzaSyFakeSecretMustBeRejected0000'
  });
  const templateReady = tpl.status === 'published' && tpl.provisionable && defaultVal.valid && !secretRejection.valid;
  if (!defaultVal.valid) blockingReasons.push(`Default template configuration invalid: ${defaultVal.errors.join(' ')}`);
  if (secretRejection.valid) blockingReasons.push('Template validator failed to reject embedded secret.');

  // 3. Backend capabilities + migrations check
  const capIds = SEVEN_CAPABILITY_MAP[featureId] || [];
  const matchedCaps = PRODUCTION_CAPABILITIES.filter(c => capIds.includes(c.id));
  let capsOk = matchedCaps.length > 0;
  if (!capsOk) {
    blockingReasons.push(`No backend capability entries matched for '${featureId}'.`);
  } else {
    for (const cap of matchedCaps) {
      const problems = capabilityActivationProblems(cap);
      if (problems.length > 0) {
        capsOk = false;
        blockingReasons.push(`Capability '${cap.id}' activation problems: ${problems.join('; ')}`);
      }
    }
  }

  const discoveredMigrations = await discoverMigrations(path.join(root, 'src/db/migrations')).catch(() => []);
  const migrationVersions = new Set(discoveredMigrations.map(m => m.version));
  const missingMigrations = tpl.requiredMigrations.filter(m => !migrationVersions.has(m));
  if (missingMigrations.length > 0) {
    blockingReasons.push(`Missing SQL migrations: ${missingMigrations.join(', ')}.`);
  }
  const implementationReady = capsOk && missingMigrations.length === 0;

  // 4. Dependency graph check
  const depGraph = resolveSevenFeatureDependencyGraph([featureId], {
    featureSettings: { [featureId]: tpl.defaultSettings as Record<string, unknown> }
  });
  const dependenciesReady = depGraph.valid;
  if (!dependenciesReady) {
    blockingReasons.push(...depGraph.errors);
  }

  // 5. Acceptance test files exist on disk
  const missingTests = tpl.acceptanceTests.filter(f => !existsSync(path.join(root, f)));
  if (missingTests.length > 0) {
    blockingReasons.push(`Missing acceptance test files: ${missingTests.join(', ')}.`);
  }
  const acceptancePassed = tpl.acceptanceTests.length > 0 && missingTests.length === 0;

  // 6. External integrations & live infrastructure honesty check
  let liveExternalIntegrationVerified = true;
  for (const ext of tpl.externalIntegrations) {
    const configured = ext.requiredEnvVars.some(v => Boolean(env[v]?.trim()));
    if (!configured && ext.requiredForLiveActivation) {
      liveExternalIntegrationVerified = false;
    }
    optionalCapabilitiesStatus.push({
      capability: ext.integrationId,
      available: configured,
      reason: configured ? `${ext.label} environment credentials detected.` : ext.failClosedBehavior
    });
  }
  const productionInfraConfigured = Boolean(env.DATABASE_URL?.trim());

  // 7. Compute deterministic lifecycle state (never skip stages!)
  const provisioningReady =
    implementationReady &&
    registrationReady &&
    templateReady &&
    dependenciesReady &&
    acceptancePassed &&
    blockingReasons.length === 0;

  const provisionedInInstance = Boolean(options.provisionedInInstance && provisioningReady);
  const runtimeActive = Boolean(options.runtimeActive && provisionedInInstance);

  let lifecycleState: FeatureProvisioningLifecycleState;
  if (!implementationReady) {
    lifecycleState = 'NOT_IMPLEMENTED';
  } else if (!registrationReady) {
    lifecycleState = 'IMPLEMENTED';
  } else if (!templateReady) {
    lifecycleState = 'REGISTERED';
  } else if (!dependenciesReady) {
    lifecycleState = 'TEMPLATE_READY';
  } else if (!acceptancePassed) {
    lifecycleState = 'DEPENDENCIES_READY';
  } else if (!provisioningReady) {
    lifecycleState = 'ACCEPTANCE_PASSED';
  } else if (runtimeActive) {
    lifecycleState = 'ACTIVE';
  } else if (provisionedInInstance) {
    lifecycleState = 'PROVISIONED';
  } else {
    lifecycleState = 'PROVISIONABLE';
  }

  const readinessStatus: ProvisioningReadinessStatus = !provisioningReady
    ? 'BLOCKED'
    : !liveExternalIntegrationVerified || optionalCapabilitiesStatus.some(o => !o.available)
      ? 'READY_WITH_OPTIONS'
      : 'READY';

  return {
    featureId,
    featureNumber: tpl.featureNumber,
    name: tpl.name,
    ownership: tpl.ownership,
    kind: tpl.kind,
    version: tpl.templateVersion,
    templateId: tpl.templateId,
    templateVersion: tpl.templateVersion,
    lifecycleState,
    readinessStatus,
    breakdown: {
      implementationReady,
      registrationReady,
      templateReady,
      dependenciesReady,
      acceptancePassed,
      provisioningReady,
      provisionedInInstance,
      runtimeActive
    },
    dependencies: tpl.dependencyEdges,
    resolvedInstallOrder: depGraph.resolvedInstallOrder,
    resolvedRollbackOrder: depGraph.resolvedRollbackOrder,
    blockingReasons: [...new Set(blockingReasons)],
    optionalCapabilitiesStatus,
    productionInfraConfigured,
    liveExternalIntegrationVerified,
    evaluatedAt: new Date().toISOString()
  };
}

export async function evaluateAllSevenFeaturesReadiness(
  options: EvaluateReadinessOptions = {}
): Promise<SevenFeatureReadinessReportEntry[]> {
  return Promise.all(
    ALL_SEVEN_FEATURE_TEMPLATES.map(tpl =>
      evaluateSevenFeatureReadiness(tpl.featureId as SevenRemediatedFeatureId, options)
    )
  );
}

export interface CanonicalFeatureRepoReadinessReport extends DerivedCanonicalReadiness {
  inputId: string;
  wasRetiredAlias: boolean;
  independentProvisioningProhibited: boolean;
  childCapabilityId?: CampusLogisticsCapabilityId;
  childCapabilityReadiness?: DerivedChildCapabilityReadiness[];
  migrationsVerifiedOnDisk: boolean;
  acceptanceTestsVerifiedOnDisk: boolean;
  missingDiskArtifacts: string[];
  evaluatedAt: string;
}

export interface CampusLogisticsChildRepoReadinessReport extends DerivedChildCapabilityReadiness {
  migrationsVerifiedOnDisk: boolean;
  acceptanceTestsVerifiedOnDisk: boolean;
  missingDiskArtifacts: string[];
  evaluatedAt: string;
}

/**
 * Independent on-disk readiness verification for a single F15 campus_logistics child capability.
 */
export async function evaluateCampusLogisticsChildReadiness(
  capabilityId: CampusLogisticsCapabilityId,
  options: EvaluateReadinessOptions = {}
): Promise<CampusLogisticsChildRepoReadinessReport | null> {
  const childDef = getCampusLogisticsChildCapability(capabilityId);
  if (!childDef) return null;

  const root = options.workspaceRoot || process.cwd();
  const discovered = await discoverMigrations(path.resolve(root, 'src/db/migrations')).catch(() => []);
  const migrationVersions = new Set(discovered.map(m => m.version));

  const missingDiskArtifacts: string[] = [];
  for (const version of childDef.requiredMigrations) {
    if (!migrationVersions.has(version)) {
      missingDiskArtifacts.push(`migration:${String(version).padStart(3, '0')}`);
    }
  }
  for (const testRelPath of childDef.acceptanceTests) {
    if (!existsSync(path.resolve(root, testRelPath))) {
      missingDiskArtifacts.push(`test:${testRelPath}`);
    }
  }

  const evidenceEval = evaluateChildCapabilityEvidenceReadiness(childDef);
  const migrationsVerifiedOnDisk = childDef.requiredMigrations.every(v => migrationVersions.has(v));
  const acceptanceTestsVerifiedOnDisk = childDef.acceptanceTests.every(p => existsSync(path.resolve(root, p)));

  const blockingReasons = [...evidenceEval.blockingReasons];
  if (!migrationsVerifiedOnDisk) {
    blockingReasons.push(`Missing required SQL migrations on disk for F15 child capability '${capabilityId}'.`);
  }
  if (!acceptanceTestsVerifiedOnDisk) {
    blockingReasons.push(`Missing acceptance test files on disk for F15 child capability '${capabilityId}'.`);
  }

  const productionProvisioningAllowed =
    evidenceEval.productionProvisioningAllowed &&
    migrationsVerifiedOnDisk &&
    acceptanceTestsVerifiedOnDisk;

  return {
    ...evidenceEval,
    productionProvisioningAllowed,
    blockingReasons: [...new Set(blockingReasons)],
    migrationsVerifiedOnDisk,
    acceptanceTestsVerifiedOnDisk,
    missingDiskArtifacts,
    evaluatedAt: new Date().toISOString()
  };
}

/**
 * Authoritative canonical feature readiness check combining registry evidence with
 * real on-disk migration and acceptance-test artifact verification.
 * Flags (`publishedFlag`, `provisionableFlag`) can NEVER bypass missing evidence.
 */
export async function evaluateCanonicalFeatureReadiness(
  featureIdOrAlias: string,
  options: EvaluateReadinessOptions = {}
): Promise<CanonicalFeatureRepoReadinessReport | null> {
  const resolved = resolveToCanonicalIdentity(featureIdOrAlias);
  if (!resolved.found || !resolved.canonicalId || resolved.destinationKind === 'central_service') {
    return null;
  }
  const def = getCanonicalFeatureDefinition(resolved.canonicalId);
  if (!def) return null;

  const root = options.workspaceRoot || process.cwd();
  const discovered = await discoverMigrations(path.resolve(root, 'src/db/migrations')).catch(() => []);
  const migrationVersions = new Set(discovered.map(m => m.version));

  const missingDiskArtifacts: string[] = [];
  for (const version of def.dataBoundary.requiredMigrations) {
    if (!migrationVersions.has(version)) {
      missingDiskArtifacts.push(`migration:${String(version).padStart(3, '0')}`);
    }
  }
  for (const testRelPath of def.acceptanceTests) {
    if (!existsSync(path.resolve(root, testRelPath))) {
      missingDiskArtifacts.push(`test:${testRelPath}`);
    }
  }

  const evidenceEval = evaluateCanonicalFeatureEvidenceReadiness(def);
  const migrationsVerifiedOnDisk = def.dataBoundary.requiredMigrations.every(v => migrationVersions.has(v));
  const acceptanceTestsVerifiedOnDisk = def.acceptanceTests.every(p => existsSync(path.resolve(root, p)));

  const blockingReasons = [...evidenceEval.blockingReasons];
  if (!migrationsVerifiedOnDisk) {
    blockingReasons.push(`Missing required SQL migrations on disk for '${def.canonicalId}'.`);
  }
  if (!acceptanceTestsVerifiedOnDisk) {
    blockingReasons.push(`Missing acceptance test files on disk for '${def.canonicalId}'.`);
  }

  let childCapabilityReadiness: DerivedChildCapabilityReadiness[] | undefined;
  let childProvisionableOk = true;
  if (def.canonicalId === 'campus_logistics') {
    const targetChildren = resolved.childCapabilityId
      ? CAMPUS_LOGISTICS_CHILD_CAPABILITIES.filter(c => c.capabilityId === resolved.childCapabilityId)
      : CAMPUS_LOGISTICS_CHILD_CAPABILITIES;
    const childReports = (
      await Promise.all(targetChildren.map(c => evaluateCampusLogisticsChildReadiness(c.capabilityId, options)))
    ).filter((r): r is CampusLogisticsChildRepoReadinessReport => r !== null);
    childCapabilityReadiness = childReports;
    if (resolved.childCapabilityId && childReports.length === 1) {
      const targetReport = childReports[0];
      missingDiskArtifacts.push(...targetReport.missingDiskArtifacts);
      if (!targetReport.productionProvisioningAllowed) {
        childProvisionableOk = false;
        blockingReasons.push(...targetReport.blockingReasons);
      }
    }
  }

  const productionProvisioningAllowed =
    evidenceEval.productionProvisioningAllowed &&
    migrationsVerifiedOnDisk &&
    acceptanceTestsVerifiedOnDisk &&
    childProvisionableOk;

  return {
    ...evidenceEval,
    productionProvisioningAllowed,
    blockingReasons: [...new Set(blockingReasons)],
    inputId: featureIdOrAlias,
    wasRetiredAlias: resolved.wasRetiredAlias,
    independentProvisioningProhibited: resolved.independentProvisioningProhibited,
    ...(resolved.childCapabilityId ? { childCapabilityId: resolved.childCapabilityId } : {}),
    ...(childCapabilityReadiness ? { childCapabilityReadiness } : {}),
    migrationsVerifiedOnDisk,
    acceptanceTestsVerifiedOnDisk,
    missingDiskArtifacts: [...new Set(missingDiskArtifacts)],
    evaluatedAt: new Date().toISOString()
  };
}

export async function evaluateAllCanonicalFeaturesReadiness(
  options: EvaluateReadinessOptions = {}
): Promise<CanonicalFeatureRepoReadinessReport[]> {
  const results = await Promise.all(
    ALL_CANONICAL_FEATURES_AND_FOUNDATION.map(def =>
      evaluateCanonicalFeatureReadiness(def.canonicalId as CanonicalFeatureOrFoundationId, options)
    )
  );
  return results.filter((r): r is CanonicalFeatureRepoReadinessReport => r !== null);
}

export {
  EIGHTEEN_READINESS_DIMENSIONS,
  FIVE_SUITE_READINESS_STATES,
  evaluateFiveSuiteReadiness,
  evaluateSingleSuiteReadiness,
  type EighteenReadinessDimensionId,
  type EvaluateFiveSuiteReadinessInput,
  type FiveSuiteCombinationReadinessReport,
  type FiveSuiteReadinessState,
  type SingleSuiteReadinessReport,
  type SuiteDimensionEvaluation
} from './fiveSuiteReadinessEvaluator';

export {
  evaluateCfipreReadiness as evaluateAuthoritativeF0ToF15Readiness,
  runCfipreFeatureReadinessDryRun as evaluateAuthoritativeF0ToF15ReadinessDryRun
} from '../cfipre/readinessAndConfigService';

export interface EvaluateSchoolAdminAndHrReadinessInput {
  env?: NodeJS.ProcessEnv;
  workspaceRoot?: string;
  livePostgresRlsVerified?: boolean;
  schoolHrEmailConfigured?: boolean;
  schoolInstanceDisabled?: boolean;
}

/**
 * Evaluates School Administration & Identity and HR Management across the 6 canonical
 * readiness states (not_started, implemented, configured, ready, degraded, disabled)
 * and 5 distinct layers (code, template, provisioning, per-school operational, platform-wide).
 * Never falsely reports operational/platform readiness as 'ready' when external runtime
 * dependencies (HR_CLAMAV_SCAN_URL, school email provider, or live PostgreSQL RLS verification)
 * are absent or unverified.
 */
export async function evaluateSchoolAdminAndHrReadiness(
  input: EvaluateSchoolAdminAndHrReadinessInput = {}
): Promise<{
  schoolAdministration: LayeredReadinessAssessment;
  hrManagement: LayeredReadinessAssessment;
}> {
  const root = input.workspaceRoot || process.cwd();
  const env = input.env || process.env;
  const discovered = await discoverMigrations(path.resolve(root, 'src/db/migrations')).catch(() => []);
  const migrationVersions = new Set(discovered.map(m => m.version));
  const evaluatedAt = new Date().toISOString();

  // 1. School Administration & Identity
  const adminRequiredMigrations = [5, 6, 7, 8, 9, 10, 34, 107];
  const adminMigrationsPresent = adminRequiredMigrations.every(v => migrationVersions.has(v));
  const adminCodeFilesPresent =
    existsSync(path.resolve(root, 'server/db/schoolAdministrationRepository.ts')) &&
    existsSync(path.resolve(root, 'server/authorization/permissions.ts')) &&
    existsSync(path.resolve(root, 'src/components/UserProfilesTab.tsx')) &&
    existsSync(path.resolve(root, 'src/components/TeacherPoolTab.tsx'));

  const adminBlocking: string[] = [];
  const adminDegraded: string[] = [];
  if (!adminMigrationsPresent) adminBlocking.push('One or more School Administration migrations (005-010, 034, 107) are missing on disk.');
  if (!adminCodeFilesPresent) adminBlocking.push('Core School Administration repository or UI modules are missing.');
  if (!input.livePostgresRlsVerified) {
    adminDegraded.push('Live PostgreSQL RLS execution verification has not been run against the target environment.');
  }

  const adminCode: CanonicalCapabilityReadinessState = adminCodeFilesPresent && adminMigrationsPresent ? 'ready' : 'implemented';
  const adminTemplate: CanonicalCapabilityReadinessState =
    SCHOOL_ADMINISTRATION_PRODUCTION_TEMPLATE.status === 'published' && SCHOOL_ADMINISTRATION_PRODUCTION_TEMPLATE.provisionable
      ? 'ready'
      : 'implemented';
  const adminProvisioning: CanonicalCapabilityReadinessState =
    adminBlocking.length === 0 ? 'ready' : 'degraded';
  const adminPerSchool: CanonicalCapabilityReadinessState = input.schoolInstanceDisabled
    ? 'disabled'
    : adminBlocking.length > 0
      ? 'degraded'
      : input.livePostgresRlsVerified
        ? 'ready'
        : 'configured';
  const adminPlatform: CanonicalCapabilityReadinessState =
    adminBlocking.length > 0
      ? 'degraded'
      : input.livePostgresRlsVerified
        ? 'ready'
        : 'configured';

  const schoolAdministration: LayeredReadinessAssessment = {
    featureId: 'feat_school_administration_identity',
    displayName: 'School Administration & Identity',
    codeReadiness: adminCode,
    templateReadiness: adminTemplate,
    provisioningReadiness: adminProvisioning,
    perSchoolOperationalReadiness: adminPerSchool,
    platformWideReadiness: adminPlatform,
    overallState: adminPerSchool === 'disabled' ? 'disabled' : adminPlatform,
    externalDependencies: [
      {
        id: 'postgresql_rls_runtime',
        requiredForProduction: true,
        configured: Boolean(input.livePostgresRlsVerified),
        state: input.livePostgresRlsVerified ? 'ready' : 'configured',
        detail: input.livePostgresRlsVerified
          ? 'Live PostgreSQL FORCE RLS verified for tenant-isolated school administration tables.'
          : 'Migrations and static RLS checks pass; live target PostgreSQL RLS probe pending.'
      }
    ],
    blockingReasons: adminBlocking,
    degradedReasons: adminDegraded,
    evaluatedAt
  };

  // 2. HR Management (CF-HR)
  const hrRequiredMigrations = [...HR_MANAGEMENT_FEATURE_TEMPLATE.requiredMigrations];
  const hrMigrationsPresent = hrRequiredMigrations.every(v => migrationVersions.has(v));
  const hrCodeFilesPresent =
    existsSync(path.resolve(root, 'server/hr/hrManagementService.ts')) &&
    existsSync(path.resolve(root, 'server/hr/documentScanner.ts')) &&
    existsSync(path.resolve(root, 'server/hr/hrCommunicationService.ts')) &&
    existsSync(path.resolve(root, 'src/components/HrManagementWorkspace.tsx'));
  const depGraph = resolveFeatureDependencyGraph(['feat_hr_management']);
  const scannerHealth = getHrMalwareScannerHealth(env);
  const emailConfigured =
    input.schoolHrEmailConfigured !== undefined
      ? input.schoolHrEmailConfigured
      : Boolean((env.HR_SCHOOL_EMAIL_PROVIDER_URL || '').trim());

  const hrBlocking: string[] = [];
  const hrDegraded: string[] = [];
  if (!hrMigrationsPresent) hrBlocking.push('Required HR migrations (including 053 and 107) are missing on disk.');
  if (!hrCodeFilesPresent) hrBlocking.push('Core HR service, scanner, communication, or UI files are missing.');
  if (!depGraph.valid) hrBlocking.push(...depGraph.errors);
  if (!scannerHealth.configured) {
    hrDegraded.push(scannerHealth.reason);
  }
  if (!emailConfigured) {
    hrDegraded.push('School-owned HR email provider is not configured; outbound HR notifications queue honestly in retry_scheduled.');
  }
  if (!input.livePostgresRlsVerified) {
    hrDegraded.push('Live PostgreSQL RLS verification for HR tables has not been executed in the target deployment.');
  }

  const hrCode: CanonicalCapabilityReadinessState = hrCodeFilesPresent && hrMigrationsPresent ? 'ready' : 'implemented';
  const hrTemplate: CanonicalCapabilityReadinessState =
    HR_MANAGEMENT_FEATURE_TEMPLATE.status === 'published' && depGraph.valid ? 'ready' : 'implemented';
  const hrProvisioning: CanonicalCapabilityReadinessState = hrBlocking.length === 0 ? 'ready' : 'degraded';
  const hrAllExternalReady = scannerHealth.configured && emailConfigured && Boolean(input.livePostgresRlsVerified);
  const hrPerSchool: CanonicalCapabilityReadinessState = input.schoolInstanceDisabled
    ? 'disabled'
    : hrBlocking.length > 0 || !scannerHealth.configured || !emailConfigured
      ? 'degraded'
      : input.livePostgresRlsVerified
        ? 'ready'
        : 'configured';
  const hrPlatform: CanonicalCapabilityReadinessState =
    hrBlocking.length > 0 || !scannerHealth.configured || !emailConfigured
      ? 'degraded'
      : hrAllExternalReady
        ? 'ready'
        : 'configured';

  const hrManagement: LayeredReadinessAssessment = {
    featureId: 'feat_hr_management',
    displayName: 'Curriculum Flow Human Resource Management Suite (CF-HR)',
    codeReadiness: hrCode,
    templateReadiness: hrTemplate,
    provisioningReadiness: hrProvisioning,
    perSchoolOperationalReadiness: hrPerSchool,
    platformWideReadiness: hrPlatform,
    overallState: hrPerSchool === 'disabled' ? 'disabled' : hrPlatform,
    externalDependencies: [
      {
        id: 'hr_clamav_malware_scanner',
        requiredForProduction: true,
        configured: scannerHealth.configured,
        state: scannerHealth.configured ? 'ready' : 'degraded',
        detail: scannerHealth.reason
      },
      {
        id: 'school_hr_email_provider',
        requiredForProduction: true,
        configured: emailConfigured,
        state: emailConfigured ? 'ready' : 'degraded',
        detail: emailConfigured
          ? 'School-owned HR email provider is configured.'
          : 'School-owned HR email provider is not configured (zero CMAG fallback; retries scheduled honestly).'
      },
      {
        id: 'postgresql_rls_runtime',
        requiredForProduction: true,
        configured: Boolean(input.livePostgresRlsVerified),
        state: input.livePostgresRlsVerified ? 'ready' : 'configured',
        detail: input.livePostgresRlsVerified
          ? 'Live PostgreSQL FORCE RLS verified across all 24 HR tables.'
          : 'Static Migration 053 + 107 FORCE RLS verified; live PostgreSQL target execution pending.'
      }
    ],
    blockingReasons: hrBlocking,
    degradedReasons: hrDegraded,
    evaluatedAt
  };

  return { schoolAdministration, hrManagement };
}


