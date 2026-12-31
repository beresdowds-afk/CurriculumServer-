/**
 * CS-IIME Two-Path Execution Policy Engine & Immutable Execution Contract Builder.
 *
 * Non-negotiable architectural invariants:
 *  1. Path A (DIRECT_SHARED_EXECUTION): Routine school onboarding, schema/storage/config,
 *     feature enablement, subdomain routing, and shared Curriculum Flow capacity reads execute
 *     directly within approved shared GCP infrastructure WITHOUT GitHub Actions, WITHOUT new
 *     GCP projects, and WITHOUT routine human approval.
 *  2. Path B (GITHUB_GOVERNED_EXECUTION): New GCP project creation, billing association,
 *     dedicated school Cloud Run/Cloud SQL/infrastructure bootstrap, material shared Flow
 *     expansion, central Curriculum Server expansion, privileged IAM/WIF mutations,
 *     privileged script applies, payment provider onboarding, cross-project migrations, and
 *     destructive decommissioning execute ONLY through protected GitHub Actions workflows
 *     with dual control (independent PIAM + protected GitHub Environment human approval)
 *     bound to the same immutable SHA-256 contractHash.
 *  3. Curriculum Server Independent Scaling Guard: Curriculum Server is a central control
 *     plane that scales strictly on its own platform metrics. Any school-instance onboarding,
 *     tenant provisioning, or workload scaling operation targeting `curriculum_server` is
 *     permanently blocked (`BLOCKED_EXECUTION`).
 *  4. Immutable Container Digests: Container deployments must reference `@sha256:<64-hex>`
 *     immutable digests; `:latest` and mutable tag-only references are rejected.
 */

import { createHash, randomUUID } from 'node:crypto';
import type {
  CloudRunIsolation,
  CsIimeExecutionContract,
  CsIimeGovernedOperationType,
  CsIimeInfrastructureArchitecture,
  CsIimePolicyDecision,
  CsIimeProjectOwnershipScope,
  CsIimeTargetApplication,
  DatabaseIsolation,
  SchoolArchitectureClassification,
  ValidatedArchitectureScope
} from '../../packages/shared-types/src/csiime';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { CsIimeLedgerStore } from './ledgerRepository';

export const DIRECT_SHARED_OPERATIONS: readonly CsIimeGovernedOperationType[] = [
  'tenant_record_creation',
  'tenant_schema_provisioning',
  'shared_database_migration',
  'shared_storage_prefix_or_bucket',
  'shared_tenant_configuration',
  'tenant_feature_enablement',
  'tenant_subdomain_routing',
  'tenant_custom_domain_verification',
  'shared_flow_capacity_read',
  'shared_flow_routine_autoscale_policy'
];

/**
 * Shared-platform operations eligible for governed automatic Google Cloud Build
 * execution (no routine human approval once billing, PIAM automated auth, contract,
 * and readiness gates pass).
 */
export const SHARED_AUTOMATED_CLOUD_BUILD_OPERATIONS: readonly CsIimeGovernedOperationType[] = [
  'shared_flow_material_capacity_expansion',
  'shared_database_migration',
  'shared_storage_prefix_or_bucket',
  'shared_tenant_configuration'
];

/**
 * Standalone school provisioning operations requiring independent human approval
 * BEFORE provisioning automation starts.
 */
export const STANDALONE_HUMAN_APPROVAL_OPERATIONS: readonly CsIimeGovernedOperationType[] = [
  'new_gcp_project_creation',
  'cloud_billing_association',
  'dedicated_school_cloud_run_service',
  'dedicated_school_cloud_sql_instance',
  'dedicated_school_infrastructure_bootstrap',
  'cross_project_tenant_migration'
];

/**
 * Tier C destructive operations requiring isolated trigger, human approval,
 * short-lived PIAM approval, and separate destructive confirmation token.
 */
export const DESTRUCTIVE_TIER_C_OPERATIONS: readonly CsIimeGovernedOperationType[] = [
  'destructive_resource_decommission'
];

/**
 * Legacy Path B operation list preserved for backward compatibility with existing
 * callers and Migration 059 DB CHECK constraints. Note: being in this list does NOT
 * force routine human approval for eligible shared-platform operations; approval is
 * derived from the authoritative architecture matrix and explicit security scope.
 */
export const GITHUB_GOVERNED_OPERATIONS: readonly CsIimeGovernedOperationType[] = [
  'new_gcp_project_creation',
  'cloud_billing_association',
  'dedicated_school_cloud_run_service',
  'dedicated_school_cloud_sql_instance',
  'dedicated_school_infrastructure_bootstrap',
  'shared_flow_material_capacity_expansion',
  'central_curriculum_server_expansion',
  'privileged_iam_or_wif_modification',
  'privileged_infrastructure_script_apply',
  'privileged_payment_provider_onboarding',
  'cross_project_tenant_migration',
  'destructive_resource_decommission'
];

export const SCHOOL_WORKLOAD_OPERATIONS: readonly CsIimeGovernedOperationType[] = [
  'tenant_record_creation',
  'tenant_schema_provisioning',
  'shared_storage_prefix_or_bucket',
  'shared_tenant_configuration',
  'tenant_feature_enablement',
  'tenant_subdomain_routing',
  'tenant_custom_domain_verification',
  'shared_flow_capacity_read',
  'shared_flow_routine_autoscale_policy',
  'dedicated_school_cloud_run_service',
  'dedicated_school_cloud_sql_instance',
  'dedicated_school_infrastructure_bootstrap',
  'shared_flow_material_capacity_expansion',
  'cross_project_tenant_migration'
];

export const VALID_CLOUD_RUN_ISOLATIONS: readonly CloudRunIsolation[] = Object.freeze([
  'shared',
  'dedicated'
]);

export const VALID_DATABASE_ISOLATIONS: readonly DatabaseIsolation[] = Object.freeze([
  'central_supabase',
  'shared_cloudsql',
  'dedicated_cloudsql'
]);

export type CsIimePolicyErrorCode =
  | 'EXECUTION_BLOCKED_BY_POLICY'
  | 'CURRICULUM_SERVER_INDEPENDENT_SCALING_VIOLATION'
  | 'INVALID_ARCHITECTURE_COMBINATION'
  | 'ARCHITECTURE_ISOLATION_REQUIRED'
  | 'LEGACY_STANDALONE_FLAG_MISMATCH'
  | 'MUTABLE_CONTAINER_IMAGE_FORBIDDEN'
  | 'INVALID_SCRIPT_CHECKSUM'
  | 'INVALID_CONTRACT_DEADLINE'
  | 'CONTRACT_HASH_MISMATCH'
  | 'CONTRACT_NOT_IMMUTABLE'
  | 'CONTRACT_APPROVAL_EXPIRED'
  | 'CONTRACT_EXECUTION_DEADLINE_EXPIRED'
  | 'INVALID_POLICY_INPUT';

export class CsIimePolicyError extends Error {
  constructor(
    public readonly code: CsIimePolicyErrorCode,
    message: string,
    public readonly httpStatus = 403,
    public readonly decision?: CsIimePolicyDecision
  ) {
    super(message);
    this.name = 'CsIimePolicyError';
  }
}

export interface ResolveArchitectureInput {
  readonly cloudRunIsolation?: CloudRunIsolation | string | null;
  readonly databaseIsolation?: DatabaseIsolation | string | null;
  /** Legacy compatibility hint only — NEVER authoritative. Mismatches are rejected. */
  readonly legacyStandaloneSchoolProvisioning?: boolean;
  /** Optional explicit context indicating whether isolation fields are mandatory. */
  readonly requireExplicit?: boolean;
}

/**
 * Authoritative 4-row infrastructure classification matrix (Directive Section 3):
 *   - shared    + central_supabase   -> shared_platform    (no routine human approval)
 *   - dedicated + shared_cloudsql    -> standalone_level_1 (mandatory human approval)
 *   - dedicated + dedicated_cloudsql -> standalone_level_2 (mandatory human approval)
 *   - shared    + dedicated_cloudsql -> REJECTED (INVALID_ARCHITECTURE_COMBINATION)
 *
 * Fails closed on missing/invalid/contradictory isolation values and rejects any
 * mismatch against the legacy `standaloneSchoolProvisioning` Boolean.
 */
export function resolveAndValidateArchitecture(
  input: ResolveArchitectureInput
): ValidatedArchitectureScope {
  const rawCr = typeof input.cloudRunIsolation === 'string' ? input.cloudRunIsolation.trim() : '';
  const rawDb = typeof input.databaseIsolation === 'string' ? input.databaseIsolation.trim() : '';

  if (!rawCr || !rawDb) {
    if (input.requireExplicit !== false) {
      throw new CsIimePolicyError(
        'ARCHITECTURE_ISOLATION_REQUIRED',
        'Both cloudRunIsolation (shared|dedicated) and databaseIsolation (central_supabase|shared_cloudsql|dedicated_cloudsql) are required and cannot be defaulted from client flags.',
        400
      );
    }
  }

  if (!VALID_CLOUD_RUN_ISOLATIONS.includes(rawCr as CloudRunIsolation)) {
    throw new CsIimePolicyError(
      'INVALID_ARCHITECTURE_COMBINATION',
      `Invalid cloudRunIsolation '${rawCr || '<unset>'}'. Allowed: shared, dedicated.`,
      400
    );
  }
  if (!VALID_DATABASE_ISOLATIONS.includes(rawDb as DatabaseIsolation)) {
    throw new CsIimePolicyError(
      'INVALID_ARCHITECTURE_COMBINATION',
      `Invalid databaseIsolation '${rawDb || '<unset>'}'. Allowed: central_supabase, shared_cloudsql, dedicated_cloudsql.`,
      400
    );
  }

  const cloudRunIsolation = rawCr as CloudRunIsolation;
  const databaseIsolation = rawDb as DatabaseIsolation;

  let scope: ValidatedArchitectureScope;
  if (cloudRunIsolation === 'shared' && databaseIsolation === 'central_supabase') {
    scope = {
      cloudRunIsolation,
      databaseIsolation,
      databaseProvider: 'central_supabase_postgres',
      architectureClassification: 'shared_platform',
      isStandalone: false,
      requiresHumanApproval: false
    };
  } else if (cloudRunIsolation === 'dedicated' && databaseIsolation === 'shared_cloudsql') {
    scope = {
      cloudRunIsolation,
      databaseIsolation,
      databaseProvider: 'shared_cloud_sql_allocation',
      architectureClassification: 'standalone_level_1',
      isStandalone: true,
      requiresHumanApproval: true
    };
  } else if (cloudRunIsolation === 'dedicated' && databaseIsolation === 'dedicated_cloudsql') {
    scope = {
      cloudRunIsolation,
      databaseIsolation,
      databaseProvider: 'dedicated_cloud_sql_instance',
      architectureClassification: 'standalone_level_2',
      isStandalone: true,
      requiresHumanApproval: true
    };
  } else if (cloudRunIsolation === 'shared' && databaseIsolation === 'dedicated_cloudsql') {
    throw new CsIimePolicyError(
      'INVALID_ARCHITECTURE_COMBINATION',
      'Invalid architecture combination: shared Cloud Run with dedicated_cloudsql is strictly forbidden and cannot be silently reinterpreted.',
      400
    );
  } else {
    throw new CsIimePolicyError(
      'INVALID_ARCHITECTURE_COMBINATION',
      `Unsupported architecture combination: cloudRunIsolation='${cloudRunIsolation}' with databaseIsolation='${databaseIsolation}'.`,
      400
    );
  }

  if (
    input.legacyStandaloneSchoolProvisioning !== undefined &&
    input.legacyStandaloneSchoolProvisioning !== scope.isStandalone
  ) {
    throw new CsIimePolicyError(
      'LEGACY_STANDALONE_FLAG_MISMATCH',
      `Legacy standaloneSchoolProvisioning=${String(input.legacyStandaloneSchoolProvisioning)} conflicts with validated architecture '${scope.architectureClassification}' (isStandalone=${String(scope.isStandalone)}).`,
      400
    );
  }

  return Object.freeze(scope);
}

/**
 * Derives a validated isolation pair from trusted server-side `infrastructureArchitecture`
 * ONLY when callers use the legacy architecture enum without explicit isolation fields.
 * Never trusts client-supplied `standaloneSchoolProvisioning` as authority.
 */
export function deriveValidatedArchitectureFromLegacyEnum(
  architecture: CsIimeInfrastructureArchitecture,
  operationType: CsIimeGovernedOperationType,
  legacyStandaloneFlag?: boolean
): ValidatedArchitectureScope | null {
  if (operationType === 'dedicated_school_cloud_sql_instance') {
    return resolveAndValidateArchitecture({
      cloudRunIsolation: 'dedicated',
      databaseIsolation: 'dedicated_cloudsql',
      legacyStandaloneSchoolProvisioning: legacyStandaloneFlag
    });
  }
  if (
    operationType === 'dedicated_school_cloud_run_service' ||
    operationType === 'dedicated_school_infrastructure_bootstrap'
  ) {
    return resolveAndValidateArchitecture({
      cloudRunIsolation: 'dedicated',
      databaseIsolation: architecture === 'dedicated_gcp_project' ? 'dedicated_cloudsql' : 'shared_cloudsql',
      legacyStandaloneSchoolProvisioning: legacyStandaloneFlag
    });
  }
  if (architecture === 'shared_multitenant') {
    return resolveAndValidateArchitecture({
      cloudRunIsolation: 'shared',
      databaseIsolation: 'central_supabase',
      legacyStandaloneSchoolProvisioning: legacyStandaloneFlag
    });
  }
  if (architecture === 'dedicated_cloud_run_shared_project' || architecture === 'hybrid') {
    return resolveAndValidateArchitecture({
      cloudRunIsolation: 'dedicated',
      databaseIsolation: 'shared_cloudsql',
      legacyStandaloneSchoolProvisioning: legacyStandaloneFlag
    });
  }
  if (architecture === 'dedicated_gcp_project') {
    return resolveAndValidateArchitecture({
      cloudRunIsolation: 'dedicated',
      databaseIsolation: 'dedicated_cloudsql',
      legacyStandaloneSchoolProvisioning: legacyStandaloneFlag
    });
  }
  return null;
}

export interface CsIimeClassifyOperationInput {
  readonly operationType: CsIimeGovernedOperationType;
  readonly targetApplication: CsIimeTargetApplication;
  readonly infrastructureArchitecture: CsIimeInfrastructureArchitecture;
  readonly environment: 'ci' | 'staging' | 'production' | 'local';
  readonly cloudRunIsolation?: CloudRunIsolation | null;
  readonly databaseIsolation?: DatabaseIsolation | null;
  readonly standaloneSchoolProvisioning?: boolean;
  readonly tenantId?: string | null;
  readonly schoolId?: string | null;
  readonly destructive?: boolean;
  readonly requiresNewGcpProject?: boolean;
  readonly requiresBillingAssociation?: boolean;
  readonly modifiesPrivilegedIamOrWif?: boolean;
}

const IMMUTABLE_IMAGE_DIGEST_PATTERN = /^[a-z0-9._/-]+(?::[a-zA-Z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Deterministic canonical JSON serialization with recursively sorted object keys
 * so contractHash verification is stable regardless of property insertion order.
 */
export function canonicalStableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalStableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj).sort();
  const pairs = sortedKeys.map(key => `${JSON.stringify(key)}:${canonicalStableStringify(obj[key])}`);
  return `{${pairs.join(',')}}`;
}

export function assertValidImmutableImageDigest(imageRef: string): void {
  const trimmed = (imageRef || '').trim();
  if (!trimmed || trimmed.endsWith(':latest') || !IMMUTABLE_IMAGE_DIGEST_PATTERN.test(trimmed)) {
    throw new CsIimePolicyError(
      'MUTABLE_CONTAINER_IMAGE_FORBIDDEN',
      `Container image reference '${imageRef}' must be pinned to an immutable '@sha256:<64-hex>' digest (mutable tags such as ':latest' are strictly forbidden).`,
      400
    );
  }
}

export function resolveProtectedGitHubEnvironment(
  environment: 'ci' | 'staging' | 'production' | 'local'
): string {
  return environment === 'production'
    ? 'csiime-privileged-production'
    : 'csiime-privileged-staging';
}

export function resolveCloudBuildTriggerName(
  tier: 'shared_automated' | 'standalone_human_approved' | 'privileged_human_approved' | 'destructive_tier_c'
): string {
  switch (tier) {
    case 'shared_automated':
      return 'curriculum-csiime-shared-automated';
    case 'destructive_tier_c':
      return 'curriculum-csiime-destructive-decommission';
    case 'standalone_human_approved':
    case 'privileged_human_approved':
    default:
      return 'curriculum-csiime-governed-execution';
  }
}

/**
 * Classifies any CS-IIME operation into:
 *  - Path A (`DIRECT_SHARED_EXECUTION`): direct shared-platform operations (no Cloud Build trigger needed)
 *  - Path B Shared Automated (`GITHUB_GOVERNED_EXECUTION` DB alias + `executionTier: 'shared_automated'`):
 *      governed automatic Cloud Build execution (requires automated PIAM auth, NO routine human approval)
 *  - Path B Standalone/Privileged (`executionTier: 'standalone_human_approved' | 'privileged_human_approved'`):
 *      protected Cloud Build trigger requiring independent human approval BEFORE provisioning starts
 *  - Path B Destructive Tier C (`executionTier: 'destructive_tier_c'`):
 *      isolated destructive trigger requiring human approval + short-lived PIAM + confirmation token
 *  - `BLOCKED_EXECUTION`: invalid architecture, Curriculum Server scaling violation, or unknown op.
 */
export function classifyExecutionOperation(input: CsIimeClassifyOperationInput): CsIimePolicyDecision {
  const hasSchoolContext = Boolean(input.tenantId?.trim() || input.schoolId?.trim());

  // 0. Validate explicit two-dimensional architecture matrix when provided or derivable
  let validatedScope: ValidatedArchitectureScope | null = null;
  if (input.cloudRunIsolation != null || input.databaseIsolation != null) {
    try {
      validatedScope = resolveAndValidateArchitecture({
        cloudRunIsolation: input.cloudRunIsolation,
        databaseIsolation: input.databaseIsolation,
        legacyStandaloneSchoolProvisioning: input.standaloneSchoolProvisioning,
        requireExplicit: true
      });
    } catch (err: unknown) {
      const policyErr = err instanceof CsIimePolicyError ? err : null;
      return {
        operationType: input.operationType,
        targetApplication: input.targetApplication,
        infrastructureArchitecture: input.infrastructureArchitecture,
        cloudRunIsolation: input.cloudRunIsolation ?? undefined,
        databaseIsolation: input.databaseIsolation ?? undefined,
        classification: 'BLOCKED_EXECUTION',
        allowed: false,
        requiresGitHubWorkflow: false,
        requiresCloudBuildTrigger: false,
        requiresHumanApproval: true,
        executionTier: 'blocked',
        approvalPolicy: {
          requiresPiam: true,
          requiresGitHubEnvironmentApproval: false,
          requiredGitHubEnvironment: null,
          requiresCloudBuildHumanApproval: true,
          requiredCloudBuildTrigger: null,
          minimumReviewers: 1,
          preventSelfReview: true,
          requiresSeparateDestructiveToken: Boolean(input.destructive)
        },
        curriculumServerProtected: true,
        blockCode: policyErr?.code ?? 'INVALID_ARCHITECTURE_COMBINATION',
        rationale: policyErr?.message ?? 'Invalid or incomplete Cloud Run / database isolation architecture.'
      };
    }
  } else if (
    input.infrastructureArchitecture &&
    SCHOOL_WORKLOAD_OPERATIONS.includes(input.operationType)
  ) {
    try {
      validatedScope = deriveValidatedArchitectureFromLegacyEnum(
        input.infrastructureArchitecture,
        input.operationType,
        input.standaloneSchoolProvisioning
      );
    } catch (err: unknown) {
      const policyErr = err instanceof CsIimePolicyError ? err : null;
      return {
        operationType: input.operationType,
        targetApplication: input.targetApplication,
        infrastructureArchitecture: input.infrastructureArchitecture,
        classification: 'BLOCKED_EXECUTION',
        allowed: false,
        requiresGitHubWorkflow: false,
        requiresCloudBuildTrigger: false,
        requiresHumanApproval: true,
        executionTier: 'blocked',
        approvalPolicy: {
          requiresPiam: true,
          requiresGitHubEnvironmentApproval: false,
          requiredGitHubEnvironment: null,
          requiresCloudBuildHumanApproval: true,
          requiredCloudBuildTrigger: null,
          minimumReviewers: 1,
          preventSelfReview: true,
          requiresSeparateDestructiveToken: Boolean(input.destructive)
        },
        curriculumServerProtected: true,
        blockCode: policyErr?.code ?? 'LEGACY_STANDALONE_FLAG_MISMATCH',
        rationale: policyErr?.message ?? 'Legacy standaloneSchoolProvisioning conflicts with architecture.'
      };
    }
  }

  // 1. Non-negotiable Curriculum Server Control-Plane Isolation Guard
  if (input.targetApplication === 'curriculum_server') {
    const isExplicitCentralExpansion = input.operationType === 'central_curriculum_server_expansion';
    const isCentralPrivilegedGovernance =
      input.operationType === 'privileged_iam_or_wif_modification' ||
      input.operationType === 'privileged_infrastructure_script_apply' ||
      input.operationType === 'destructive_resource_decommission';

    if (hasSchoolContext || SCHOOL_WORKLOAD_OPERATIONS.includes(input.operationType)) {
      return {
        operationType: input.operationType,
        targetApplication: input.targetApplication,
        infrastructureArchitecture: input.infrastructureArchitecture,
        cloudRunIsolation: validatedScope?.cloudRunIsolation,
        databaseIsolation: validatedScope?.databaseIsolation,
        architectureClassification: validatedScope?.architectureClassification,
        classification: 'BLOCKED_EXECUTION',
        allowed: false,
        requiresGitHubWorkflow: false,
        requiresCloudBuildTrigger: false,
        requiresHumanApproval: true,
        executionTier: 'blocked',
        approvalPolicy: {
          requiresPiam: true,
          requiresGitHubEnvironmentApproval: true,
          requiredGitHubEnvironment: resolveProtectedGitHubEnvironment(input.environment),
          requiresCloudBuildHumanApproval: true,
          requiredCloudBuildTrigger: null,
          minimumReviewers: 1,
          preventSelfReview: true,
          requiresSeparateDestructiveToken: Boolean(input.destructive)
        },
        curriculumServerProtected: true,
        blockCode: 'CURRICULUM_SERVER_INDEPENDENT_SCALING_VIOLATION',
        rationale:
          'Curriculum Server is an independently scaled central control plane. School-instance onboarding, tenant workload scaling, and school provisioning must target Curriculum Flow and must never mutate or expand Curriculum Server.'
      };
    }

    if (!isExplicitCentralExpansion && !isCentralPrivilegedGovernance) {
      return {
        operationType: input.operationType,
        targetApplication: input.targetApplication,
        infrastructureArchitecture: input.infrastructureArchitecture,
        cloudRunIsolation: validatedScope?.cloudRunIsolation,
        databaseIsolation: validatedScope?.databaseIsolation,
        architectureClassification: validatedScope?.architectureClassification,
        classification: 'BLOCKED_EXECUTION',
        allowed: false,
        requiresGitHubWorkflow: false,
        requiresCloudBuildTrigger: false,
        requiresHumanApproval: true,
        executionTier: 'blocked',
        approvalPolicy: {
          requiresPiam: true,
          requiresGitHubEnvironmentApproval: true,
          requiredGitHubEnvironment: resolveProtectedGitHubEnvironment(input.environment),
          requiresCloudBuildHumanApproval: true,
          requiredCloudBuildTrigger: null,
          minimumReviewers: 1,
          preventSelfReview: true,
          requiresSeparateDestructiveToken: Boolean(input.destructive)
        },
        curriculumServerProtected: true,
        blockCode: 'CURRICULUM_SERVER_INDEPENDENT_SCALING_VIOLATION',
        rationale:
          `Operation '${input.operationType}' is not permitted to target 'curriculum_server'. Only explicit platform-wide central_curriculum_server_expansion or governed control-plane changes are allowed.`
      };
    }
  }

  // Also guard central_curriculum_server_expansion from being hijacked with a school/tenant context
  if (input.operationType === 'central_curriculum_server_expansion' && hasSchoolContext) {
    return {
      operationType: input.operationType,
      targetApplication: input.targetApplication,
      infrastructureArchitecture: input.infrastructureArchitecture,
      cloudRunIsolation: validatedScope?.cloudRunIsolation,
      databaseIsolation: validatedScope?.databaseIsolation,
      architectureClassification: validatedScope?.architectureClassification,
      classification: 'BLOCKED_EXECUTION',
      allowed: false,
      requiresGitHubWorkflow: false,
      requiresCloudBuildTrigger: false,
      requiresHumanApproval: true,
      executionTier: 'blocked',
      approvalPolicy: {
        requiresPiam: true,
        requiresGitHubEnvironmentApproval: true,
        requiredGitHubEnvironment: resolveProtectedGitHubEnvironment(input.environment),
        requiresCloudBuildHumanApproval: true,
        requiredCloudBuildTrigger: null,
        minimumReviewers: 1,
        preventSelfReview: true,
        requiresSeparateDestructiveToken: false
      },
      curriculumServerProtected: true,
      blockCode: 'CURRICULUM_SERVER_INDEPENDENT_SCALING_VIOLATION',
      rationale:
        'central_curriculum_server_expansion must be driven solely by central control-plane load metrics and must not be bound to a tenantId or schoolId.'
    };
  }

  // 2. Determine Path B (Cloud Build governed — Migration 059 DB alias GITHUB_GOVERNED_EXECUTION)
  const isDestructive =
    DESTRUCTIVE_TIER_C_OPERATIONS.includes(input.operationType) || Boolean(input.destructive);
  const isStandalone =
    STANDALONE_HUMAN_APPROVAL_OPERATIONS.includes(input.operationType) ||
    Boolean(validatedScope?.isStandalone) ||
    Boolean(input.requiresNewGcpProject) ||
    Boolean(input.requiresBillingAssociation);
  const isPrivilegedControlPlane =
    input.operationType === 'privileged_iam_or_wif_modification' ||
    input.operationType === 'privileged_infrastructure_script_apply' ||
    input.operationType === 'privileged_payment_provider_onboarding' ||
    input.operationType === 'central_curriculum_server_expansion' ||
    Boolean(input.modifiesPrivilegedIamOrWif);
  // Shared-platform infrastructure operations, including privileged control-plane
  // provisioning, run automatically through the governed Cloud Build path. The
  // standalone school-instance and destructive tiers remain explicit approval gates.
  const isSharedAutomatedCloudBuild =
    !isDestructive &&
    !isStandalone &&
    (SHARED_AUTOMATED_CLOUD_BUILD_OPERATIONS.includes(input.operationType) ||
      isPrivilegedControlPlane);

  const isPathBOperation =
    GITHUB_GOVERNED_OPERATIONS.includes(input.operationType) ||
    isDestructive ||
    isStandalone ||
    isPrivilegedControlPlane;

  if (isPathBOperation) {
    const githubEnv = resolveProtectedGitHubEnvironment(input.environment);
    const executionTier: 'shared_automated' | 'standalone_human_approved' | 'privileged_human_approved' | 'destructive_tier_c' =
      isDestructive
        ? 'destructive_tier_c'
        : isSharedAutomatedCloudBuild
          ? 'shared_automated'
          : isStandalone
            ? 'standalone_human_approved'
            : 'privileged_human_approved';
    const requiresHumanApproval = executionTier !== 'shared_automated';
    const triggerName = resolveCloudBuildTriggerName(executionTier);

    return {
      operationType: input.operationType,
      targetApplication: input.targetApplication,
      infrastructureArchitecture: input.infrastructureArchitecture,
      cloudRunIsolation: validatedScope?.cloudRunIsolation,
      databaseIsolation: validatedScope?.databaseIsolation,
      architectureClassification: validatedScope?.architectureClassification,
      // Preserves Migration 059 CHECK constraint alias while authoritative execution is Cloud Build.
      classification: 'GITHUB_GOVERNED_EXECUTION',
      allowed: true,
      requiresGitHubWorkflow: false,
      requiresCloudBuildTrigger: true,
      requiresHumanApproval,
      executionTier,
      approvalPolicy: {
        requiresPiam: true,
        requiresGitHubEnvironmentApproval: false,
        requiredGitHubEnvironment: requiresHumanApproval ? githubEnv : null,
        requiresCloudBuildHumanApproval: requiresHumanApproval,
        requiredCloudBuildTrigger: triggerName,
        minimumReviewers: requiresHumanApproval ? 1 : 0,
        preventSelfReview: requiresHumanApproval,
        requiresSeparateDestructiveToken: isDestructive
      },
      curriculumServerProtected: true,
      rationale: requiresHumanApproval
        ? `Operation '${input.operationType}' (${executionTier}) executes via approval-protected Google Cloud Build trigger '${triggerName}' with independent PIAM and human approval bound to an immutable contractHash.`
        : `Operation '${input.operationType}' (${executionTier}) executes via automated governed Google Cloud Build trigger '${triggerName}' after authenticated PIAM authorization and all required gates (no routine human approval).`
    };
  }

  // 3. Path A (DIRECT_SHARED_EXECUTION) — fast, repeatable shared infrastructure path
  if (DIRECT_SHARED_OPERATIONS.includes(input.operationType)) {
    return {
      operationType: input.operationType,
      targetApplication: input.targetApplication,
      infrastructureArchitecture: input.infrastructureArchitecture,
      cloudRunIsolation: validatedScope?.cloudRunIsolation ?? 'shared',
      databaseIsolation: validatedScope?.databaseIsolation ?? 'central_supabase',
      architectureClassification: validatedScope?.architectureClassification ?? 'shared_platform',
      classification: 'DIRECT_SHARED_EXECUTION',
      allowed: true,
      requiresGitHubWorkflow: false,
      requiresCloudBuildTrigger: false,
      requiresHumanApproval: false,
      executionTier: 'shared_automated',
      approvalPolicy: {
        requiresPiam: false,
        requiresGitHubEnvironmentApproval: false,
        requiredGitHubEnvironment: null,
        requiresCloudBuildHumanApproval: false,
        requiredCloudBuildTrigger: null,
        minimumReviewers: 0,
        preventSelfReview: false,
        requiresSeparateDestructiveToken: false
      },
      curriculumServerProtected: true,
      rationale:
        `Operation '${input.operationType}' executes via Path A (DIRECT_SHARED_EXECUTION) within approved shared GCP infrastructure (shared Cloud Run + central Supabase) without GitHub Actions dispatch, new GCP project creation, or routine human approval.`
    };
  }

  // Fail closed for any unknown/unrecognized operation
  return {
    operationType: input.operationType,
    targetApplication: input.targetApplication,
    infrastructureArchitecture: input.infrastructureArchitecture,
    cloudRunIsolation: validatedScope?.cloudRunIsolation,
    databaseIsolation: validatedScope?.databaseIsolation,
    architectureClassification: validatedScope?.architectureClassification,
    classification: 'BLOCKED_EXECUTION',
    allowed: false,
    requiresGitHubWorkflow: false,
    requiresCloudBuildTrigger: false,
    requiresHumanApproval: true,
    executionTier: 'blocked',
    approvalPolicy: {
      requiresPiam: true,
      requiresGitHubEnvironmentApproval: false,
      requiredGitHubEnvironment: resolveProtectedGitHubEnvironment(input.environment),
      requiresCloudBuildHumanApproval: true,
      requiredCloudBuildTrigger: null,
      minimumReviewers: 1,
      preventSelfReview: true,
      requiresSeparateDestructiveToken: false
    },
    curriculumServerProtected: true,
    blockCode: 'UNKNOWN_OPERATION_BLOCKED',
    rationale: `Operation '${String(input.operationType)}' is not recognized in CS-IIME policy and is blocked fail-closed.`
  };
}

export type CsIimeExecutionContractHashInput = Omit<CsIimeExecutionContract, 'contractHash'>;

/**
 * Computes the canonical SHA-256 contractHash bound across CS-IIME, PIAM, and Google Cloud Build.
 * Explicitly includes validated isolation fields whenever present so any change in
 * Cloud Run or database isolation changes the immutable contractHash.
 */
export function computeExecutionContractHash(contract: CsIimeExecutionContractHashInput): string {
  const payload: CsIimeExecutionContractHashInput = {
    contractId: contract.contractId,
    contractVersion: contract.contractVersion,
    planId: contract.planId,
    planVersion: contract.planVersion,
    planHash: contract.planHash,
    operationType: contract.operationType,
    executionClassification: contract.executionClassification,
    targetApplication: contract.targetApplication,
    infrastructureArchitecture: contract.infrastructureArchitecture,
    ...(contract.cloudRunIsolation !== undefined ? { cloudRunIsolation: contract.cloudRunIsolation } : {}),
    ...(contract.databaseIsolation !== undefined ? { databaseIsolation: contract.databaseIsolation } : {}),
    ...(contract.databaseProvider !== undefined ? { databaseProvider: contract.databaseProvider } : {}),
    ...(contract.architectureClassification !== undefined ? { architectureClassification: contract.architectureClassification } : {}),
    targetProjectId: contract.targetProjectId,
    targetProjectOwnership: contract.targetProjectOwnership,
    region: contract.region,
    environment: contract.environment,
    tenantId: contract.tenantId,
    schoolId: contract.schoolId,
    applicationInstanceId: contract.applicationInstanceId,
    migrationPlanHash: contract.migrationPlanHash,
    scriptManifestHash: contract.scriptManifestHash,
    scriptChecksums: contract.scriptChecksums,
    containerImageDigests: contract.containerImageDigests,
    estimatedMonthlyCostImpactNgn: contract.estimatedMonthlyCostImpactNgn,
    approvalPolicy: contract.approvalPolicy,
    approvalExpiry: contract.approvalExpiry,
    executionDeadline: contract.executionDeadline,
    rollbackOrRecoveryStrategy: contract.rollbackOrRecoveryStrategy,
    idempotencyKey: contract.idempotencyKey,
    issuedBy: contract.issuedBy,
    issuedAt: contract.issuedAt,
    immutable: contract.immutable
  };
  return createHash('sha256').update(canonicalStableStringify(payload), 'utf8').digest('hex');
}

export function verifyExecutionContractIntegrity(contract: CsIimeExecutionContract): boolean {
  if (!contract || !contract.immutable || !SHA256_HEX_PATTERN.test(contract.contractHash || '')) {
    return false;
  }
  const expected = computeExecutionContractHash(contract);
  return expected === contract.contractHash;
}

export function assertContractReadyForExecution(
  contract: CsIimeExecutionContract,
  nowMs: number = Date.now()
): void {
  if (!contract.immutable) {
    throw new CsIimePolicyError(
      'CONTRACT_NOT_IMMUTABLE',
      `Execution contract '${contract.contractId}' is not marked immutable and cannot be executed.`,
      403
    );
  }
  if (!verifyExecutionContractIntegrity(contract)) {
    throw new CsIimePolicyError(
      'CONTRACT_HASH_MISMATCH',
      `Execution contract '${contract.contractId}' failed SHA-256 integrity verification (contractHash mismatch or tampered payload).`,
      403
    );
  }
  const approvalExpiryMs = Date.parse(contract.approvalExpiry);
  if (!Number.isFinite(approvalExpiryMs) || approvalExpiryMs <= nowMs) {
    throw new CsIimePolicyError(
      'CONTRACT_APPROVAL_EXPIRED',
      `Execution contract '${contract.contractId}' approval window expired at ${contract.approvalExpiry}.`,
      403
    );
  }
  const executionDeadlineMs = Date.parse(contract.executionDeadline);
  if (!Number.isFinite(executionDeadlineMs) || executionDeadlineMs <= nowMs) {
    throw new CsIimePolicyError(
      'CONTRACT_EXECUTION_DEADLINE_EXPIRED',
      `Execution contract '${contract.contractId}' execution deadline expired at ${contract.executionDeadline}.`,
      403
    );
  }
}

export interface BuildExecutionContractInput {
  readonly contractId?: string;
  readonly contractVersion?: number;
  readonly planId: string;
  readonly planVersion?: number;
  readonly planHash: string;
  readonly operationType: CsIimeGovernedOperationType;
  readonly targetApplication: CsIimeTargetApplication;
  readonly infrastructureArchitecture: CsIimeInfrastructureArchitecture;
  readonly cloudRunIsolation?: CloudRunIsolation | null;
  readonly databaseIsolation?: DatabaseIsolation | null;
  readonly standaloneSchoolProvisioning?: boolean;
  readonly targetProjectId: string;
  readonly targetProjectOwnership: CsIimeProjectOwnershipScope;
  readonly region: string;
  readonly environment: 'ci' | 'staging' | 'production' | 'local';
  readonly tenantId?: string | null;
  readonly schoolId?: string | null;
  readonly applicationInstanceId?: string | null;
  readonly migrationPlanHash?: string | null;
  readonly scriptManifestHash?: string | null;
  readonly scriptChecksums?: Record<string, string>;
  readonly containerImageDigests?: Record<string, string>;
  readonly estimatedMonthlyCostImpactNgn?: number;
  readonly approvalTtlMinutes?: number;
  readonly executionTtlMinutes?: number;
  readonly approvalExpiry?: string;
  readonly executionDeadline?: string;
  readonly rollbackOrRecoveryStrategy: string;
  readonly idempotencyKey?: string;
  readonly issuedBy: string;
  readonly destructive?: boolean;
  readonly requiresNewGcpProject?: boolean;
  readonly requiresBillingAssociation?: boolean;
  readonly modifiesPrivilegedIamOrWif?: boolean;
}

/**
 * Classifies the operation, validates immutable digests/checksums/deadlines, builds
 * an immutable SHA-256 hashed execution contract, and persists it to the CS-IIME ledger.
 */
export async function buildImmutableExecutionContract(
  input: BuildExecutionContractInput,
  ledger: CsIimeLedgerStore,
  principal?: VerifiedTenantPrincipal
): Promise<{ contract: CsIimeExecutionContract; decision: CsIimePolicyDecision }> {
  if (!input.planId?.trim() || !input.planHash?.trim() || !input.targetProjectId?.trim() || !input.issuedBy?.trim()) {
    throw new CsIimePolicyError(
      'INVALID_POLICY_INPUT',
      'planId, planHash, targetProjectId, and issuedBy are required to build an execution contract.',
      400
    );
  }
  if (!input.rollbackOrRecoveryStrategy?.trim()) {
    throw new CsIimePolicyError(
      'INVALID_POLICY_INPUT',
      'rollbackOrRecoveryStrategy is required for every CS-IIME execution contract.',
      400
    );
  }

  const decision = classifyExecutionOperation({
    operationType: input.operationType,
    targetApplication: input.targetApplication,
    infrastructureArchitecture: input.infrastructureArchitecture,
    cloudRunIsolation: input.cloudRunIsolation ?? null,
    databaseIsolation: input.databaseIsolation ?? null,
    standaloneSchoolProvisioning: input.standaloneSchoolProvisioning,
    environment: input.environment,
    tenantId: input.tenantId ?? null,
    schoolId: input.schoolId ?? null,
    destructive: input.destructive,
    requiresNewGcpProject: input.requiresNewGcpProject,
    requiresBillingAssociation: input.requiresBillingAssociation,
    modifiesPrivilegedIamOrWif: input.modifiesPrivilegedIamOrWif
  });

  if (!decision.allowed || decision.classification === 'BLOCKED_EXECUTION' || decision.classification === 'MANUAL_RECOVERY_REQUIRED') {
    const code: CsIimePolicyErrorCode =
      decision.blockCode === 'CURRICULUM_SERVER_INDEPENDENT_SCALING_VIOLATION'
        ? 'CURRICULUM_SERVER_INDEPENDENT_SCALING_VIOLATION'
        : decision.blockCode === 'INVALID_ARCHITECTURE_COMBINATION'
          ? 'INVALID_ARCHITECTURE_COMBINATION'
          : decision.blockCode === 'ARCHITECTURE_ISOLATION_REQUIRED'
            ? 'ARCHITECTURE_ISOLATION_REQUIRED'
            : decision.blockCode === 'LEGACY_STANDALONE_FLAG_MISMATCH'
              ? 'LEGACY_STANDALONE_FLAG_MISMATCH'
              : 'EXECUTION_BLOCKED_BY_POLICY';
    throw new CsIimePolicyError(code, decision.rationale, 403, decision);
  }

  // Validate container image digests (immutable @sha256 only)
  const containerImageDigests: Record<string, string> = {};
  for (const [serviceName, imageRef] of Object.entries(input.containerImageDigests ?? {})) {
    assertValidImmutableImageDigest(imageRef);
    containerImageDigests[serviceName] = imageRef.trim();
  }

  // Validate script checksums (SHA-256 hex)
  const scriptChecksums: Record<string, string> = {};
  for (const [scriptId, checksum] of Object.entries(input.scriptChecksums ?? {})) {
    const trimmed = (checksum || '').trim().toLowerCase();
    if (!SHA256_HEX_PATTERN.test(trimmed)) {
      throw new CsIimePolicyError(
        'INVALID_SCRIPT_CHECKSUM',
        `Script '${scriptId}' checksum must be a valid 64-character lowercase SHA-256 hex digest.`,
        400
      );
    }
    scriptChecksums[scriptId] = trimmed;
  }

  const nowMs = Date.now();
  const issuedAt = new Date(nowMs).toISOString();
  const approvalExpiry = input.approvalExpiry
    ?? new Date(nowMs + Math.max(5, input.approvalTtlMinutes ?? 60) * 60_000).toISOString();
  const executionDeadline = input.executionDeadline
    ?? new Date(nowMs + Math.max(15, input.executionTtlMinutes ?? 120) * 60_000).toISOString();

  if (!Number.isFinite(Date.parse(approvalExpiry)) || Date.parse(approvalExpiry) <= nowMs) {
    throw new CsIimePolicyError(
      'INVALID_CONTRACT_DEADLINE',
      'approvalExpiry must be a valid future ISO timestamp.',
      400
    );
  }
  if (!Number.isFinite(Date.parse(executionDeadline)) || Date.parse(executionDeadline) < Date.parse(approvalExpiry)) {
    throw new CsIimePolicyError(
      'INVALID_CONTRACT_DEADLINE',
      'executionDeadline must be a valid ISO timestamp equal to or after approvalExpiry.',
      400
    );
  }

  const databaseProvider =
    decision.databaseIsolation === 'central_supabase'
      ? 'central_supabase_postgres'
      : decision.databaseIsolation === 'shared_cloudsql'
        ? 'shared_cloud_sql_allocation'
        : decision.databaseIsolation === 'dedicated_cloudsql'
          ? 'dedicated_cloud_sql_instance'
          : undefined;

  const contractId = input.contractId?.trim() || randomUUID();
  const base: CsIimeExecutionContractHashInput = {
    contractId,
    contractVersion: input.contractVersion ?? 1,
    planId: input.planId.trim(),
    planVersion: input.planVersion ?? 1,
    planHash: input.planHash.trim(),
    operationType: input.operationType,
    executionClassification: decision.classification,
    targetApplication: input.targetApplication,
    infrastructureArchitecture: input.infrastructureArchitecture,
    ...(decision.cloudRunIsolation ? { cloudRunIsolation: decision.cloudRunIsolation } : {}),
    ...(decision.databaseIsolation ? { databaseIsolation: decision.databaseIsolation } : {}),
    ...(databaseProvider ? { databaseProvider } : {}),
    ...(decision.architectureClassification ? { architectureClassification: decision.architectureClassification } : {}),
    targetProjectId: input.targetProjectId.trim(),
    targetProjectOwnership: input.targetProjectOwnership,
    region: (input.region || 'europe-west1').trim(),
    environment: input.environment,
    tenantId: input.tenantId?.trim() || null,
    schoolId: input.schoolId?.trim() || null,
    applicationInstanceId: input.applicationInstanceId?.trim() || null,
    migrationPlanHash: input.migrationPlanHash?.trim() || null,
    scriptManifestHash: input.scriptManifestHash?.trim() || null,
    scriptChecksums,
    containerImageDigests,
    estimatedMonthlyCostImpactNgn: Math.max(0, Number(input.estimatedMonthlyCostImpactNgn ?? 0)),
    approvalPolicy: decision.approvalPolicy,
    approvalExpiry,
    executionDeadline,
    rollbackOrRecoveryStrategy: input.rollbackOrRecoveryStrategy.trim(),
    idempotencyKey: input.idempotencyKey?.trim() || `${input.planId.trim()}:${input.operationType}:${contractId}`,
    issuedBy: input.issuedBy.trim(),
    issuedAt,
    immutable: true
  };

  const contractHash = computeExecutionContractHash(base);
  const contract: CsIimeExecutionContract = Object.freeze({
    ...base,
    contractHash
  });

  const saved = await ledger.saveExecutionContract(contract, principal);
  await ledger.appendAuditEvent({
    tenantId: saved.tenantId,
    targetProjectId: saved.targetProjectId,
    requestedBy: saved.issuedBy,
    authorizedBy: saved.issuedBy,
    executionIdentity: 'platform-admin-operator',
    action: 'execution_contract.issued',
    resourceIdentifier: saved.contractId,
    verificationOutcome: 'passed',
    outcome: 'succeeded',
    details: {
      contractId: saved.contractId,
      contractHash: saved.contractHash,
      operationType: saved.operationType,
      executionClassification: saved.executionClassification,
      executionTier: decision.executionTier,
      cloudRunIsolation: saved.cloudRunIsolation ?? null,
      databaseIsolation: saved.databaseIsolation ?? null,
      architectureClassification: saved.architectureClassification ?? null,
      targetApplication: saved.targetApplication,
      requiresCloudBuildTrigger: Boolean(decision.requiresCloudBuildTrigger),
      requiresCloudBuildHumanApproval: Boolean(decision.approvalPolicy.requiresCloudBuildHumanApproval),
      requiresGitHubWorkflow: false
    }
  }, principal);

  return { contract: saved, decision };
}
