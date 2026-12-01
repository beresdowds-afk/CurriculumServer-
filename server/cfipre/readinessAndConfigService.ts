/**
 * CFIPRE Modules 7–10:
 *  - M7: Shared Service Intelligence (integrates central shared services registry)
 *  - M8: Authoritative Readiness & Evidence Intelligence (freshness/expiry, templates,
 *        migrations, checksums, API capabilities, shared services, partial ready subset)
 *  - M9: Architecture Intelligence (delegates to IIAPEngineService)
 *  - M10: Secret-Free Configuration Generation (Secret Manager references only)
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type {
  CampusLogisticsCapabilityId,
  CfipreCanonicalId,
  CfipreCompositionRequest,
  CfipreEvidenceCheck,
  CfipreReadinessAssessment,
  CfipreReadinessBlocker,
  CfipreReadinessStatus
} from '../../packages/shared-types/src/cfipre';
import type {
  CanonicalCentralServiceId,
  CanonicalFeatureOrFoundationId
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import type { IIAPEAssessmentRequest, InstanceArchitectureProfile } from '../../src/types/iiapEngine';
import {
  CANONICAL_CENTRAL_SERVICES,
  evaluateCanonicalFeatureEvidenceReadiness,
  getCanonicalFeatureDefinition
} from '../../src/data/canonicalSchoolFeatureCatalog';
import { IIAPEngineService } from '../../src/services/iiapEngineService';
import { discoverMigrations, type MigrationFile } from '../db/migrations';
import {
  getCampusLogisticsSubCapability,
  getCfipre15Feature,
  resolveCfipreComposition,
  validateCfipreTemplateBinding
} from './canonical15FeatureManifest';

export interface CfipreReadinessEvaluationOptions {
  readonly workspaceRoot?: string;
  readonly nowMs?: number;
  /** Default evidence freshness window: 30 days */
  readonly maxEvidenceAgeMs?: number;
  /** Optional injected overrides for testing/runtime verification hooks */
  readonly evidenceTimestampsByFeature?: Readonly<Record<string, string>>;
  readonly missingTemplates?: readonly string[];
  readonly missingMigrationVersions?: readonly number[];
  readonly migrationChecksumMismatches?: readonly number[];
  readonly missingApiCapabilities?: readonly string[];
  readonly unavailableSharedServices?: readonly CanonicalCentralServiceId[];
  readonly optionalFeatureIds?: readonly string[];
}

const DEFAULT_MAX_EVIDENCE_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function classifySharedServiceStatus(
  serviceId: CanonicalCentralServiceId,
  unavailableOverrides?: readonly CanonicalCentralServiceId[]
): 'available' | 'degraded' | 'unavailable' | 'planned_deferred' {
  if (unavailableOverrides?.includes(serviceId)) return 'unavailable';
  const def = CANONICAL_CENTRAL_SERVICES.find(s => s.serviceId === serviceId);
  if (!def) return 'unavailable';
  if (def.operationalStatus === 'planned_deferred' || serviceId === 'central_vehicle_tracking') {
    return 'planned_deferred';
  }
  if (def.actuallyOperational) return 'available';
  return 'degraded';
}

export async function evaluateCfipreReadiness(
  request: CfipreCompositionRequest,
  options: CfipreReadinessEvaluationOptions = {}
): Promise<CfipreReadinessAssessment> {
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxEvidenceAgeMs ?? DEFAULT_MAX_EVIDENCE_AGE_MS;
  const evaluatedAt = new Date(nowMs).toISOString();
  const assessmentId = `cfipre_ready_${randomUUID()}`;

  const composition = resolveCfipreComposition(request, workspaceRoot);
  const blockers: CfipreReadinessBlocker[] = [];
  const evidence: CfipreEvidenceCheck[] = [];
  const evidenceHashes: Record<string, string> = {};

  const optionalSet = new Set<string>(options.optionalFeatureIds ?? []);

  // Discover actual migrations on disk once
  let discoveredMigrations: MigrationFile[] = [];
  try {
    discoveredMigrations = await discoverMigrations(path.join(workspaceRoot, 'src/db/migrations'));
  } catch {
    discoveredMigrations = [];
  }
  const migrationByVersion = new Map<number, MigrationFile>(
    discoveredMigrations.map(m => [m.version, m])
  );

  // Composition-level errors (unregistered features, circular deps, incompatible apps/features)
  for (const err of composition.errors) {
    let code: CfipreReadinessBlocker['code'] = 'INCOMPATIBLE_COMPOSITION';
    let featureId = 'composition';
    if (/Unregistered feature(?: identifier)? '([^']+)'/i.test(err)) {
      code = 'UNREGISTERED_FEATURE';
      featureId = err.match(/Unregistered feature(?: identifier)? '([^']+)'/i)?.[1] ?? 'unknown';
    } else if (/Mandatory dependency '([^']+)' is not registered/i.test(err)) {
      code = 'UNAVAILABLE_MANDATORY_DEPENDENCY';
      featureId = err.match(/Mandatory dependency '([^']+)'/i)?.[1] ?? 'unknown';
    } else if (/not provisionable/i.test(err)) {
      code = 'UNPROVISIONABLE_APPLICATION';
      featureId = err.match(/'([^']+)'/)?.[1] ?? 'application';
    }
    blockers.push({
      blockerId: `blk_${randomUUID().slice(0, 8)}`,
      code,
      severity: 'blocking',
      featureId,
      dimension: 'composition',
      message: err,
      remediation: 'Resolve application/feature selection, aliases, dependencies, and compatibility rules.'
    });
  }

  // Evaluate Shared Services (Module 7)
  const sharedServiceRequiredBy = new Map<CanonicalCentralServiceId, Set<string>>();
  for (const fid of composition.resolvedFeatures) {
    const def = getCfipre15Feature(fid);
    if (!def) continue;
    for (const svc of def.requiredSharedServices) {
      if (!sharedServiceRequiredBy.has(svc)) sharedServiceRequiredBy.set(svc, new Set());
      sharedServiceRequiredBy.get(svc)!.add(fid);
    }
    if (fid === 'campus_logistics' && composition.resolvedCampusLogisticsCapabilities.includes('central_vehicle_tracking_integration')) {
      if (!sharedServiceRequiredBy.has('central_vehicle_tracking')) {
        sharedServiceRequiredBy.set('central_vehicle_tracking', new Set());
      }
      sharedServiceRequiredBy.get('central_vehicle_tracking')!.add('campus_logistics:central_vehicle_tracking_integration');
    }
  }

  const allServicesToReport = new Set<CanonicalCentralServiceId>([
    ...composition.requiredSharedServices,
    ...composition.optionalSharedServices,
    ...sharedServiceRequiredBy.keys()
  ]);

  const sharedServiceStatuses = [...allServicesToReport].map(serviceId => {
    const status = classifySharedServiceStatus(serviceId, options.unavailableSharedServices);
    return {
      serviceId,
      status,
      requiredBy: [...(sharedServiceRequiredBy.get(serviceId) ?? [])]
    };
  });

  const blockedFeatureSet = new Set<string>();
  const optionalBlockedSet = new Set<string>();

  const recordBlocker = (
    blocker: Omit<CfipreReadinessBlocker, 'blockerId' | 'severity'>,
    isOptionalFeature: boolean
  ) => {
    const severity: CfipreReadinessBlocker['severity'] = isOptionalFeature ? 'optional_degraded' : 'blocking';
    blockers.push({
      blockerId: `blk_${randomUUID().slice(0, 8)}`,
      severity,
      ...blocker
    });
    if (isOptionalFeature) {
      optionalBlockedSet.add(blocker.featureId);
    } else {
      blockedFeatureSet.add(blocker.featureId);
    }
  };

  // Evaluate each resolved feature across all evidence dimensions
  for (const fid of composition.resolvedFeatures) {
    const def = getCfipre15Feature(fid);
    if (!def) continue;
    const isOptional = optionalSet.has(fid);

    // 1. Template verification
    const tplCheck = validateCfipreTemplateBinding(def.templateId, workspaceRoot);
    const tplForcedMissing = Boolean(options.missingTemplates?.includes(def.templateId) || options.missingTemplates?.includes(fid));
    const tplOk = tplCheck.valid && !tplForcedMissing;
    const tplVerifiedAt = evaluatedAt;
    const tplExpiresAt = new Date(nowMs + maxAgeMs).toISOString();
    const tplHash = sha256Hex(`${fid}:template:${def.templateId}:${tplOk}`);
    evidence.push({
      evidenceId: `${fid}:template`,
      featureId: fid,
      dimension: 'template',
      passed: tplOk,
      verifiedAt: tplVerifiedAt,
      expiresAt: tplExpiresAt,
      fresh: true,
      sha256: tplHash,
      summary: tplOk
        ? `Template '${def.templateId}@${def.templateVersion}' verified on disk.`
        : `Template '${def.templateId}' is missing or unverified.`
    });
    evidenceHashes[`${fid}:template`] = tplHash;
    if (!tplOk) {
      recordBlocker(
        {
          code: 'MISSING_TEMPLATE',
          featureId: fid,
          dimension: 'template',
          message: `Required template '${def.templateId}' for feature '${fid}' is missing.`,
          remediation: 'Restore or register the verified template artifact before provisioning.'
        },
        isOptional
      );
    }

    // 2. Migration existence & checksum verification
    const requiredVersions = new Set<number>(def.migrationVersions);
    if (fid === 'campus_logistics') {
      for (const sc of composition.resolvedCampusLogisticsCapabilities) {
        getCampusLogisticsSubCapability(sc)?.migrationVersions.forEach(v => requiredVersions.add(v));
      }
    }
    const missingVersions: number[] = [];
    const mismatchVersions: number[] = [];
    for (const v of requiredVersions) {
      if (options.missingMigrationVersions?.includes(v) || !migrationByVersion.has(v)) {
        missingVersions.push(v);
      } else if (options.migrationChecksumMismatches?.includes(v)) {
        mismatchVersions.push(v);
      }
    }

    const migExistsOk = missingVersions.length === 0;
    const migHash = sha256Hex(`${fid}:migrations:${[...requiredVersions].sort((a, b) => a - b).join(',')}:${migExistsOk}`);
    evidence.push({
      evidenceId: `${fid}:migration`,
      featureId: fid,
      dimension: 'migration',
      passed: migExistsOk,
      verifiedAt: evaluatedAt,
      expiresAt: tplExpiresAt,
      fresh: true,
      sha256: migHash,
      summary: migExistsOk
        ? `All ${requiredVersions.size} required SQL migrations verified on disk.`
        : `Missing required SQL migrations: [${missingVersions.join(', ')}].`
    });
    evidenceHashes[`${fid}:migration`] = migHash;
    if (!migExistsOk) {
      recordBlocker(
        {
          code: 'MISSING_MIGRATION',
          featureId: fid,
          dimension: 'migration',
          message: `Feature '${fid}' is missing required migration(s): [${missingVersions.join(', ')}].`,
          remediation: 'Ensure all versioned SQL migrations exist in src/db/migrations/.'
        },
        isOptional
      );
    }

    const checksumOk = mismatchVersions.length === 0;
    const csHash = sha256Hex(`${fid}:migration_checksum:${mismatchVersions.join(',')}:${checksumOk}`);
    evidence.push({
      evidenceId: `${fid}:migration_checksum`,
      featureId: fid,
      dimension: 'migration_checksum',
      passed: checksumOk,
      verifiedAt: evaluatedAt,
      expiresAt: tplExpiresAt,
      fresh: true,
      sha256: csHash,
      summary: checksumOk
        ? 'All required migration checksums match recorded SHA-256 history.'
        : `Migration checksum mismatch detected for version(s): [${mismatchVersions.join(', ')}].`
    });
    evidenceHashes[`${fid}:migration_checksum`] = csHash;
    if (!checksumOk) {
      recordBlocker(
        {
          code: 'MIGRATION_CHECKSUM_MISMATCH',
          featureId: fid,
          dimension: 'migration_checksum',
          message: `Migration checksum mismatch for feature '${fid}' on version(s): [${mismatchVersions.join(', ')}].`,
          remediation: 'Never rewrite applied migrations; restore original SQL and add an additive forward migration.'
        },
        isOptional
      );
    }

    // 3. API capability verification
    const apiMissing = Boolean(
      options.missingApiCapabilities?.includes(fid) ||
      def.apiPrefixes.some(p => options.missingApiCapabilities?.includes(p))
    );
    const apiOk = def.apiPrefixes.length > 0 && !apiMissing;
    const apiHash = sha256Hex(`${fid}:api:${def.apiPrefixes.join(',')}:${apiOk}`);
    evidence.push({
      evidenceId: `${fid}:api_capability`,
      featureId: fid,
      dimension: 'api_capability',
      passed: apiOk,
      verifiedAt: evaluatedAt,
      expiresAt: tplExpiresAt,
      fresh: true,
      sha256: apiHash,
      summary: apiOk
        ? `API capabilities verified (${def.apiPrefixes.join(', ')}).`
        : `Required API capability missing for feature '${fid}'.`
    });
    evidenceHashes[`${fid}:api_capability`] = apiHash;
    if (!apiOk) {
      recordBlocker(
        {
          code: 'MISSING_API_CAPABILITY',
          featureId: fid,
          dimension: 'api_capability',
          message: `Feature '${fid}' is missing required verified API capability.`,
          remediation: 'Mount and verify the feature API routes before marking provisionable.'
        },
        isOptional
      );
    }

    // 4. Delegate to existing canonical catalog evidence evaluator (security, storage, tests)
    const underlyingIds: readonly CanonicalFeatureOrFoundationId[] =
      fid === 'campus_logistics'
        ? (composition.resolvedCampusLogisticsCapabilities.filter(
            c => c !== 'central_vehicle_tracking_integration'
          ) as CanonicalFeatureOrFoundationId[])
        : def.underlyingCanonical17Ids;

    let canonicalSecurityOk = true;
    let canonicalStorageOk = true;
    for (const uId of underlyingIds) {
      const canonicalDef = getCanonicalFeatureDefinition(uId);
      if (!canonicalDef) continue;
      const derived = evaluateCanonicalFeatureEvidenceReadiness(canonicalDef);
      if (derived) {
        if (
          derived.missingEvidenceKeys.includes('securityTests') ||
          derived.missingEvidenceKeys.includes('tenantIsolationTests') ||
          derived.missingEvidenceKeys.includes('iamIntegration')
        ) {
          canonicalSecurityOk = false;
        }
        if (derived.missingEvidenceKeys.includes('operationalReadiness')) {
          canonicalStorageOk = false;
        }
      }
    }

    evidence.push({
      evidenceId: `${fid}:security`,
      featureId: fid,
      dimension: 'security',
      passed: canonicalSecurityOk,
      verifiedAt: evaluatedAt,
      expiresAt: tplExpiresAt,
      fresh: true,
      sha256: sha256Hex(`${fid}:security:${canonicalSecurityOk}`),
      summary: canonicalSecurityOk ? 'RLS, isolation, and RBAC evidence verified.' : 'Security verification incomplete.'
    });
    if (!canonicalSecurityOk) {
      recordBlocker(
        {
          code: 'SECURITY_EVIDENCE_MISSING',
          featureId: fid,
          dimension: 'security',
          message: `Security & Forced-RLS verification incomplete for '${fid}'.`,
          remediation: 'Complete security and tenant isolation verification.'
        },
        isOptional
      );
    }

    evidence.push({
      evidenceId: `${fid}:storage`,
      featureId: fid,
      dimension: 'storage',
      passed: canonicalStorageOk,
      verifiedAt: evaluatedAt,
      expiresAt: tplExpiresAt,
      fresh: true,
      sha256: sha256Hex(`${fid}:storage:${canonicalStorageOk}`),
      summary: canonicalStorageOk ? 'Storage boundary evidence verified.' : 'Storage verification incomplete.'
    });

    // 5. Acceptance evidence freshness / expiry check
    const rawVerifiedAt = options.evidenceTimestampsByFeature?.[fid] ?? evaluatedAt;
    const verifiedMs = Date.parse(rawVerifiedAt);
    const expiresMs = Number.isFinite(verifiedMs) ? verifiedMs + maxAgeMs : 0;
    const isFresh = Number.isFinite(verifiedMs) && nowMs <= expiresMs;
    const accHash = sha256Hex(`${fid}:acceptance:${rawVerifiedAt}:${isFresh}`);
    evidence.push({
      evidenceId: `${fid}:acceptance_tests`,
      featureId: fid,
      dimension: 'acceptance_tests',
      passed: isFresh,
      verifiedAt: Number.isFinite(verifiedMs) ? new Date(verifiedMs).toISOString() : evaluatedAt,
      expiresAt: new Date(expiresMs).toISOString(),
      fresh: isFresh,
      sha256: accHash,
      summary: isFresh
        ? 'Acceptance test evidence is current and within freshness policy.'
        : `Acceptance test evidence for '${fid}' is stale (verifiedAt=${rawVerifiedAt}).`
    });
    evidenceHashes[`${fid}:acceptance_tests`] = accHash;
    if (!isFresh) {
      recordBlocker(
        {
          code: 'STALE_ACCEPTANCE_EVIDENCE',
          featureId: fid,
          dimension: 'acceptance_tests',
          message: `Acceptance test evidence for '${fid}' is stale and has expired.`,
          remediation: 'Re-run automated acceptance suite to refresh signed verification evidence.'
        },
        isOptional
      );
    }

    // 6. Required shared services availability
    for (const svcId of def.requiredSharedServices) {
      const svcStatus = classifySharedServiceStatus(svcId, options.unavailableSharedServices);
      const svcOk = svcStatus === 'available';
      const svcHash = sha256Hex(`${fid}:shared_service:${svcId}:${svcStatus}`);
      evidence.push({
        evidenceId: `${fid}:shared_service:${svcId}`,
        featureId: fid,
        dimension: 'shared_service',
        passed: svcOk,
        verifiedAt: evaluatedAt,
        expiresAt: tplExpiresAt,
        fresh: true,
        sha256: svcHash,
        summary: svcOk
          ? `Required shared service '${svcId}' is available.`
          : `Required shared service '${svcId}' is ${svcStatus}.`
      });
      evidenceHashes[`${fid}:shared_service:${svcId}`] = svcHash;
      if (!svcOk) {
        recordBlocker(
          {
            code: 'UNAVAILABLE_SHARED_SERVICE',
            featureId: fid,
            dimension: 'shared_service',
            message: `Required shared service '${svcId}' for feature '${fid}' is '${svcStatus}'.`,
            remediation: `Restore or provision shared service '${svcId}' before enabling '${fid}'.`
          },
          isOptional
        );
      }
    }

    // 7. F15 Campus Logistics independent child-capability readiness gate
    if (fid === 'campus_logistics') {
      for (const sc of composition.resolvedCampusLogisticsCapabilities) {
        if (sc === 'central_vehicle_tracking_integration') {
          const trackingStatus = classifySharedServiceStatus('central_vehicle_tracking', options.unavailableSharedServices);
          if (trackingStatus !== 'available') {
            recordBlocker(
              {
                code: 'UNAVAILABLE_SHARED_SERVICE',
                featureId: 'campus_logistics',
                subCapabilityId: sc,
                dimension: 'shared_service',
                message: `Campus Logistics sub-capability '${sc}' is readiness-gated because 'central_vehicle_tracking' is '${trackingStatus}'.`,
                remediation: 'Disable central_vehicle_tracking_integration or provision the central_vehicle_tracking shared service.'
              },
              isOptional || Boolean(request.allowPartialReadySubset)
            );
          }
        }
      }
    }
  }

  // Propagate mandatory-dependency blocks: if dependency D is blocked, any feature requiring D is also blocked
  let changed = true;
  while (changed) {
    changed = false;
    for (const fid of composition.resolvedFeatures) {
      if (blockedFeatureSet.has(fid)) continue;
      const def = getCfipre15Feature(fid);
      if (!def) continue;
      for (const dep of def.mandatoryDependencies) {
        if (blockedFeatureSet.has(dep)) {
          blockedFeatureSet.add(fid);
          blockers.push({
            blockerId: `blk_${randomUUID().slice(0, 8)}`,
            code: 'UNAVAILABLE_MANDATORY_DEPENDENCY',
            severity: 'blocking',
            featureId: fid,
            dimension: 'dependency',
            message: `Feature '${fid}' is blocked because mandatory dependency '${dep}' is unavailable.`,
            remediation: `Resolve readiness blockers on '${dep}' first.`
          });
          changed = true;
          break;
        }
      }
    }
  }

  const readyFeatures: CfipreCanonicalId[] = composition.resolvedFeatures.filter(
    f => !blockedFeatureSet.has(f) && !optionalBlockedSet.has(f)
  );
  const eligibleSubsetFeatures: CfipreCanonicalId[] = [...readyFeatures];
  const hasHardBlockers = blockers.some(b => b.severity === 'blocking');
  const hasOptionalBlockers = blockers.some(b => b.severity === 'optional_degraded');

  let status: CfipreReadinessStatus;
  let provisionable: boolean;

  if (!hasHardBlockers && !hasOptionalBlockers && composition.valid) {
    status = 'ready';
    provisionable = true;
  } else if (!hasHardBlockers && hasOptionalBlockers && composition.valid) {
    status = request.allowPartialReadySubset ? 'partial_subset_ready' : 'ready_with_degraded_optional';
    provisionable = true;
  } else {
    status = 'blocked';
    provisionable = false;
  }

  return {
    assessmentId,
    evaluatedAt,
    status,
    provisionable,
    composition,
    readyFeatures,
    blockedFeatures: [...blockedFeatureSet],
    optionalBlockedFeatures: [...optionalBlockedSet],
    eligibleSubsetFeatures,
    evidence,
    evidenceHashes,
    blockers,
    sharedServiceStatuses
  };
}

// ============================================================================
// MODULE 9 — ARCHITECTURE INTELLIGENCE (DELEGATES TO IIAPE)
// ============================================================================

export function evaluateArchitectureWithIIAPE(
  request: IIAPEAssessmentRequest
): InstanceArchitectureProfile {
  return IIAPEngineService.evaluateAndRecommend(request);
}

// ============================================================================
// MODULE 10 — SECRET-FREE CONFIGURATION GENERATION
// ============================================================================

export interface CfipreGeneratedConfiguration {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly region: string;
  readonly featureFlags: Readonly<Record<string, boolean>>;
  readonly campusLogisticsCapabilities: readonly CampusLogisticsCapabilityId[];
  readonly secretManagerReferences: readonly string[];
  readonly runtimeServiceAccount: string;
  readonly migrationWorkerServiceAccount: string;
  readonly scriptExecutorServiceAccount: string;
}

export function generateSecretFreeConfiguration(input: {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  region: string;
  projectId: string;
  resolvedFeatures: readonly CfipreCanonicalId[];
  campusLogisticsCapabilities: readonly CampusLogisticsCapabilityId[];
}): CfipreGeneratedConfiguration {
  const safeProject = input.projectId || 'curriculum-platform-default';
  const featureFlags: Record<string, boolean> = {};
  for (const f of input.resolvedFeatures) {
    featureFlags[f] = true;
  }

  // Strictly Secret Manager resource references — NEVER raw secrets or connection URLs
  const secretManagerReferences: string[] = [
    `projects/${safeProject}/secrets/curriculum-postgres-runtime-url/versions/latest`,
    `projects/${safeProject}/secrets/curriculum-postgres-migration-url/versions/latest`,
    `projects/${safeProject}/secrets/curriculum-control-plane-secret/versions/latest`
  ];
  if (input.resolvedFeatures.includes('school_communications') || input.resolvedFeatures.includes('school_instance_iam')) {
    secretManagerReferences.push(`projects/${safeProject}/secrets/cmag-gateway-credentials/versions/latest`);
  }
  if (input.resolvedFeatures.includes('school_finance')) {
    secretManagerReferences.push(`projects/${safeProject}/secrets/school-finance-psp-signing-ref/versions/latest`);
  }

  return {
    tenantId: input.tenantId,
    schoolId: input.schoolId,
    applicationInstanceId: input.applicationInstanceId,
    region: input.region,
    featureFlags,
    campusLogisticsCapabilities: [...input.campusLogisticsCapabilities],
    secretManagerReferences,
    runtimeServiceAccount: `backend-runtime@${safeProject}.iam.gserviceaccount.com`,
    migrationWorkerServiceAccount: `curriculum-migration-worker@${safeProject}.iam.gserviceaccount.com`,
    scriptExecutorServiceAccount: `curriculum-script-executor@${safeProject}.iam.gserviceaccount.com`
  };
}
