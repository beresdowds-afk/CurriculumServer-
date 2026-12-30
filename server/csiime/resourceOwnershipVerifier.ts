/**
 * CS-IIME Authoritative Resource Ownership & Scope Verifier (Remediation C).
 *
 * Replaces reliance on caller-supplied scope hints (`ownershipScope`,
 * `cloudRunIsolation`, `databaseIsolation`) and naming regex heuristics
 * (`school-*`, `tenant-*`) with authoritative control-plane ledger and
 * verified GCP resource metadata checks.
 *
 * Core security invariants:
 *  1. Fail closed on unresolved, incomplete, inconsistent, or conflicting ownership.
 *  2. Verified authoritative ownership ALWAYS supersedes string/name heuristics:
 *     - A verified shared-platform resource is NEVER misclassified as standalone
 *       merely because its name contains "school" or "tenant".
 *     - A verified standalone school resource is NEVER treated as shared-platform
 *       merely because its name looks like a shared service (e.g. "curriculum-core-*").
 *  3. Caller claims of `shared_platform` against a verified standalone/tenant-dedicated
 *     resource are flagged as `SCOPE_SPOOF_DETECTED` and rejected fail-closed.
 *  4. Cross-boundary workload ownership violations (e.g. SCME or payment workloads
 *     targeted by shared infrastructure deployer) are rejected fail-closed.
 */

import type {
  CloudRunIsolation,
  CsIimeDiscoveredResource,
  CsIimeProjectAuthorizationRecord,
  CsIimeTenantWorkloadRoute,
  CsIimeWorkloadPlacementRecord,
  DatabaseIsolation,
  SchoolArchitectureClassification
} from '../../packages/shared-types/src/csiime';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { sha256Hex, type CsIimeLedgerStore } from './ledgerRepository';

export const AUTHORITATIVE_SHARED_PLATFORM_PROJECT_ID = 'curious-subject-477114-e4';
export const AUTHORITATIVE_SHARED_PLATFORM_PROJECT_NUMBER = '797788066041';

export type AuthoritativeOwnershipScope =
  | 'shared_platform'
  | 'standalone_school'
  | 'unspecified_fail_closed';

export type WorkloadOwnershipBoundary =
  | 'shared_platform'
  | 'standalone_school'
  | 'scme'
  | 'payment_billing'
  | 'payment_provisioner'
  | 'unknown';

export type DatabaseOwnershipBoundary =
  | 'central_supabase'
  | 'shared_cloudsql_school'
  | 'dedicated_cloudsql_school'
  | 'none';

export type OwnershipFailClosedCode =
  | 'NONE'
  | 'UNRESOLVED_OWNERSHIP'
  | 'PROJECT_IDENTITY_MISMATCH'
  | 'OWNERSHIP_CONFLICT'
  | 'SCOPE_SPOOF_DETECTED'
  | 'TENANT_ISOLATION_MISMATCH'
  | 'WORKLOAD_BOUNDARY_VIOLATION'
  | 'DECOMMISSIONED_OR_INACTIVE_RESOURCE';

/**
 * Verified GCP / control-plane resource metadata obtained from an authoritative
 * inspection source (Cloud Resource Manager, Cloud Run v2, Cloud SQL Admin,
 * IAM API, or durable control-plane provisioning ledger).
 */
export interface AuthoritativeResourceMetadata {
  readonly projectId: string;
  readonly projectNumber?: string | null;
  readonly resourceFullName: string;
  readonly resourceType: string;
  readonly resourceParent?: string | null;
  readonly labels?: Readonly<Record<string, string>>;
  readonly provisioningRecordId?: string | null;
  readonly tenantId?: string | null;
  readonly schoolId?: string | null;
  readonly ownershipScope?: 'shared_platform' | 'tenant_dedicated' | null;
  readonly isolationClassification?: SchoolArchitectureClassification | null;
  readonly cloudRunIsolation?: CloudRunIsolation | null;
  readonly databaseIsolation?: DatabaseIsolation | null;
  readonly databaseOwnership?: DatabaseOwnershipBoundary | null;
  readonly workloadOwnership?: WorkloadOwnershipBoundary | null;
  readonly lifecycleStatus?:
    | 'active'
    | 'provisioning'
    | 'migrating'
    | 'degraded'
    | 'suspended'
    | 'decommissioned'
    | 'released'
    | string;
  readonly verifiedBySource?: string;
}

export interface AuthoritativeOwnershipVerificationInput {
  readonly targetProjectId: string;
  readonly targetProjectNumber?: string | null;
  readonly targetResource: string;
  readonly resourceType?: string;
  readonly declaredOwnershipScope?: 'shared_platform' | 'tenant_dedicated' | null;
  readonly declaredCloudRunIsolation?: CloudRunIsolation | null;
  readonly declaredDatabaseIsolation?: DatabaseIsolation | null;
  readonly declaredArchitectureClassification?: SchoolArchitectureClassification | null;
  readonly declaredTenantId?: string | null;
  readonly declaredSchoolId?: string | null;
  readonly expectedWorkloadOwnership?: WorkloadOwnershipBoundary;
  readonly gcpMetadata?: AuthoritativeResourceMetadata | null;
  /**
   * When true (default), missing authoritative records in BOTH the control-plane
   * ledger and verified `gcpMetadata` fails closed as `UNRESOLVED_OWNERSHIP`.
   */
  readonly requireAuthoritativeEvidence?: boolean;
}

export interface AuthoritativeOwnershipVerificationResult {
  readonly verified: boolean;
  readonly authoritativeScope: AuthoritativeOwnershipScope;
  readonly scopeSpoofDetected: boolean;
  readonly ownershipConflict: boolean;
  readonly failClosedCode: OwnershipFailClosedCode;
  readonly evidenceSources: readonly string[];
  readonly resolvedProjectId: string;
  readonly resolvedProjectNumber: string | null;
  readonly resolvedTenantId: string | null;
  readonly resolvedSchoolId: string | null;
  readonly resolvedIsolationClassification: SchoolArchitectureClassification | null;
  readonly resolvedCloudRunIsolation: CloudRunIsolation | null;
  readonly resolvedDatabaseIsolation: DatabaseIsolation | null;
  readonly resolvedDatabaseOwnership: DatabaseOwnershipBoundary | null;
  readonly resolvedWorkloadOwnership: WorkloadOwnershipBoundary | null;
  readonly matchedAuthorizationId: string | null;
  readonly matchedPlacementId: string | null;
  readonly matchedDiscoveredResourceId: string | null;
  readonly reasons: readonly string[];
  readonly evidenceHash: string;
}

function normalizeId(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

function extractTargetLeaf(targetResource: string): string {
  const trimmed = (targetResource || '').trim();
  const segments = trimmed.split('/').filter(Boolean);
  return (segments[segments.length - 1] ?? trimmed).toLowerCase();
}

function extractProjectFromFullName(fullName: string): string | null {
  const match = /^projects\/([^/]+)\//i.exec((fullName || '').trim());
  if (!match) return null;
  const project = match[1].trim();
  if (!project || project === '_') return null;
  return project;
}

function scopeFromIsolation(
  isolation?: SchoolArchitectureClassification | null,
  cloudRun?: CloudRunIsolation | null,
  database?: DatabaseIsolation | null,
  dbOwnership?: DatabaseOwnershipBoundary | null
): 'shared_platform' | 'standalone_school' | null {
  if (
    isolation === 'standalone_level_1' ||
    isolation === 'standalone_level_2' ||
    cloudRun === 'dedicated' ||
    database === 'dedicated_cloudsql' ||
    database === 'shared_cloudsql' ||
    dbOwnership === 'dedicated_cloudsql_school' ||
    dbOwnership === 'shared_cloudsql_school'
  ) {
    return 'standalone_school';
  }
  if (
    isolation === 'shared_platform' ||
    (cloudRun === 'shared' && database === 'central_supabase') ||
    dbOwnership === 'central_supabase'
  ) {
    return 'shared_platform';
  }
  return null;
}

function scopeFromLabels(labels?: Readonly<Record<string, string>>): {
  scope: 'shared_platform' | 'standalone_school' | null;
  tenantId: string | null;
  schoolId: string | null;
  workloadOwnership: WorkloadOwnershipBoundary | null;
} {
  if (!labels) {
    return { scope: null, tenantId: null, schoolId: null, workloadOwnership: null };
  }
  const rawScope = normalizeId(
    labels['curriculum_ownership_scope'] ??
      labels['ownership_scope'] ??
      labels['curriculum-ownership-scope'] ??
      labels['isolation_scope']
  );
  const tenantId = (labels['tenant_id'] ?? labels['curriculum_tenant_id'] ?? '').trim() || null;
  const schoolId = (labels['school_id'] ?? labels['curriculum_school_id'] ?? '').trim() || null;
  const rawWorkload = normalizeId(
    labels['workload_ownership'] ?? labels['curriculum_workload_boundary']
  );

  let scope: 'shared_platform' | 'standalone_school' | null = null;
  if (
    rawScope === 'tenant_dedicated' ||
    rawScope === 'standalone_school' ||
    rawScope === 'standalone_level_1' ||
    rawScope === 'standalone_level_2'
  ) {
    scope = 'standalone_school';
  } else if (rawScope === 'shared_platform' || rawScope === 'platform_shared') {
    scope = 'shared_platform';
  } else if (tenantId || schoolId) {
    scope = 'standalone_school';
  }

  let workloadOwnership: WorkloadOwnershipBoundary | null = null;
  if (
    rawWorkload === 'shared_platform' ||
    rawWorkload === 'standalone_school' ||
    rawWorkload === 'scme' ||
    rawWorkload === 'payment_billing' ||
    rawWorkload === 'payment_provisioner'
  ) {
    workloadOwnership = rawWorkload;
  }

  return { scope, tenantId, schoolId, workloadOwnership };
}

function matchesResourceRecord(
  targetResource: string,
  candidateIdentifier: string
): boolean {
  const a = normalizeId(targetResource);
  const b = normalizeId(candidateIdentifier);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.endsWith(`/${b}`) || b.endsWith(`/${a}`)) return true;
  return extractTargetLeaf(a) === extractTargetLeaf(b) && extractTargetLeaf(a).length >= 3;
}

/**
 * Authoritatively verifies ownership scope and control-plane identity of a target
 * GCP resource by consulting the durable `CsIimeLedgerStore` and/or verified GCP
 * resource metadata. Fails closed on unresolved, inconsistent, conflicting, or
 * spoofed ownership.
 */
export async function verifyAuthoritativeResourceOwnership(
  input: AuthoritativeOwnershipVerificationInput,
  ledger?: CsIimeLedgerStore | null,
  principal?: VerifiedTenantPrincipal
): Promise<AuthoritativeOwnershipVerificationResult> {
  const targetProjectId = (input.targetProjectId || '').trim();
  const targetResource = (input.targetResource || '').trim();
  const requireEvidence = input.requireAuthoritativeEvidence !== false;

  const reasons: string[] = [];
  const evidenceSources: string[] = [];
  const observedScopes = new Set<'shared_platform' | 'standalone_school'>();
  const observedTenantIds = new Set<string>();
  const observedSchoolIds = new Set<string>();
  const observedProjectNumbers = new Set<string>();
  const observedWorkloadBoundaries = new Set<WorkloadOwnershipBoundary>();

  let resolvedIsolation: SchoolArchitectureClassification | null = null;
  let resolvedCloudRun: CloudRunIsolation | null = null;
  let resolvedDatabase: DatabaseIsolation | null = null;
  let resolvedDatabaseOwnership: DatabaseOwnershipBoundary | null = null;
  let matchedAuthorizationId: string | null = null;
  let matchedPlacementId: string | null = null;
  let matchedDiscoveredResourceId: string | null = null;
  let projectIdentityMismatch = false;
  let decommissionedOrInactive = false;

  const callerDeclaredShared = Boolean(
    input.declaredOwnershipScope === 'shared_platform' ||
      input.declaredArchitectureClassification === 'shared_platform' ||
      (input.declaredCloudRunIsolation === 'shared' &&
        input.declaredDatabaseIsolation === 'central_supabase')
  );
  const callerDeclaredStandalone = Boolean(
    input.declaredOwnershipScope === 'tenant_dedicated' ||
      input.declaredArchitectureClassification === 'standalone_level_1' ||
      input.declaredArchitectureClassification === 'standalone_level_2' ||
      input.declaredCloudRunIsolation === 'dedicated' ||
      input.declaredDatabaseIsolation === 'dedicated_cloudsql' ||
      input.declaredDatabaseIsolation === 'shared_cloudsql'
  );

  // Guard against contradictory caller-supplied isolation fields
  if (callerDeclaredShared && callerDeclaredStandalone) {
    reasons.push(
      'Caller supplied contradictory isolation metadata combining shared_platform and standalone/dedicated fields.'
    );
  }

  // Known shared-platform project number consistency check
  if (
    targetProjectId === AUTHORITATIVE_SHARED_PLATFORM_PROJECT_ID &&
    input.targetProjectNumber?.trim() &&
    input.targetProjectNumber.trim() !== AUTHORITATIVE_SHARED_PLATFORM_PROJECT_NUMBER
  ) {
    projectIdentityMismatch = true;
    reasons.push(
      `Project number '${input.targetProjectNumber}' does not match authoritative project number '${AUTHORITATIVE_SHARED_PLATFORM_PROJECT_NUMBER}' for '${AUTHORITATIVE_SHARED_PLATFORM_PROJECT_ID}'.`
    );
  }
  if (input.targetProjectNumber?.trim()) {
    observedProjectNumbers.add(input.targetProjectNumber.trim());
  }

  // 1. Inspect control-plane ledger records (authoritative control-plane registry)
  let matchedAuth: CsIimeProjectAuthorizationRecord | null = null;
  let matchedResource: CsIimeDiscoveredResource | null = null;
  let matchedPlacement: CsIimeWorkloadPlacementRecord | null = null;
  let matchedRoute: CsIimeTenantWorkloadRoute | null = null;

  if (ledger && targetProjectId) {
    const [projectAuths, discovered, placements, routes] = await Promise.all([
      ledger.listProjectAuthorizations({ projectId: targetProjectId, activeOnly: true }, principal),
      ledger.listDiscoveredResources({ projectId: targetProjectId }, principal),
      ledger.listWorkloadPlacements({ projectId: targetProjectId }, principal),
      ledger.listTenantWorkloadRoutes({ activeOnly: true }, principal)
    ]);

    // Check matching discovered resource record
    const matchingDiscovered = discovered.filter((r) =>
      matchesResourceRecord(targetResource, r.resourceIdentifier)
    );
    if (matchingDiscovered.length > 1) {
      const distinctScopes = new Set(
        matchingDiscovered.map((r) => (r.tenantId || r.schoolId ? 'standalone_school' : 'shared_platform'))
      );
      if (distinctScopes.size > 1) {
        reasons.push(
          `Conflicting discovered resource inventory records found for '${targetResource}' in project '${targetProjectId}'.`
        );
      }
    }
    matchedResource = matchingDiscovered[0] ?? null;

    if (matchedResource) {
      if (!matchedResource.ownershipVerified) {
        reasons.push(
          `Control-plane inventory record for '${matchedResource.resourceIdentifier}' has ownershipVerified=false.`
        );
      } else {
        evidenceSources.push('ledger:discovered_resource');
        matchedDiscoveredResourceId = matchedResource.resourceIdentifier;

        const cfg = matchedResource.currentConfiguration ?? {};
        const cfgScope = normalizeId(String(cfg.ownershipScope ?? ''));
        const cfgIso = normalizeId(String(cfg.isolationClassification ?? ''));
        const cfgDb = normalizeId(String(cfg.databaseIsolation ?? ''));
        const cfgCloudRun = normalizeId(String(cfg.cloudRunIsolation ?? ''));
        const cfgWorkload = normalizeId(String(cfg.workloadOwnership ?? ''));

        if (matchedResource.tenantId?.trim()) observedTenantIds.add(matchedResource.tenantId.trim());
        if (matchedResource.schoolId?.trim()) observedSchoolIds.add(matchedResource.schoolId.trim());

        if (
          cfgScope === 'tenant_dedicated' ||
          cfgScope === 'standalone_school' ||
          cfgIso === 'standalone_level_1' ||
          cfgIso === 'standalone_level_2' ||
          cfgCloudRun === 'dedicated' ||
          cfgDb === 'dedicated_cloudsql' ||
          cfgDb === 'shared_cloudsql' ||
          Boolean(matchedResource.tenantId?.trim() || matchedResource.schoolId?.trim())
        ) {
          observedScopes.add('standalone_school');
          resolvedIsolation =
            cfgIso === 'standalone_level_1'
              ? 'standalone_level_1'
              : 'standalone_level_2';
          resolvedCloudRun = 'dedicated';
          resolvedDatabase =
            cfgDb === 'shared_cloudsql' ? 'shared_cloudsql' : 'dedicated_cloudsql';
          resolvedDatabaseOwnership =
            cfgDb === 'shared_cloudsql' ? 'shared_cloudsql_school' : 'dedicated_cloudsql_school';
          observedWorkloadBoundaries.add('standalone_school');
        } else if (
          cfgScope === 'shared_platform' ||
          cfgIso === 'shared_platform' ||
          (cfgCloudRun === 'shared' && cfgDb === 'central_supabase')
        ) {
          observedScopes.add('shared_platform');
          resolvedIsolation = 'shared_platform';
          resolvedCloudRun = 'shared';
          resolvedDatabase = 'central_supabase';
          resolvedDatabaseOwnership = 'central_supabase';
        }

        if (
          cfgWorkload === 'shared_platform' ||
          cfgWorkload === 'standalone_school' ||
          cfgWorkload === 'scme' ||
          cfgWorkload === 'payment_billing' ||
          cfgWorkload === 'payment_provisioner'
        ) {
          observedWorkloadBoundaries.add(cfgWorkload);
        }

        const lc = normalizeId(matchedResource.lifecycleStatus);
        if (lc === 'decommissioned' || lc === 'deleted' || lc === 'released') {
          decommissionedOrInactive = true;
          reasons.push(
            `Target resource '${matchedResource.resourceIdentifier}' is in non-active lifecycle status '${matchedResource.lifecycleStatus}'.`
          );
        }
      }
    }

    // Check matching workload placement record
    const matchingPlacements = placements.filter(
      (p) =>
        matchesResourceRecord(targetResource, p.cloudRunServiceName) ||
        matchesResourceRecord(targetResource, p.placementId)
    );
    matchedPlacement = matchingPlacements[0] ?? null;
    if (matchedPlacement) {
      evidenceSources.push('ledger:workload_placement');
      matchedPlacementId = matchedPlacement.placementId;
      if (matchedPlacement.status === 'decommissioned') {
        decommissionedOrInactive = true;
        reasons.push(`Workload placement '${matchedPlacement.placementId}' is decommissioned.`);
      }
      const isDedicatedPlacement =
        matchedPlacement.placementMode === 'dedicated_flow_cloud_run' ||
        matchedPlacement.placementMode === 'dedicated_gcp_project' ||
        matchedPlacement.databaseStrategy === 'dedicated_database' ||
        matchedPlacement.databaseStrategy === 'dedicated_gcp_project';
      if (isDedicatedPlacement) {
        observedScopes.add('standalone_school');
        observedWorkloadBoundaries.add('standalone_school');
        if (matchedPlacement.tenantId?.trim()) observedTenantIds.add(matchedPlacement.tenantId.trim());
        if (matchedPlacement.schoolId?.trim()) observedSchoolIds.add(matchedPlacement.schoolId.trim());
        resolvedCloudRun = 'dedicated';
        resolvedDatabase =
          matchedPlacement.databaseStrategy === 'dedicated_gcp_project'
            ? 'dedicated_cloudsql'
            : 'shared_cloudsql';
        resolvedIsolation =
          resolvedDatabase === 'dedicated_cloudsql'
            ? 'standalone_level_2'
            : 'standalone_level_1';
      } else {
        observedScopes.add('shared_platform');
        observedWorkloadBoundaries.add('shared_platform');
        resolvedIsolation = resolvedIsolation ?? 'shared_platform';
        resolvedCloudRun = resolvedCloudRun ?? 'shared';
        resolvedDatabase = resolvedDatabase ?? 'central_supabase';
      }
    }

    // Check matching active tenant workload route
    matchedRoute =
      routes.find(
        (r) =>
          r.targetProjectId === targetProjectId &&
          (matchesResourceRecord(targetResource, r.targetServiceName) ||
            matchesResourceRecord(targetResource, r.hostname))
      ) ?? null;
    if (matchedRoute && matchedPlacement && matchedPlacement.placementId === matchedRoute.placementId) {
      evidenceSources.push('ledger:tenant_workload_route');
    }

    // Check matching active project authorization record
    if (projectAuths.length > 0) {
      // Detect conflicting active project authorizations for the same project
      const authScopes = new Set(projectAuths.map((a) => a.ownershipScope));
      if (authScopes.size > 1) {
        reasons.push(
          `Conflicting active project authorization records exist for project '${targetProjectId}' (${[...authScopes].join(', ')}).`
        );
      }
      matchedAuth = projectAuths[0];
      evidenceSources.push('ledger:project_authorization');
      matchedAuthorizationId = matchedAuth.authorizationId;
      if (matchedAuth.projectNumber?.trim()) {
        observedProjectNumbers.add(matchedAuth.projectNumber.trim());
      }
      if (matchedAuth.ownershipScope === 'tenant_dedicated') {
        observedScopes.add('standalone_school');
        observedWorkloadBoundaries.add('standalone_school');
        if (matchedAuth.tenantId?.trim()) observedTenantIds.add(matchedAuth.tenantId.trim());
        if (matchedAuth.schoolId?.trim()) observedSchoolIds.add(matchedAuth.schoolId.trim());
      } else if (matchedAuth.ownershipScope === 'platform') {
        // Platform-owned GCP project may still host a dedicated standalone service if
        // a more specific resource/placement record says standalone; only add shared_platform
        // when no resource-level standalone evidence exists.
        if (!observedScopes.has('standalone_school')) {
          observedScopes.add('shared_platform');
        }
      }
    }
  }

  // 2. Inspect verified GCP resource metadata (if supplied by authoritative inspector)
  const meta = input.gcpMetadata ?? null;
  if (meta) {
    evidenceSources.push(`gcp:${meta.verifiedBySource || 'verified_metadata'}`);

    // Verify project ID consistency
    if (meta.projectId.trim() !== targetProjectId) {
      projectIdentityMismatch = true;
      reasons.push(
        `Verified GCP metadata projectId '${meta.projectId}' does not match requested targetProjectId '${targetProjectId}'.`
      );
    }

    // Verify resourceFullName belongs to targetProjectId (when project-scoped)
    const fullNameProject = extractProjectFromFullName(meta.resourceFullName);
    if (fullNameProject && fullNameProject !== targetProjectId) {
      projectIdentityMismatch = true;
      reasons.push(
        `Verified GCP resourceFullName '${meta.resourceFullName}' belongs to project '${fullNameProject}', not '${targetProjectId}'.`
      );
    }

    if (meta.projectNumber?.trim()) {
      if (
        targetProjectId === AUTHORITATIVE_SHARED_PLATFORM_PROJECT_ID &&
        meta.projectNumber.trim() !== AUTHORITATIVE_SHARED_PLATFORM_PROJECT_NUMBER
      ) {
        projectIdentityMismatch = true;
        reasons.push(
          `Verified GCP metadata projectNumber '${meta.projectNumber}' disagrees with authoritative project number '${AUTHORITATIVE_SHARED_PLATFORM_PROJECT_NUMBER}'.`
        );
      }
      observedProjectNumbers.add(meta.projectNumber.trim());
    }

    const labelInfo = scopeFromLabels(meta.labels);
    const metaScopeFromIso = scopeFromIsolation(
      meta.isolationClassification,
      meta.cloudRunIsolation,
      meta.databaseIsolation,
      meta.databaseOwnership
    );
    const metaExplicitScope =
      meta.ownershipScope === 'tenant_dedicated'
        ? 'standalone_school'
        : meta.ownershipScope === 'shared_platform'
          ? 'shared_platform'
          : null;

    if (meta.tenantId?.trim()) observedTenantIds.add(meta.tenantId.trim());
    if (meta.schoolId?.trim()) observedSchoolIds.add(meta.schoolId.trim());
    if (labelInfo.tenantId) observedTenantIds.add(labelInfo.tenantId);
    if (labelInfo.schoolId) observedSchoolIds.add(labelInfo.schoolId);

    // Check internal consistency within verified metadata
    const metaScopes = new Set<'shared_platform' | 'standalone_school'>();
    if (metaExplicitScope) metaScopes.add(metaExplicitScope);
    if (metaScopeFromIso) metaScopes.add(metaScopeFromIso);
    if (labelInfo.scope) metaScopes.add(labelInfo.scope);

    if (metaScopes.size > 1) {
      reasons.push(
        `Verified GCP resource metadata for '${meta.resourceFullName}' contains conflicting ownership/isolation attributes.`
      );
    }
    for (const s of metaScopes) observedScopes.add(s);

    if (meta.isolationClassification) resolvedIsolation = meta.isolationClassification;
    if (meta.cloudRunIsolation) resolvedCloudRun = meta.cloudRunIsolation;
    if (meta.databaseIsolation) resolvedDatabase = meta.databaseIsolation;
    if (meta.databaseOwnership) resolvedDatabaseOwnership = meta.databaseOwnership;
    if (meta.workloadOwnership) observedWorkloadBoundaries.add(meta.workloadOwnership);
    if (labelInfo.workloadOwnership) observedWorkloadBoundaries.add(labelInfo.workloadOwnership);

    const metaLc = normalizeId(meta.lifecycleStatus);
    if (metaLc === 'decommissioned' || metaLc === 'deleted' || metaLc === 'released') {
      decommissionedOrInactive = true;
      reasons.push(
        `Verified GCP resource '${meta.resourceFullName}' is in non-active lifecycle status '${meta.lifecycleStatus}'.`
      );
    }
  }

  // 3. Cross-source consistency checks
  if (observedProjectNumbers.size > 1) {
    projectIdentityMismatch = true;
    reasons.push(
      `Conflicting GCP project numbers observed for '${targetProjectId}': [${[...observedProjectNumbers].join(', ')}].`
    );
  }
  if (observedTenantIds.size > 1) {
    reasons.push(
      `Conflicting tenant ownership IDs observed for '${targetResource}': [${[...observedTenantIds].join(', ')}].`
    );
  }
  if (observedSchoolIds.size > 1) {
    reasons.push(
      `Conflicting school ownership IDs observed for '${targetResource}': [${[...observedSchoolIds].join(', ')}].`
    );
  }
  if (observedWorkloadBoundaries.size > 1) {
    reasons.push(
      `Conflicting workload ownership boundaries observed for '${targetResource}': [${[...observedWorkloadBoundaries].join(', ')}].`
    );
  }

  const ownershipConflict =
    observedScopes.size > 1 ||
    observedTenantIds.size > 1 ||
    observedSchoolIds.size > 1 ||
    observedWorkloadBoundaries.size > 1;

  if (observedScopes.size > 1) {
    reasons.push(
      `Conflicting authoritative ownership scopes detected for '${targetResource}' (${[...observedScopes].join(' vs ')}). Fail-closed enforced.`
    );
  }

  const resolvedProjectNumber =
    observedProjectNumbers.size === 1 ? [...observedProjectNumbers][0] : null;
  const resolvedTenantId = observedTenantIds.size === 1 ? [...observedTenantIds][0] : null;
  const resolvedSchoolId = observedSchoolIds.size === 1 ? [...observedSchoolIds][0] : null;
  const resolvedWorkloadOwnership: WorkloadOwnershipBoundary | null =
    observedWorkloadBoundaries.size === 1 ? [...observedWorkloadBoundaries][0] : null;

  // Check declared tenant/school IDs against authoritative records
  if (
    input.declaredTenantId?.trim() &&
    resolvedTenantId &&
    input.declaredTenantId.trim() !== resolvedTenantId
  ) {
    reasons.push(
      `Caller declared tenantId '${input.declaredTenantId}' conflicts with authoritative resource tenantId '${resolvedTenantId}'.`
    );
  }
  if (
    input.declaredSchoolId?.trim() &&
    resolvedSchoolId &&
    input.declaredSchoolId.trim() !== resolvedSchoolId
  ) {
    reasons.push(
      `Caller declared schoolId '${input.declaredSchoolId}' conflicts with authoritative resource schoolId '${resolvedSchoolId}'.`
    );
  }

  // Check workload boundary isolation (SCME / Payment / Standalone vs Shared Platform)
  let workloadBoundaryViolation = false;
  if (
    input.expectedWorkloadOwnership &&
    resolvedWorkloadOwnership &&
    resolvedWorkloadOwnership !== input.expectedWorkloadOwnership
  ) {
    workloadBoundaryViolation = true;
    reasons.push(
      `Workload boundary violation: target resource belongs to '${resolvedWorkloadOwnership}', expected '${input.expectedWorkloadOwnership}'.`
    );
  }

  // 4. Determine authoritative scope & fail-closed status
  let authoritativeScope: AuthoritativeOwnershipScope = 'unspecified_fail_closed';
  let scopeSpoofDetected = false;
  let failClosedCode: OwnershipFailClosedCode = 'NONE';
  let verified = false;

  if (projectIdentityMismatch) {
    failClosedCode = 'PROJECT_IDENTITY_MISMATCH';
    authoritativeScope = 'unspecified_fail_closed';
  } else if (ownershipConflict) {
    failClosedCode = 'OWNERSHIP_CONFLICT';
    authoritativeScope = 'unspecified_fail_closed';
  } else if (decommissionedOrInactive) {
    failClosedCode = 'DECOMMISSIONED_OR_INACTIVE_RESOURCE';
    authoritativeScope = 'unspecified_fail_closed';
  } else if (workloadBoundaryViolation) {
    failClosedCode = 'WORKLOAD_BOUNDARY_VIOLATION';
    authoritativeScope =
      observedScopes.size === 1 ? [...observedScopes][0] : 'unspecified_fail_closed';
  } else if (observedScopes.size === 1) {
    const resolvedScope = [...observedScopes][0];
    authoritativeScope = resolvedScope;

    if (resolvedScope === 'standalone_school' && callerDeclaredShared) {
      scopeSpoofDetected = true;
      failClosedCode = 'SCOPE_SPOOF_DETECTED';
      reasons.push(
        `SCOPE_SPOOF_DETECTED: Caller declared shared_platform, but authoritative control-plane/GCP evidence proves '${targetResource}' is standalone school infrastructure.`
      );
    } else if (resolvedScope === 'shared_platform' && callerDeclaredStandalone) {
      failClosedCode = 'TENANT_ISOLATION_MISMATCH';
      reasons.push(
        `TENANT_ISOLATION_MISMATCH: Caller declared standalone/dedicated isolation, but authoritative evidence proves '${targetResource}' is shared_platform infrastructure.`
      );
    } else if (reasons.length > 0) {
      failClosedCode = 'OWNERSHIP_CONFLICT';
    } else {
      verified = true;
      failClosedCode = 'NONE';
    }
  } else {
    // No authoritative evidence established a scope
    if (requireEvidence || evidenceSources.length === 0) {
      failClosedCode = 'UNRESOLVED_OWNERSHIP';
      authoritativeScope = 'unspecified_fail_closed';
      reasons.push(
        `UNRESOLVED_OWNERSHIP: Target resource '${targetResource}' in project '${targetProjectId}' has no authoritative ownership record in the control-plane ledger or verified GCP metadata. Caller-supplied scope hints are insufficient; failing closed.`
      );
    }
  }

  const evidenceHash = sha256Hex({
    targetProjectId,
    targetResource,
    authoritativeScope,
    verified,
    failClosedCode,
    evidenceSources,
    resolvedProjectNumber,
    resolvedTenantId,
    resolvedSchoolId,
    resolvedWorkloadOwnership
  });

  return {
    verified,
    authoritativeScope,
    scopeSpoofDetected,
    ownershipConflict,
    failClosedCode,
    evidenceSources,
    resolvedProjectId: targetProjectId,
    resolvedProjectNumber,
    resolvedTenantId,
    resolvedSchoolId,
    resolvedIsolationClassification: resolvedIsolation,
    resolvedCloudRunIsolation: resolvedCloudRun,
    resolvedDatabaseIsolation: resolvedDatabase,
    resolvedDatabaseOwnership,
    resolvedWorkloadOwnership,
    matchedAuthorizationId,
    matchedPlacementId,
    matchedDiscoveredResourceId,
    reasons,
    evidenceHash
  };
}
