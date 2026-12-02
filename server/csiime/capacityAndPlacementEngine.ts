/**
 * CS-IIME Capacity Intelligence, School Workload Placement, Cloud Run Lifecycle,
 * Tenant-to-Workload Routing & Provider-Observed Cost Attribution Engine.
 *
 * Non-negotiable architectural invariants:
 *  1. Curriculum Flow absorbs all school-instance workload placement and scaling.
 *     Curriculum Server (`curriculum-server`) is an independently scaled central control
 *     plane and is strictly isolated from school workload assignments and Cloud Run updates.
 *  2. Shared Curriculum Flow school onboarding stays on Path A (`DIRECT_SHARED_EXECUTION`)
 *     without GitHub Actions or new GCP projects. Dedicated Cloud Run, dedicated Cloud SQL,
 *     dedicated GCP projects, and material shared capacity expansions route to Path B
 *     (`GITHUB_GOVERNED_EXECUTION`).
 *  3. Immutable `@sha256:<64-hex>` container image digests are mandatory; `:latest` and
 *     mutable tags are rejected fail-closed.
 *  4. Tenant-to-workload routes cannot be activated unless BOTH DNS verification and TLS
 *     verification have independently succeeded.
 *  5. Billing & cost attribution NEVER fabricates provider billing data; when no billing
 *     export records exist, it honestly reports `evidenceSource: 'unconfigured'`.
 */

import { randomUUID } from 'node:crypto';
import type {
  CsIimeCapacitySnapshot,
  CsIimeCostAttributionRecord,
  CsIimeCostSummary,
  CsIimeInfrastructureArchitecture,
  CsIimeTargetApplication,
  CsIimeTenantWorkloadRoute,
  CsIimeWorkloadPlacementRecord
} from '../../packages/shared-types/src/csiime';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { assertValidImmutableImageDigest } from './executionPolicyEngine';
import type { CsIimeLedgerStore } from './ledgerRepository';

export class CsIimeCapacityError extends Error {
  constructor(
    public readonly code:
      | 'INVALID_CAPACITY_INPUT'
      | 'CURRICULUM_SERVER_ISOLATION_VIOLATION'
      | 'PLACEMENT_NOT_FOUND'
      | 'NO_PREVIOUS_STABLE_REVISION'
      | 'ROUTE_NOT_FOUND'
      | 'ROUTE_VERIFICATION_REQUIRED'
      | 'INVALID_HOSTNAME'
      | 'INVALID_BILLING_PERIOD',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'CsIimeCapacityError';
  }
}

const DEFAULT_PROJECT_ID = process.env.GCP_PROJECT_ID || 'curious-subject-477114-e4';
const DEFAULT_REGION = process.env.GCP_REGION || 'europe-west1';
const SAFE_HOSTNAME_PATTERN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const BILLING_PERIOD_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

function computeSaturationRisk(utilizationPercent: number): CsIimeCapacitySnapshot['saturationRisk'] {
  if (utilizationPercent >= 95) return 'critical';
  if (utilizationPercent >= 80) return 'expansion_recommended';
  if (utilizationPercent >= 65) return 'elevated';
  return 'healthy';
}

function assertNotCurriculumServerService(serviceName: string): void {
  const normalized = serviceName.trim().toLowerCase();
  if (
    normalized === 'curriculum-server' ||
    normalized.startsWith('curriculum-server-') ||
    normalized.includes('curriculum_server')
  ) {
    throw new CsIimeCapacityError(
      'CURRICULUM_SERVER_ISOLATION_VIOLATION',
      `School workload placement or Cloud Run deployment cannot target '${serviceName}'. Curriculum Server is an independently scaled central control plane; school workloads must target Curriculum Flow.`,
      403
    );
  }
}

export interface EvaluateSchoolPlacementInput {
  readonly tenantId: string;
  readonly schoolId?: string | null;
  readonly projectId?: string;
  readonly region?: string;
  readonly expectedStudents: number;
  readonly expectedConcurrentUsers: number;
  readonly isolationRequirement?: 'standard' | 'dedicated_compute' | 'hybrid' | 'dedicated_gcp_project';
  readonly customDomainRequested?: boolean;
}

export interface SchoolPlacementRecommendation {
  readonly tenantId: string;
  readonly targetApplication: 'curriculum_flow';
  readonly curriculumServerIsolated: true;
  readonly recommendedPlacementMode: CsIimeWorkloadPlacementRecord['placementMode'];
  readonly infrastructureArchitecture: CsIimeInfrastructureArchitecture;
  readonly executionClassification: 'DIRECT_SHARED_EXECUTION' | 'GITHUB_GOVERNED_EXECUTION';
  readonly recommendedCloudRunService: string;
  readonly databaseStrategy: CsIimeWorkloadPlacementRecord['databaseStrategy'];
  readonly storageStrategy: CsIimeWorkloadPlacementRecord['storageStrategy'];
  readonly estimatedMonthlyCostNgn: number;
  readonly sharedFlowSaturationRisk: CsIimeCapacitySnapshot['saturationRisk'] | 'unobserved';
  readonly rationale: string;
}

export interface AssignSchoolPlacementInput {
  readonly tenantId: string;
  readonly schoolId?: string | null;
  readonly applicationInstanceId: string;
  readonly placementMode: CsIimeWorkloadPlacementRecord['placementMode'];
  readonly projectId?: string;
  readonly region?: string;
  readonly cloudRunServiceName: string;
  readonly cloudRunServiceUrl?: string | null;
  readonly pinnedImageDigest: string;
  readonly activeRevision?: string | null;
  readonly databaseStrategy: CsIimeWorkloadPlacementRecord['databaseStrategy'];
  readonly storageStrategy: CsIimeWorkloadPlacementRecord['storageStrategy'];
  readonly expectedStudents: number;
  readonly expectedConcurrentUsers: number;
  readonly rationale: string;
  readonly requestedBy: string;
}

export interface CapacitySummaryReport {
  readonly projectId: string;
  readonly curriculumFlowWorkload: {
    readonly latest: CsIimeCapacitySnapshot | null;
    readonly saturationRisk: CsIimeCapacitySnapshot['saturationRisk'] | 'unobserved';
    readonly recommendedAction: string;
  };
  readonly curriculumServerControlPlane: {
    readonly latest: CsIimeCapacitySnapshot | null;
    readonly saturationRisk: CsIimeCapacitySnapshot['saturationRisk'] | 'unobserved';
    readonly isolatedFromSchoolOnboarding: true;
    readonly recommendedAction: string;
  };
  readonly sharedInfrastructure: {
    readonly cloudSqlShared: CsIimeCapacitySnapshot | null;
    readonly gcsShared: CsIimeCapacitySnapshot | null;
    readonly customDomains: CsIimeCapacitySnapshot | null;
  };
  readonly snapshots: readonly CsIimeCapacitySnapshot[];
}

export class CsIimeCapacityAndPlacementEngine {
  constructor(private readonly ledger: CsIimeLedgerStore) {}

  // ---------------------------------------------------------------------------
  // 1. Capacity Intelligence (Flow vs. Curriculum Server strictly separated)
  // ---------------------------------------------------------------------------

  async recordCapacitySnapshot(
    input: {
      projectId?: string;
      region?: string;
      serviceTarget: CsIimeCapacitySnapshot['serviceTarget'];
      source: CsIimeCapacitySnapshot['source'];
      configuredCapacity: number;
      consumedCapacity: number;
      reservedCapacity?: number;
      predictedPeakCapacity?: number;
      unit: CsIimeCapacitySnapshot['unit'];
      activeTenantCount?: number;
      metadata?: Record<string, unknown>;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeCapacitySnapshot> {
    const configured = Number(input.configuredCapacity);
    const consumed = Number(input.consumedCapacity);
    const reserved = Math.max(0, Number(input.reservedCapacity ?? 0));
    if (!Number.isFinite(configured) || configured <= 0 || !Number.isFinite(consumed) || consumed < 0) {
      throw new CsIimeCapacityError(
        'INVALID_CAPACITY_INPUT',
        'configuredCapacity must be > 0 and consumedCapacity must be >= 0.',
        400
      );
    }

    const effectiveConsumed = consumed + reserved;
    const availableCapacity = Math.max(0, configured - effectiveConsumed);
    const utilizationPercent = Number(Math.min(100, (effectiveConsumed / configured) * 100).toFixed(2));
    const predictedPeakCapacity = Math.max(
      effectiveConsumed,
      Number(input.predictedPeakCapacity ?? Math.round(effectiveConsumed * 1.15))
    );

    const applicationFamily: CsIimeTargetApplication =
      input.serviceTarget === 'curriculum-flow'
        ? 'curriculum_flow'
        : input.serviceTarget === 'curriculum-server'
          ? 'curriculum_server'
          : 'shared_platform';

    const snapshot: CsIimeCapacitySnapshot = {
      snapshotId: randomUUID(),
      projectId: (input.projectId || DEFAULT_PROJECT_ID).trim(),
      region: (input.region || DEFAULT_REGION).trim(),
      serviceTarget: input.serviceTarget,
      applicationFamily,
      source: input.source,
      configuredCapacity: configured,
      consumedCapacity: consumed,
      reservedCapacity: reserved,
      availableCapacity,
      predictedPeakCapacity,
      unit: input.unit,
      utilizationPercent,
      saturationRisk: computeSaturationRisk(utilizationPercent),
      activeTenantCount: Math.max(0, Math.floor(Number(input.activeTenantCount ?? 0))),
      metadata: input.metadata ?? {},
      observedAt: new Date().toISOString()
    };

    return this.ledger.saveCapacitySnapshot(snapshot, principal);
  }

  async getCapacitySummary(
    projectId: string = DEFAULT_PROJECT_ID,
    principal?: VerifiedTenantPrincipal
  ): Promise<CapacitySummaryReport> {
    const snapshots = await this.ledger.listCapacitySnapshots({ projectId }, principal);
    const latestFor = (target: CsIimeCapacitySnapshot['serviceTarget']): CsIimeCapacitySnapshot | null =>
      snapshots.find(s => s.serviceTarget === target) ?? null;

    const flowLatest = latestFor('curriculum-flow');
    const serverLatest = latestFor('curriculum-server');
    const sqlLatest = latestFor('cloud-sql-shared');
    const gcsLatest = latestFor('gcs-shared');
    const domainsLatest = latestFor('custom-domains');

    const flowRisk = flowLatest?.saturationRisk ?? 'unobserved';
    const serverRisk = serverLatest?.saturationRisk ?? 'unobserved';

    const flowAction =
      flowRisk === 'critical' || flowRisk === 'expansion_recommended'
        ? 'Initiate Path B (GITHUB_GOVERNED_EXECUTION) shared_flow_material_capacity_expansion for Curriculum Flow.'
        : flowRisk === 'elevated'
          ? 'Monitor Curriculum Flow headroom; shared Path A onboarding remains healthy.'
          : flowRisk === 'healthy'
            ? 'Shared Curriculum Flow capacity is healthy for Path A direct school onboarding.'
            : 'No provider-observed Curriculum Flow capacity snapshot recorded yet.';

    const serverAction =
      serverRisk === 'critical' || serverRisk === 'expansion_recommended'
        ? 'Central control-plane load threshold reached; schedule independent Path B central_curriculum_server_expansion (never coupled to school onboarding).'
        : serverRisk === 'healthy' || serverRisk === 'elevated'
          ? 'Curriculum Server control plane is healthy and isolated from school workload growth.'
          : 'No provider-observed Curriculum Server control-plane snapshot recorded yet.';

    return {
      projectId,
      curriculumFlowWorkload: {
        latest: flowLatest,
        saturationRisk: flowRisk,
        recommendedAction: flowAction
      },
      curriculumServerControlPlane: {
        latest: serverLatest,
        saturationRisk: serverRisk,
        isolatedFromSchoolOnboarding: true,
        recommendedAction: serverAction
      },
      sharedInfrastructure: {
        cloudSqlShared: sqlLatest,
        gcsShared: gcsLatest,
        customDomains: domainsLatest
      },
      snapshots
    };
  }

  // ---------------------------------------------------------------------------
  // 2. School Workload Placement Engine (Curriculum Flow ONLY)
  // ---------------------------------------------------------------------------

  async evaluateSchoolPlacement(
    input: EvaluateSchoolPlacementInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<SchoolPlacementRecommendation> {
    if (!input.tenantId?.trim()) {
      throw new CsIimeCapacityError('INVALID_CAPACITY_INPUT', 'tenantId is required for placement evaluation.', 400);
    }

    const projectId = (input.projectId || DEFAULT_PROJECT_ID).trim();
    const students = Math.max(0, Math.floor(Number(input.expectedStudents || 0)));
    const concurrent = Math.max(0, Math.floor(Number(input.expectedConcurrentUsers || 0)));
    const isolation = input.isolationRequirement ?? 'standard';

    const flowSnapshots = await this.ledger.listCapacitySnapshots(
      { projectId, serviceTarget: 'curriculum-flow' },
      principal
    );
    const sharedFlowRisk = flowSnapshots[0]?.saturationRisk ?? 'unobserved';

    if (isolation === 'dedicated_gcp_project') {
      return {
        tenantId: input.tenantId.trim(),
        targetApplication: 'curriculum_flow',
        curriculumServerIsolated: true,
        recommendedPlacementMode: 'dedicated_gcp_project',
        infrastructureArchitecture: 'dedicated_gcp_project',
        executionClassification: 'GITHUB_GOVERNED_EXECUTION',
        recommendedCloudRunService: `curriculum-flow-${input.tenantId.trim().slice(0, 16).toLowerCase().replace(/[^a-z0-9-]/g, '-')}`,
        databaseStrategy: 'dedicated_gcp_project',
        storageStrategy: 'dedicated_regional_bucket',
        estimatedMonthlyCostNgn: 485_000,
        sharedFlowSaturationRisk: sharedFlowRisk,
        rationale:
          'Dedicated sovereign GCP project requested; requires Path B (GITHUB_GOVERNED_EXECUTION) with independent PIAM + protected GitHub Environment approval. Curriculum Server remains isolated.'
      };
    }

    if (isolation === 'dedicated_compute' || students >= 15_000 || concurrent >= 2_500) {
      return {
        tenantId: input.tenantId.trim(),
        targetApplication: 'curriculum_flow',
        curriculumServerIsolated: true,
        recommendedPlacementMode: 'dedicated_flow_cloud_run',
        infrastructureArchitecture: 'dedicated_cloud_run_shared_project',
        executionClassification: 'GITHUB_GOVERNED_EXECUTION',
        recommendedCloudRunService: `curriculum-flow-${input.tenantId.trim().slice(0, 16).toLowerCase().replace(/[^a-z0-9-]/g, '-')}`,
        databaseStrategy: 'dedicated_database',
        storageStrategy: 'dedicated_regional_bucket',
        estimatedMonthlyCostNgn: 195_000,
        sharedFlowSaturationRisk: sharedFlowRisk,
        rationale:
          'High-volume or dedicated-compute school workload placed on a dedicated Curriculum Flow Cloud Run service inside the shared GCP project via Path B (GITHUB_GOVERNED_EXECUTION). Curriculum Server remains untouched.'
      };
    }

    if (isolation === 'hybrid') {
      return {
        tenantId: input.tenantId.trim(),
        targetApplication: 'curriculum_flow',
        curriculumServerIsolated: true,
        recommendedPlacementMode: 'hybrid_workload',
        infrastructureArchitecture: 'hybrid',
        executionClassification: 'GITHUB_GOVERNED_EXECUTION',
        recommendedCloudRunService: 'curriculum-flow',
        databaseStrategy: 'dedicated_postgres_schema',
        storageStrategy: 'hybrid',
        estimatedMonthlyCostNgn: 92_000,
        sharedFlowSaturationRisk: sharedFlowRisk,
        rationale:
          'Hybrid workload pairs shared Curriculum Flow compute with dedicated tenant storage/database isolation via Path B governed infrastructure approval.'
      };
    }

    // Standard school placement — Path A DIRECT_SHARED_EXECUTION
    const useScaledPool =
      sharedFlowRisk === 'elevated' || sharedFlowRisk === 'expansion_recommended' || students >= 5_000;

    return {
      tenantId: input.tenantId.trim(),
      targetApplication: 'curriculum_flow',
      curriculumServerIsolated: true,
      recommendedPlacementMode: useScaledPool ? 'shared_flow_scaled_pool' : 'shared_curriculum_flow',
      infrastructureArchitecture: 'shared_multitenant',
      executionClassification: 'DIRECT_SHARED_EXECUTION',
      recommendedCloudRunService: 'curriculum-flow',
      databaseStrategy: students >= 3_000 ? 'dedicated_postgres_schema' : 'shared_schema_multitenant',
      storageStrategy: 'shared_bucket_partition',
      estimatedMonthlyCostNgn: students >= 3_000 ? 28_500 : 12_500,
      sharedFlowSaturationRisk: sharedFlowRisk,
      rationale: useScaledPool
        ? 'Placed on shared Curriculum Flow scaled pool via Path A (DIRECT_SHARED_EXECUTION); no GitHub Actions dispatch, no new GCP project, and Curriculum Server remains completely isolated.'
        : 'Placed on shared multi-tenant Curriculum Flow via Path A (DIRECT_SHARED_EXECUTION); fast zero-redeploy onboarding with Curriculum Server completely isolated.'
    };
  }

  async assignSchoolPlacement(
    input: AssignSchoolPlacementInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeWorkloadPlacementRecord> {
    if (!input.tenantId?.trim() || !input.applicationInstanceId?.trim() || !input.cloudRunServiceName?.trim()) {
      throw new CsIimeCapacityError(
        'INVALID_CAPACITY_INPUT',
        'tenantId, applicationInstanceId, and cloudRunServiceName are required.',
        400
      );
    }

    // Enforce Curriculum Server isolation and immutable container digest
    assertNotCurriculumServerService(input.cloudRunServiceName);
    assertValidImmutableImageDigest(input.pinnedImageDigest);

    const executionClassification: 'DIRECT_SHARED_EXECUTION' | 'GITHUB_GOVERNED_EXECUTION' =
      input.placementMode === 'shared_curriculum_flow' || input.placementMode === 'shared_flow_scaled_pool'
        ? 'DIRECT_SHARED_EXECUTION'
        : 'GITHUB_GOVERNED_EXECUTION';

    const now = new Date().toISOString();
    const activeRev = input.activeRevision?.trim() || `${input.cloudRunServiceName.trim()}-rev-0001`;
    const record: CsIimeWorkloadPlacementRecord = {
      placementId: randomUUID(),
      tenantId: input.tenantId.trim(),
      schoolId: input.schoolId?.trim() || null,
      applicationInstanceId: input.applicationInstanceId.trim(),
      targetApplication: 'curriculum_flow',
      curriculumServerIsolated: true,
      placementMode: input.placementMode,
      projectId: (input.projectId || DEFAULT_PROJECT_ID).trim(),
      region: (input.region || DEFAULT_REGION).trim(),
      cloudRunServiceName: input.cloudRunServiceName.trim(),
      cloudRunServiceUrl: input.cloudRunServiceUrl?.trim() || null,
      pinnedImageDigest: input.pinnedImageDigest.trim(),
      activeRevision: activeRev,
      previousStableRevision: null,
      trafficAllocation: { [activeRev]: 100 },
      databaseStrategy: input.databaseStrategy,
      storageStrategy: input.storageStrategy,
      expectedStudents: Math.max(0, Math.floor(input.expectedStudents)),
      expectedConcurrentUsers: Math.max(0, Math.floor(input.expectedConcurrentUsers)),
      executionClassification,
      status: 'active',
      rationale: input.rationale.trim() || 'Assigned via CS-IIME workload placement engine.',
      createdAt: now,
      updatedAt: now
    };

    const saved = await this.ledger.upsertWorkloadPlacement(record, principal);
    await this.ledger.appendAuditEvent({
      tenantId: saved.tenantId,
      targetProjectId: saved.projectId,
      requestedBy: input.requestedBy,
      authorizedBy: input.requestedBy,
      executionIdentity: 'curriculum-infra-provisioner',
      action: 'workload_placement.assigned',
      resourceIdentifier: saved.placementId,
      verificationOutcome: 'passed',
      outcome: 'succeeded',
      details: {
        placementId: saved.placementId,
        placementMode: saved.placementMode,
        cloudRunServiceName: saved.cloudRunServiceName,
        pinnedImageDigest: saved.pinnedImageDigest,
        executionClassification: saved.executionClassification,
        curriculumServerIsolated: true
      }
    }, principal);

    return saved;
  }

  // ---------------------------------------------------------------------------
  // 3. Cloud Run Revision Lifecycle & Deterministic Traffic Rollback
  // ---------------------------------------------------------------------------

  async planCloudRunRevisionUpdate(
    input: {
      placementId: string;
      newImageDigest: string;
      newRevisionName: string;
      canaryPercent?: number;
      requestedBy: string;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<{
    placement: CsIimeWorkloadPlacementRecord;
    executionClassification: 'DIRECT_SHARED_EXECUTION' | 'GITHUB_GOVERNED_EXECUTION';
    previousStableRevision: string | null;
    trafficAllocation: Readonly<Record<string, number>>;
  }> {
    const existing = await this.ledger.getWorkloadPlacement(input.placementId, principal);
    if (!existing) {
      throw new CsIimeCapacityError('PLACEMENT_NOT_FOUND', `Workload placement '${input.placementId}' not found.`, 404);
    }

    assertNotCurriculumServerService(existing.cloudRunServiceName);
    assertValidImmutableImageDigest(input.newImageDigest);

    const newRev = input.newRevisionName.trim();
    if (!newRev) {
      throw new CsIimeCapacityError('INVALID_CAPACITY_INPUT', 'newRevisionName is required.', 400);
    }

    const canaryPercent =
      input.canaryPercent !== undefined
        ? Math.max(1, Math.min(100, Math.floor(input.canaryPercent)))
        : 100;

    const previousStable = existing.activeRevision;
    const trafficAllocation: Record<string, number> =
      canaryPercent < 100 && previousStable
        ? { [previousStable]: 100 - canaryPercent, [newRev]: canaryPercent }
        : { [newRev]: 100 };

    const updated: CsIimeWorkloadPlacementRecord = {
      ...existing,
      pinnedImageDigest: input.newImageDigest.trim(),
      previousStableRevision: previousStable,
      activeRevision: newRev,
      trafficAllocation,
      updatedAt: new Date().toISOString()
    };

    const saved = await this.ledger.upsertWorkloadPlacement(updated, principal);
    await this.ledger.appendAuditEvent({
      tenantId: saved.tenantId,
      targetProjectId: saved.projectId,
      requestedBy: input.requestedBy,
      authorizedBy: input.requestedBy,
      executionIdentity: 'curriculum-ci-deployer',
      action: 'cloud_run.revision_planned',
      resourceIdentifier: saved.cloudRunServiceName,
      verificationOutcome: 'passed',
      outcome: 'succeeded',
      details: {
        placementId: saved.placementId,
        previousStableRevision: previousStable,
        activeRevision: newRev,
        pinnedImageDigest: saved.pinnedImageDigest,
        trafficAllocation
      }
    }, principal);

    return {
      placement: saved,
      executionClassification: saved.executionClassification,
      previousStableRevision: previousStable,
      trafficAllocation
    };
  }

  async planCloudRunTrafficRollback(
    placementId: string,
    requestedBy: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<{
    placement: CsIimeWorkloadPlacementRecord;
    rolledBackFromRevision: string | null;
    restoredRevision: string;
  }> {
    const existing = await this.ledger.getWorkloadPlacement(placementId, principal);
    if (!existing) {
      throw new CsIimeCapacityError('PLACEMENT_NOT_FOUND', `Workload placement '${placementId}' not found.`, 404);
    }
    if (!existing.previousStableRevision) {
      throw new CsIimeCapacityError(
        'NO_PREVIOUS_STABLE_REVISION',
        `Workload placement '${placementId}' has no recorded previousStableRevision for automated Cloud Run traffic rollback.`,
        409
      );
    }

    const rolledBackFrom = existing.activeRevision;
    const restored = existing.previousStableRevision;
    const updated: CsIimeWorkloadPlacementRecord = {
      ...existing,
      activeRevision: restored,
      previousStableRevision: rolledBackFrom,
      trafficAllocation: { [restored]: 100 },
      updatedAt: new Date().toISOString()
    };

    const saved = await this.ledger.upsertWorkloadPlacement(updated, principal);
    await this.ledger.appendAuditEvent({
      tenantId: saved.tenantId,
      targetProjectId: saved.projectId,
      requestedBy,
      authorizedBy: requestedBy,
      executionIdentity: 'curriculum-ci-deployer',
      action: 'cloud_run.traffic_rolled_back',
      resourceIdentifier: saved.cloudRunServiceName,
      verificationOutcome: 'passed',
      outcome: 'succeeded',
      details: {
        placementId: saved.placementId,
        rolledBackFromRevision: rolledBackFrom,
        restoredRevision: restored
      }
    }, principal);

    return {
      placement: saved,
      rolledBackFromRevision: rolledBackFrom,
      restoredRevision: restored
    };
  }

  // ---------------------------------------------------------------------------
  // 4. Tenant-to-Workload Routing (Strict DNS + TLS Verification Gate)
  // ---------------------------------------------------------------------------

  async registerTenantWorkloadRoute(
    input: {
      tenantId: string;
      schoolId?: string | null;
      applicationInstanceId: string;
      hostname: string;
      routeType: CsIimeTenantWorkloadRoute['routeType'];
      placementId: string;
      targetServiceUrl: string;
      requestedBy: string;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeTenantWorkloadRoute> {
    const hostname = (input.hostname || '').trim().toLowerCase();
    if (!SAFE_HOSTNAME_PATTERN.test(hostname)) {
      throw new CsIimeCapacityError('INVALID_HOSTNAME', `Hostname '${input.hostname}' is invalid.`, 400);
    }

    const placement = await this.ledger.getWorkloadPlacement(input.placementId, principal);
    if (!placement) {
      throw new CsIimeCapacityError('PLACEMENT_NOT_FOUND', `Workload placement '${input.placementId}' not found.`, 404);
    }

    assertNotCurriculumServerService(placement.cloudRunServiceName);

    const now = new Date().toISOString();
    const route: CsIimeTenantWorkloadRoute = {
      routeId: randomUUID(),
      tenantId: input.tenantId.trim(),
      schoolId: input.schoolId?.trim() || null,
      applicationInstanceId: input.applicationInstanceId.trim(),
      hostname,
      routeType: input.routeType,
      placementId: placement.placementId,
      targetServiceName: placement.cloudRunServiceName,
      targetServiceUrl: input.targetServiceUrl.trim(),
      targetProjectId: placement.projectId,
      tlsStatus: 'pending',
      verificationStatus: 'unverified',
      active: false, // NEVER active until DNS + TLS verification pass
      verifiedAt: null,
      createdAt: now,
      updatedAt: now
    };

    const saved = await this.ledger.upsertTenantWorkloadRoute(route, principal);
    await this.ledger.appendAuditEvent({
      tenantId: saved.tenantId,
      targetProjectId: saved.targetProjectId,
      requestedBy: input.requestedBy,
      authorizedBy: input.requestedBy,
      executionIdentity: 'curriculum-infra-provisioner',
      action: 'tenant_route.registered_unverified',
      resourceIdentifier: saved.hostname,
      verificationOutcome: 'not_applicable',
      outcome: 'succeeded',
      details: { routeId: saved.routeId, placementId: saved.placementId, active: false }
    }, principal);

    return saved;
  }

  async verifyAndActivateTenantRoute(
    hostname: string,
    verification: {
      dnsVerified: boolean;
      tlsVerified: boolean;
      requestedBy: string;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeTenantWorkloadRoute> {
    const normalized = (hostname || '').trim().toLowerCase();
    const existing = await this.ledger.resolveTenantWorkloadRoute(normalized, principal);
    if (!existing) {
      throw new CsIimeCapacityError('ROUTE_NOT_FOUND', `Tenant route '${normalized}' not found.`, 404);
    }

    const now = new Date().toISOString();
    if (!verification.dnsVerified || !verification.tlsVerified) {
      const unverified: CsIimeTenantWorkloadRoute = {
        ...existing,
        verificationStatus: verification.dnsVerified ? 'verified' : 'failed',
        tlsStatus: verification.tlsVerified ? 'verified' : 'failed',
        active: false,
        updatedAt: now
      };
      await this.ledger.upsertTenantWorkloadRoute(unverified, principal);
      throw new CsIimeCapacityError(
        'ROUTE_VERIFICATION_REQUIRED',
        `Cannot activate tenant route '${normalized}' unless BOTH DNS verification (${verification.dnsVerified}) and TLS verification (${verification.tlsVerified}) succeed.`,
        409
      );
    }

    const activated: CsIimeTenantWorkloadRoute = {
      ...existing,
      verificationStatus: 'verified',
      tlsStatus: 'verified',
      active: true,
      verifiedAt: now,
      updatedAt: now
    };

    const saved = await this.ledger.upsertTenantWorkloadRoute(activated, principal);
    await this.ledger.appendAuditEvent({
      tenantId: saved.tenantId,
      targetProjectId: saved.targetProjectId,
      requestedBy: verification.requestedBy,
      authorizedBy: verification.requestedBy,
      executionIdentity: 'curriculum-infra-provisioner',
      action: 'tenant_route.verified_and_activated',
      resourceIdentifier: saved.hostname,
      verificationOutcome: 'passed',
      outcome: 'succeeded',
      details: { routeId: saved.routeId, targetServiceName: saved.targetServiceName, active: true }
    }, principal);

    return saved;
  }

  async resolveTenantRoute(
    hostname: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<{
    resolved: boolean;
    route: CsIimeTenantWorkloadRoute | null;
    reason?: string;
  }> {
    const normalized = (hostname || '').trim().toLowerCase();
    const route = await this.ledger.resolveTenantWorkloadRoute(normalized, principal);
    if (!route) {
      return { resolved: false, route: null, reason: 'ROUTE_NOT_REGISTERED' };
    }
    if (!route.active || route.verificationStatus !== 'verified' || route.tlsStatus !== 'verified') {
      return { resolved: false, route, reason: 'ROUTE_NOT_VERIFIED_OR_INACTIVE' };
    }
    return { resolved: true, route };
  }

  // ---------------------------------------------------------------------------
  // 5. Provider-Observed Cost Intelligence (Zero Fabricated Billing Claims)
  // ---------------------------------------------------------------------------

  async recordCostAttribution(
    input: {
      billingPeriod: string;
      projectId?: string;
      tenantId?: string | null;
      schoolId?: string | null;
      applicationInstanceId?: string | null;
      architectureTier: CsIimeCostAttributionRecord['architectureTier'];
      evidenceSource: CsIimeCostAttributionRecord['evidenceSource'];
      computeCostNgn: number;
      databaseCostNgn: number;
      storageCostNgn: number;
      networkCostNgn: number;
      monthlyBudgetCapNgn?: number | null;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeCostAttributionRecord> {
    if (!BILLING_PERIOD_PATTERN.test(input.billingPeriod)) {
      throw new CsIimeCapacityError(
        'INVALID_BILLING_PERIOD',
        `billingPeriod '${input.billingPeriod}' must follow YYYY-MM format.`,
        400
      );
    }

    const compute = Math.max(0, Number(input.computeCostNgn || 0));
    const database = Math.max(0, Number(input.databaseCostNgn || 0));
    const storage = Math.max(0, Number(input.storageCostNgn || 0));
    const network = Math.max(0, Number(input.networkCostNgn || 0));
    const total = Number((compute + database + storage + network).toFixed(2));
    const cap =
      input.monthlyBudgetCapNgn !== undefined && input.monthlyBudgetCapNgn !== null && Number(input.monthlyBudgetCapNgn) > 0
        ? Number(input.monthlyBudgetCapNgn)
        : null;

    const utilization = cap !== null ? Number(((total / cap) * 100).toFixed(2)) : null;
    let alertLevel: CsIimeCostAttributionRecord['alertLevel'] = 'unconfigured';
    if (input.evidenceSource !== 'unconfigured') {
      if (utilization === null) {
        alertLevel = 'healthy';
      } else if (utilization >= 100) {
        alertLevel = 'exceeded_100';
      } else if (utilization >= 95) {
        alertLevel = 'critical_95';
      } else if (utilization >= 80) {
        alertLevel = 'warning_80';
      } else {
        alertLevel = 'healthy';
      }
    }

    // Anomaly detection against prior observed periods for same tenant/project
    const projectId = (input.projectId || DEFAULT_PROJECT_ID).trim();
    const prior = (await this.ledger.listCostAttributionRecords({ projectId, tenantId: input.tenantId ?? undefined }, principal))
      .filter(r => r.billingPeriod !== input.billingPeriod && r.evidenceSource !== 'unconfigured');

    let anomalyDetected = false;
    let anomalyReason: string | null = null;
    if (prior.length >= 2 && total > 0) {
      const avg = prior.reduce((sum, r) => sum + r.totalCostNgn, 0) / prior.length;
      if (avg > 0 && total >= avg * 1.5) {
        anomalyDetected = true;
        anomalyReason = `Observed spend (${total} NGN) is ${(total / avg).toFixed(2)}x the trailing baseline (${avg.toFixed(2)} NGN).`;
      }
    }

    const record: CsIimeCostAttributionRecord = {
      recordId: randomUUID(),
      billingPeriod: input.billingPeriod,
      projectId,
      tenantId: input.tenantId?.trim() || null,
      schoolId: input.schoolId?.trim() || null,
      applicationInstanceId: input.applicationInstanceId?.trim() || null,
      architectureTier: input.architectureTier,
      evidenceSource: input.evidenceSource,
      computeCostNgn: compute,
      databaseCostNgn: database,
      storageCostNgn: storage,
      networkCostNgn: network,
      totalCostNgn: total,
      monthlyBudgetCapNgn: cap,
      budgetUtilizationPercent: utilization,
      alertLevel,
      anomalyDetected,
      anomalyReason,
      recordedAt: new Date().toISOString()
    };

    return this.ledger.saveCostAttributionRecord(record, principal);
  }

  async getCostSummary(
    billingPeriod: string,
    projectId?: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeCostSummary> {
    if (!BILLING_PERIOD_PATTERN.test(billingPeriod)) {
      throw new CsIimeCapacityError(
        'INVALID_BILLING_PERIOD',
        `billingPeriod '${billingPeriod}' must follow YYYY-MM format.`,
        400
      );
    }

    const records = await this.ledger.listCostAttributionRecords({ billingPeriod, projectId }, principal);
    if (records.length === 0) {
      return {
        billingPeriod,
        evidenceSource: 'unconfigured',
        totalPlatformCostNgn: 0,
        sharedWorkloadCostNgn: 0,
        dedicatedWorkloadCostNgn: 0,
        centralControlPlaneCostNgn: 0,
        trackedTenants: 0,
        warningBudgetCount: 0,
        criticalBudgetCount: 0,
        anomaliesDetected: 0,
        records: []
      };
    }

    let sharedWorkloadCostNgn = 0;
    let dedicatedWorkloadCostNgn = 0;
    let centralControlPlaneCostNgn = 0;
    const tenants = new Set<string>();
    let warningBudgetCount = 0;
    let criticalBudgetCount = 0;
    let anomaliesDetected = 0;

    for (const r of records) {
      if (r.tenantId) tenants.add(r.tenantId);
      if (r.architectureTier === 'central_control_plane') {
        centralControlPlaneCostNgn += r.totalCostNgn;
      } else if (r.architectureTier === 'shared_multitenant') {
        sharedWorkloadCostNgn += r.totalCostNgn;
      } else {
        dedicatedWorkloadCostNgn += r.totalCostNgn;
      }
      if (r.alertLevel === 'warning_80') warningBudgetCount += 1;
      if (r.alertLevel === 'critical_95' || r.alertLevel === 'exceeded_100') criticalBudgetCount += 1;
      if (r.anomalyDetected) anomaliesDetected += 1;
    }

    const hasExport = records.some(r => r.evidenceSource === 'gcp_billing_export');
    const hasProjection = records.some(r => r.evidenceSource === 'resource_rate_projection');

    return {
      billingPeriod,
      evidenceSource: hasExport ? 'gcp_billing_export' : hasProjection ? 'resource_rate_projection' : 'unconfigured',
      totalPlatformCostNgn: Number((sharedWorkloadCostNgn + dedicatedWorkloadCostNgn + centralControlPlaneCostNgn).toFixed(2)),
      sharedWorkloadCostNgn: Number(sharedWorkloadCostNgn.toFixed(2)),
      dedicatedWorkloadCostNgn: Number(dedicatedWorkloadCostNgn.toFixed(2)),
      centralControlPlaneCostNgn: Number(centralControlPlaneCostNgn.toFixed(2)),
      trackedTenants: tenants.size,
      warningBudgetCount,
      criticalBudgetCount,
      anomaliesDetected,
      records
    };
  }

  evaluatePreExecutionCostImpact(input: {
    architectureTier: CsIimeCostAttributionRecord['architectureTier'];
    expectedStudents?: number;
    monthlyBudgetCapNgn?: number | null;
  }): {
    evidenceSource: 'resource_rate_projection';
    estimatedMonthlyCostNgn: number;
    exceedsBudgetCap: boolean;
    note: string;
  } {
    const students = Math.max(0, Number(input.expectedStudents ?? 0));
    let estimatedMonthlyCostNgn = 12_500;
    if (input.architectureTier === 'dedicated_gcp_project') {
      estimatedMonthlyCostNgn = 485_000 + Math.round(students * 45);
    } else if (input.architectureTier === 'dedicated_cloud_run_shared_project') {
      estimatedMonthlyCostNgn = 195_000 + Math.round(students * 20);
    } else if (input.architectureTier === 'hybrid') {
      estimatedMonthlyCostNgn = 92_000 + Math.round(students * 12);
    } else if (input.architectureTier === 'central_control_plane') {
      estimatedMonthlyCostNgn = 160_000;
    } else {
      estimatedMonthlyCostNgn = 12_500 + Math.round(students * 4);
    }

    const cap = input.monthlyBudgetCapNgn ?? null;
    const exceedsBudgetCap = cap !== null && cap > 0 && estimatedMonthlyCostNgn > cap;
    return {
      evidenceSource: 'resource_rate_projection',
      estimatedMonthlyCostNgn,
      exceedsBudgetCap,
      note: 'Deterministic pre-execution rate projection; reconciled monthly against provider-observed GCP billing exports.'
    };
  }
}
