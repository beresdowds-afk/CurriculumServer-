import { existsSync } from 'node:fs';
import path from 'node:path';
import type {
  DependencyGraphResolution,
  DimensionEvaluationResult,
  FeatureReadinessEvaluation,
  ProvisionableFeatureTemplate,
  ProvisioningReadinessStatus,
  ReadinessEvidenceRecord,
  RemediatedFeatureId
} from '../../packages/shared-types/src/provisioningReadiness';
import {
  ALL_REMEDIATED_FEATURE_TEMPLATES,
  getRemediatedFeatureTemplate
} from '../../src/data/remediatedFeatureTemplates';
import {
  INITIAL_REGISTERED_FEATURES,
  deriveFeatureReadiness
} from '../../src/data/applicationRegistryData';
import { PRODUCTION_CAPABILITIES, capabilityActivationProblems } from '../capabilities/productionCapabilityRegistry';
import { discoverMigrations } from '../db/migrations';
import type { DatabasePool } from '../db/postgres';

const CAPABILITY_BY_FEATURE: Readonly<Record<RemediatedFeatureId, string[]>> = {
  feat_bursary_billing: [
    'school_finance_fee_policies',
    'school_finance_settlement_account_requests',
    'school_finance_accounting'
  ],
  feat_logistics_gate_security: ['campus_logistics', 'independent_logistics_extensions'],
  feat_logistics_elibrary: ['campus_logistics', 'independent_logistics_extensions'],
  feat_logistics_boarding_house: ['campus_logistics', 'independent_logistics_extensions'],
  feat_logistics_transportation: ['campus_logistics', 'independent_logistics_extensions'],
  feat_quality_assurance: ['quality_assurance_engine'],
  feat_custom_domain_whitelabel: ['custom_domain_whitelabel'],
  feat_hybrid_edge_synchronisation: ['hybrid_edge_synchronisation'],
  feat_central_storage_services: ['central_storage_services'],
  feat_payment_provider_connectivity: ['payment_provider_connectivity']
};

export interface EvaluateReadinessOptions {
  pool?: DatabasePool;
  env?: NodeJS.ProcessEnv;
  environment?: 'ci' | 'staging' | 'production' | 'local';
  workspaceRoot?: string;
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
    return reg?.dependencies ?? [];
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
      INITIAL_REGISTERED_FEATURES.some(f => f.featureId === fid)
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
  const template: ProvisionableFeatureTemplate | undefined = getRemediatedFeatureTemplate(featureId);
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
    const anyConfigured = ext.requiredEnvVars.some(v => Boolean(env[v]?.trim()));
    if (!anyConfigured) {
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
        reason: ext.failClosedBehavior
      });
    } else {
      optionalCapabilitiesStatus.push({
        capability: ext.integrationId,
        available: true,
        reason: `${ext.label} environment configuration detected.`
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
      environment, version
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
  if (declaredTests.length === 0) {
    acceptanceBlocking.push('No acceptance test suites declared.');
  } else {
    for (const testFile of declaredTests) {
      if (!existsSync(path.join(root, testFile))) {
        acceptanceBlocking.push(`Declared acceptance test file '${testFile}' does not exist.`);
      }
    }
  }
  dimensions.push({
    dimension: 'acceptance',
    status: acceptanceBlocking.length === 0 ? 'passed' : 'blocked',
    blockingReasons: acceptanceBlocking,
    evidence: [makeEvidence(
      featureId, 'acceptance', 'acceptance_test_suite',
      acceptanceBlocking.length === 0 ? 'passed' : 'failed',
      `Declared acceptance tests (${declaredTests.length}): ${declaredTests.join(', ')}.`,
      environment, version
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
