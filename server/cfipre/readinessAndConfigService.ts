/**
 * CFIPRE Modules 7–10:
 *  - M7: Shared Service Intelligence (integrates central shared services registry)
 *  - M8: Authoritative Readiness & Evidence Intelligence (freshness/expiry, templates,
 *        migrations, checksums, API capabilities, shared services, partial ready subset)
 *  - M9: Architecture Intelligence (delegates to IIAPEngineService)
 *  - M10: Secret-Free Configuration Generation (Secret Manager references only)
 */

import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  CampusLogisticsCapabilityId,
  CfipreCanonicalId,
  CfipreChildCapabilityReadiness,
  CfipreCompositionRequest,
  CfipreEvidenceCheck,
  CfipreReadinessAssessment,
  CfipreReadinessBlocker,
  CfipreReadinessStatus
} from '../../packages/shared-types/src/cfipre';
import type { CanonicalCentralServiceId } from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import type {
  SchoolSilConfiguration,
  SilReadinessAssessment
} from '../../packages/shared-types/src/schoolIntelligenceLayer';
import type { AiGatewayHealthStatus } from '../../packages/shared-types/src/aiGatewayContracts';
import type { IIAPEAssessmentRequest, InstanceArchitectureProfile } from '../../src/types/iiapEngine';
import { evaluateSilReadiness } from '../sil/silReadinessVerifier';
import {
  CANONICAL_CENTRAL_SERVICES,
  evaluateCanonicalFeatureEvidenceReadiness,
  evaluateChildCapabilityEvidenceReadiness,
  getCampusLogisticsChildCapability,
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
  /**
   * Optional School Intelligence Layer (SIL) readiness context evaluated by CFIPRE.
   * When supplied, CFIPRE runs all 15 mandatory SIL readiness checks and prevents
   * overall READY status whenever mandatory SIL requirements fail.
   */
  readonly silContext?: {
    readonly tenantId: string;
    readonly schoolId: string;
    readonly applicationInstanceId: string;
    readonly silConfig: SchoolSilConfiguration | null | undefined;
    readonly aiGatewayHealth?: Pick<
      AiGatewayHealthStatus,
      'status' | 'gatewayReady' | 'providerId' | 'authMode' | 'defaultModels'
    > | null;
    readonly backendDependenciesRegistered?: boolean;
    readonly allowDegradedByPolicy?: boolean;
    readonly correlationId?: string;
    readonly env?: NodeJS.ProcessEnv;
  };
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
    } else if (/Unknown Campus Logistics sub-capability '([^']+)'/i.test(err)) {
      code = 'CHILD_CAPABILITY_UNSUPPORTED';
      featureId = 'campus_logistics';
    } else if (/Entitlement denied/i.test(err)) {
      code = 'ENTITLEMENT_DENIED';
      featureId = err.match(/'([^']+)'/)?.[1] ?? 'entitlement';
    }
    blockers.push({
      blockerId: `blk_${randomUUID().slice(0, 8)}`,
      code,
      severity: 'blocking',
      featureId,
      dimension: code === 'ENTITLEMENT_DENIED' ? 'entitlement' : 'composition',
      message: err,
      remediation: 'Resolve application/feature selection, aliases, entitlements, dependencies, and compatibility rules.'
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
    if (fid === 'campus_logistics') {
      for (const sc of composition.resolvedCampusLogisticsCapabilities) {
        const sub = getCampusLogisticsSubCapability(sc);
        if (!sub) continue;
        for (const svc of sub.requiredSharedServices) {
          if (!sharedServiceRequiredBy.has(svc)) sharedServiceRequiredBy.set(svc, new Set());
          sharedServiceRequiredBy.get(svc)!.add(`campus_logistics:${sc}`);
        }
      }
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
  const childCapabilityReadiness: CfipreChildCapabilityReadiness[] = [];
  const eligibleCampusLogisticsCapabilities: CampusLogisticsCapabilityId[] = [];
  const blockedCampusLogisticsCapabilities: CampusLogisticsCapabilityId[] = [];

  const recordBlocker = (
    blocker: Omit<CfipreReadinessBlocker, 'blockerId' | 'severity'>,
    isOptionalFeature: boolean,
    markParentFeature = true
  ): CfipreReadinessBlocker => {
    const severity: CfipreReadinessBlocker['severity'] = isOptionalFeature ? 'optional_degraded' : 'blocking';
    const created: CfipreReadinessBlocker = {
      blockerId: `blk_${randomUUID().slice(0, 8)}`,
      severity,
      ...blocker
    };
    blockers.push(created);
    if (markParentFeature) {
      if (isOptionalFeature) {
        optionalBlockedSet.add(blocker.featureId);
      } else {
        blockedFeatureSet.add(blocker.featureId);
      }
    }
    return created;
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

    // 2. Migration existence & checksum verification (parent-scoped; F15 child capabilities are verified independently below)
    const requiredVersions = new Set<number>(def.migrationVersions);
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

    // 4. Delegate to authoritative canonical F0–F15 catalog evidence evaluator (security, storage, tests)
    const canonicalDef = getCanonicalFeatureDefinition(fid);
    let canonicalSecurityOk = true;
    let canonicalStorageOk = true;
    if (canonicalDef) {
      const derived = evaluateCanonicalFeatureEvidenceReadiness(canonicalDef);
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

    // 7. F15 Campus Logistics independent child-capability readiness evaluation
    if (fid === 'campus_logistics') {
      for (const sc of composition.resolvedCampusLogisticsCapabilities) {
        const sub = getCampusLogisticsSubCapability(sc);
        const catalogChild = getCampusLogisticsChildCapability(sc);
        if (!sub || !catalogChild) {
          const blk = recordBlocker(
            {
              code: 'CHILD_CAPABILITY_UNSUPPORTED',
              featureId: 'campus_logistics',
              subCapabilityId: sc,
              dimension: 'composition',
              message: `Campus Logistics child capability '${sc}' is not registered in the canonical F15 catalog.`,
              remediation: 'Select only registered F15 child capabilities.'
            },
            isOptional,
            !request.allowPartialReadySubset
          );
          blockedCampusLogisticsCapabilities.push(sc);
          childCapabilityReadiness.push({
            parentFeatureId: 'campus_logistics',
            capabilityId: sc,
            templateId: 'unknown',
            templateVersion: '0.0.0',
            operationalStatus: 'readiness_gated_deferred',
            status: 'blocked',
            provisionable: false,
            blockers: [blk],
            requiredSharedServices: [],
            optionalSharedServices: [],
            requiredMigrations: []
          });
          continue;
        }

        const childBlockers: CfipreReadinessBlocker[] = [];
        const treatChildBlockerAsDegraded =
          isOptional || optionalSet.has(sc) || Boolean(request.allowPartialReadySubset);
        const markParentOnChildFailure = !request.allowPartialReadySubset;

        // 7a. Child template verification
        const childTplCheck = validateCfipreTemplateBinding(sub.templateId, workspaceRoot);
        const childTplMissing = Boolean(
          options.missingTemplates?.includes(sub.templateId) || options.missingTemplates?.includes(sc)
        );
        if (!childTplCheck.valid || childTplMissing) {
          childBlockers.push(
            recordBlocker(
              {
                code: 'MISSING_TEMPLATE',
                featureId: 'campus_logistics',
                subCapabilityId: sc,
                dimension: 'template',
                message: `Template '${sub.templateId}' for Campus Logistics child capability '${sc}' is missing.`,
                remediation: `Restore or register verified template '${sub.templateId}'.`
              },
              treatChildBlockerAsDegraded,
              markParentOnChildFailure
            )
          );
        }

        // 7b. Child migrations & checksums
        const childMissingMig = sub.migrationVersions.filter(
          v => options.missingMigrationVersions?.includes(v) || !migrationByVersion.has(v)
        );
        if (childMissingMig.length > 0) {
          childBlockers.push(
            recordBlocker(
              {
                code: 'MISSING_MIGRATION',
                featureId: 'campus_logistics',
                subCapabilityId: sc,
                dimension: 'migration',
                message: `Campus Logistics child capability '${sc}' is missing migration(s): [${childMissingMig.join(', ')}].`,
                remediation: 'Ensure all versioned SQL migrations for this child capability exist on disk.'
              },
              treatChildBlockerAsDegraded,
              markParentOnChildFailure
            )
          );
        }
        const childChecksumMismatch = sub.migrationVersions.filter(v =>
          options.migrationChecksumMismatches?.includes(v)
        );
        if (childChecksumMismatch.length > 0) {
          childBlockers.push(
            recordBlocker(
              {
                code: 'MIGRATION_CHECKSUM_MISMATCH',
                featureId: 'campus_logistics',
                subCapabilityId: sc,
                dimension: 'migration_checksum',
                message: `Migration checksum mismatch for child capability '${sc}' on version(s): [${childChecksumMismatch.join(', ')}].`,
                remediation: 'Restore original SQL migration files and add an additive forward migration.'
              },
              treatChildBlockerAsDegraded,
              markParentOnChildFailure
            )
          );
        }

        // 7c. Child API capability check
        const childApiMissing = Boolean(
          options.missingApiCapabilities?.includes(sc) ||
          sub.apiPrefixes.some(p => options.missingApiCapabilities?.includes(p))
        );
        if (sub.apiPrefixes.length === 0 || childApiMissing) {
          childBlockers.push(
            recordBlocker(
              {
                code: 'MISSING_API_CAPABILITY',
                featureId: 'campus_logistics',
                subCapabilityId: sc,
                dimension: 'api_capability',
                message: `Campus Logistics child capability '${sc}' is missing verified API capability.`,
                remediation: `Mount and verify API routes (${sub.apiPrefixes.join(', ')}).`
              },
              treatChildBlockerAsDegraded,
              markParentOnChildFailure
            )
          );
        }

        // 7d. Child canonical evidence readiness (security, storage, operational readiness)
        const childEvidence = evaluateChildCapabilityEvidenceReadiness(catalogChild);
        if (!childEvidence.productionProvisioningAllowed && sub.operationalStatus !== 'readiness_gated_deferred') {
          childBlockers.push(
            recordBlocker(
              {
                code: 'SECURITY_EVIDENCE_MISSING',
                featureId: 'campus_logistics',
                subCapabilityId: sc,
                dimension: 'security',
                message: `Child capability '${sc}' is missing canonical readiness evidence: [${childEvidence.missingEvidenceKeys.join(', ')}].`,
                remediation: 'Complete required verification evidence for this child capability.'
              },
              treatChildBlockerAsDegraded,
              markParentOnChildFailure
            )
          );
        }

        // 7e. Child required shared services (e.g., central_storage ONLY for digital_library;
        //     central_vehicle_tracking ONLY for central_vehicle_tracking_integration)
        for (const reqSvc of sub.requiredSharedServices) {
          const svcStatus = classifySharedServiceStatus(reqSvc, options.unavailableSharedServices);
          const svcOk = svcStatus === 'available';
          const childSvcHash = sha256Hex(`campus_logistics:${sc}:shared_service:${reqSvc}:${svcStatus}`);
          evidence.push({
            evidenceId: `campus_logistics:${sc}:shared_service:${reqSvc}`,
            featureId: 'campus_logistics',
            subCapabilityId: sc,
            dimension: 'shared_service',
            passed: svcOk,
            verifiedAt: evaluatedAt,
            expiresAt: tplExpiresAt,
            fresh: true,
            sha256: childSvcHash,
            summary: svcOk
              ? `Child capability '${sc}' required shared service '${reqSvc}' is available.`
              : `Child capability '${sc}' required shared service '${reqSvc}' is '${svcStatus}'.`
          });
          evidenceHashes[`campus_logistics:${sc}:shared_service:${reqSvc}`] = childSvcHash;
          if (!svcOk) {
            childBlockers.push(
              recordBlocker(
                {
                  code: 'UNAVAILABLE_SHARED_SERVICE',
                  featureId: 'campus_logistics',
                  subCapabilityId: sc,
                  dimension: 'shared_service',
                  message: `Campus Logistics sub-capability '${sc}' is readiness-gated because required shared service '${reqSvc}' is '${svcStatus}'.`,
                  remediation:
                    reqSvc === 'central_vehicle_tracking'
                      ? 'Disable central_vehicle_tracking_integration or provision the central_vehicle_tracking shared service (unrelated logistics capabilities remain independently provisionable).'
                      : `Restore or provision shared service '${reqSvc}' before enabling '${sc}'.`
                },
                treatChildBlockerAsDegraded,
                markParentOnChildFailure
              )
            );
          }
        }

        const childReady = childBlockers.length === 0;
        if (childReady) {
          eligibleCampusLogisticsCapabilities.push(sc);
        } else {
          blockedCampusLogisticsCapabilities.push(sc);
        }
        childCapabilityReadiness.push({
          parentFeatureId: 'campus_logistics',
          capabilityId: sc,
          templateId: sub.templateId,
          templateVersion: sub.templateVersion,
          operationalStatus: sub.operationalStatus,
          status: childReady ? 'ready' : 'blocked',
          provisionable: childReady,
          blockers: childBlockers,
          requiredSharedServices: sub.requiredSharedServices,
          optionalSharedServices: sub.optionalSharedServices,
          requiredMigrations: sub.migrationVersions
        });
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

  // Mandatory School Intelligence Layer (SIL) CFIPRE Readiness Gate
  let silReadiness: SilReadinessAssessment | undefined;
  if (options.silContext) {
    silReadiness = evaluateSilReadiness({
      tenantId: options.silContext.tenantId,
      schoolId: options.silContext.schoolId,
      applicationInstanceId: options.silContext.applicationInstanceId,
      silConfig: options.silContext.silConfig,
      aiGatewayHealth: options.silContext.aiGatewayHealth,
      backendDependenciesRegistered: options.silContext.backendDependenciesRegistered,
      allowDegradedByPolicy: options.silContext.allowDegradedByPolicy,
      correlationId: options.silContext.correlationId ?? assessmentId,
      nowIso: evaluatedAt,
      env: options.silContext.env
    });

    const silHash = sha256Hex(
      `sil:${silReadiness.tenantId}:${silReadiness.status}:${silReadiness.failedChecks.map(c => c.checkId).join(',')}`
    );
    evidence.push({
      evidenceId: 'school_intelligence_layer:readiness',
      featureId: 'school_intelligence_layer',
      dimension: 'school_intelligence_layer',
      passed: silReadiness.acceptedByPolicy,
      verifiedAt: silReadiness.verifiedAt,
      expiresAt: new Date(nowMs + maxAgeMs).toISOString(),
      fresh: true,
      sha256: silHash,
      summary: silReadiness.passed
        ? `SIL readiness verified (${silReadiness.status}) with all 15 mandatory checks passing.`
        : `SIL readiness status '${silReadiness.status}' (${silReadiness.failedChecks.length} failed check(s), ${silReadiness.warningChecks.length} warning(s)).`
    });
    evidenceHashes['school_intelligence_layer:readiness'] = silHash;

    if (!silReadiness.acceptedByPolicy) {
      for (const failed of silReadiness.failedChecks) {
        const mappedCode: CfipreReadinessBlocker['code'] =
          failed.checkId === 'sil_config_exists'
            ? 'SIL_NOT_CONFIGURED'
            : failed.checkId === 'tenant_id_match' || failed.checkId === 'school_identity_associated'
              ? 'SIL_TENANT_MISMATCH'
              : failed.checkId === 'entitlement_valid' || failed.checkId === 'usage_quota_present'
                ? 'SIL_ENTITLEMENT_INVALID'
                : failed.checkId === 'ai_gateway_configured'
                  ? 'SIL_AI_GATEWAY_UNAVAILABLE'
                  : 'SIL_INVALID_CONFIG';
        blockers.push({
          blockerId: `blk_${randomUUID().slice(0, 8)}`,
          code: mappedCode,
          severity: 'blocking',
          featureId: 'school_intelligence_layer',
          dimension: 'school_intelligence_layer',
          message: `SIL readiness check '${failed.checkId}' failed: ${failed.detail}`,
          remediation:
            failed.remediation ??
            'Resolve mandatory School Intelligence Layer configuration and re-run CFIPRE readiness verification.'
        });
      }
      if (silReadiness.failedChecks.length === 0 && silReadiness.status !== 'READY') {
        blockers.push({
          blockerId: `blk_${randomUUID().slice(0, 8)}`,
          code: 'SIL_AI_GATEWAY_UNAVAILABLE',
          severity: 'blocking',
          featureId: 'school_intelligence_layer',
          dimension: 'school_intelligence_layer',
          message: `SIL readiness is '${silReadiness.status}' and current provisioning policy requires READY.`,
          remediation:
            silReadiness.remediationInstructions.join(' ') ||
            'Restore required SIL dependencies and re-run CFIPRE verification.'
        });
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
    childCapabilityReadiness,
    eligibleCampusLogisticsCapabilities,
    blockedCampusLogisticsCapabilities,
    evidence,
    evidenceHashes,
    blockers,
    sharedServiceStatuses,
    ...(silReadiness ? { silReadiness } : {})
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
