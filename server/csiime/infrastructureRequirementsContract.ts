/**
 * WP-E: Central Infrastructure Requirements Contract
 *
 * Establishes a single machine-readable declaration contract enabling all 11 Curriculum Server
 * subsystems to declare infrastructure requirements to CS-IIME without ever directly provisioning
 * or mutating Google Cloud resources.
 *
 * CS-IIME remains the sole central infrastructure execution authority.
 *
 * Supported Subsystems (11):
 *  - curriculum_server
 *  - curriculum_flow
 *  - unified_backend
 *  - provisioning_agent
 *  - cs_tame
 *  - database_management
 *  - feature_intelligence_engine
 *  - application_template_engine
 *  - messaging_services
 *  - payment_services
 *  - storage_services
 */

import { createHash } from 'node:crypto';
import {
  CSIIME_14_CAPABILITY_SPECS,
  getCsIimeCapabilitySpec,
  type CsIimeCapabilityId
} from './infrastructureExecutionReadiness';
import {
  evaluateFeatureCompatibility,
  type FeatureCompatibilityEvaluationRequest
} from '../features/featureIntelligenceCompatibilityEngine';

export const AUTHORIZED_REQUESTING_SUBSYSTEMS = [
  'curriculum_server',
  'curriculum_flow',
  'unified_backend',
  'provisioning_agent',
  'cs_tame',
  'database_management',
  'feature_intelligence_engine',
  'application_template_engine',
  'messaging_services',
  'payment_services',
  'storage_services'
] as const;

export type RequestingSubsystemId = (typeof AUTHORIZED_REQUESTING_SUBSYSTEMS)[number];

export type DeclarationLifecycleState =
  | 'DECLARED'
  | 'VALIDATED'
  | 'PLANNED_FOR_CSIIME'
  | 'AWAITING_PIAM_APPROVAL'
  | 'BLOCKED_BY_BILLING'
  | 'VERIFIED_ACTIVE'
  | 'DECOMMISSION_AUTHORIZED'
  | 'RETIRED';

/**
 * Standard machine-readable infrastructure requirement declaration containing all 13
 * mandatory specification sections.
 */
export interface InfrastructureRequirementsDeclaration {
  /** Unique declaration identifier within a plan bundle. */
  readonly declarationId: string;
  /** 1. Requesting subsystem (must be one of the 11 authorized subsystems). */
  readonly requestingSubsystem: RequestingSubsystemId;
  /** 2. Target application or tenant boundary. */
  readonly target: {
    readonly projectId: string;
    readonly applicationId?: string;
    readonly tenantId?: string;
    readonly applicationInstanceId?: string;
  };
  /** 3. Required resource mapped to one of the 14 canonical CS-IIME capabilities. */
  readonly requiredResource: {
    readonly capabilityId: CsIimeCapabilityId;
    readonly resourceType: string;
    readonly resourceName: string;
  };
  /** 4. Declarative resource configuration (no live secrets). */
  readonly resourceConfiguration: Readonly<Record<string, unknown>>;
  /** 5. Required GCP region (e.g. europe-west1). */
  readonly requiredRegion: string;
  /** 6. Upstream declarationIds that must be VERIFIED before this resource executes. */
  readonly dependencies: readonly string[];
  /** 7. Security requirements. */
  readonly securityRequirements: {
    readonly encryptionAtRestRequired: boolean;
    readonly tlsInTransitRequired: boolean;
    readonly publicAccessForbidden: boolean;
    readonly secretReferencesOnly: boolean;
  };
  /** 8. IAM requirements (least-privilege runtime & deployer identities). */
  readonly iamRequirements: {
    readonly runtimePrincipal: string;
    readonly requiredRoles: readonly string[];
    readonly resourceScope: string;
  };
  /** 9. Data isolation requirements. */
  readonly dataIsolationRequirements: {
    readonly isolationModel: 'shared_rls_tenant_instance' | 'dedicated_database' | 'dedicated_project' | 'control_plane_only';
    readonly rlsEnforced: boolean;
    readonly applicationInstanceScoped: boolean;
  };
  /** 10. Capacity requirements (aligned with CS-PROD-09 global connection budget). */
  readonly capacityRequirements: {
    readonly maxInstances?: number;
    readonly maxDbConnections?: number;
    readonly storageQuotaGb?: number;
    readonly concurrencyPerInstance?: number;
  };
  /** 11. Cost-related parameters (estimation/governance metadata; never executes billing). */
  readonly costParameters: {
    readonly costCenter: string;
    readonly billingAccountRequired: boolean;
    readonly estimatedMonthlyBudgetTier: 'free_tier' | 'low' | 'standard' | 'enterprise';
    readonly scaleToZeroSupported: boolean;
  };
  /** 12. Independent post-execution verification criteria. */
  readonly verificationCriteria: readonly string[];
  /** 13. Lifecycle requirements. */
  readonly lifecycleRequirements: {
    readonly retentionPolicy: 'persistent' | 'ephemeral_environment' | 'backup_before_delete';
    readonly deletionRequiresExplicitPiam: boolean;
    readonly driftCheckCadenceHours: number;
  };
  /** Optional CS-PROD-11 feature compatibility request to validate prior to planning. */
  readonly compatibilityCheck?: FeatureCompatibilityEvaluationRequest;
}

const APPROVED_REGIONS = new Set(['europe-west1', 'europe-west2', 'europe-west4', 'global']);
const FORBIDDEN_ROLES = new Set(['roles/owner', 'roles/editor', 'roles/iam.securityAdmin']);
const SUBSYSTEM_SET = new Set<string>(AUTHORIZED_REQUESTING_SUBSYSTEMS);

export interface DeclarationValidationResult {
  readonly declarationId: string;
  readonly valid: boolean;
  readonly errors: string[];
}

export function validateInfrastructureDeclaration(
  decl: InfrastructureRequirementsDeclaration
): DeclarationValidationResult {
  const errors: string[] = [];

  if (!decl.declarationId?.trim()) errors.push('declarationId is required.');
  if (!SUBSYSTEM_SET.has(decl.requestingSubsystem)) {
    errors.push(`Unauthorized requestingSubsystem '${String(decl.requestingSubsystem)}'.`);
  }
  if (!decl.target?.projectId?.trim()) errors.push('target.projectId is required.');
  if (!decl.requiredResource?.capabilityId || !CSIIME_14_CAPABILITY_SPECS.some(s => s.capabilityId === decl.requiredResource.capabilityId)) {
    errors.push(`Unsupported requiredResource.capabilityId '${String(decl.requiredResource?.capabilityId)}'.`);
  }
  if (!decl.requiredResource?.resourceName?.trim()) errors.push('requiredResource.resourceName is required.');
  if (!decl.resourceConfiguration || typeof decl.resourceConfiguration !== 'object') {
    errors.push('resourceConfiguration object is required.');
  }
  // Reject raw secrets inside declarative resourceConfiguration
  for (const key of Object.keys(decl.resourceConfiguration || {})) {
    if (/(password|secret_value|private_key|refresh_token|api_key_raw)/i.test(key)) {
      errors.push(`resourceConfiguration must NOT contain raw secret key '${key}'; use Secret Manager references only.`);
    }
  }
  if (!APPROVED_REGIONS.has(decl.requiredRegion)) {
    errors.push(`requiredRegion '${decl.requiredRegion}' is outside approved governance regions (${Array.from(APPROVED_REGIONS).join(', ')}).`);
  }
  if (!decl.securityRequirements?.encryptionAtRestRequired || !decl.securityRequirements?.tlsInTransitRequired) {
    errors.push('securityRequirements must require both encryptionAtRestRequired and tlsInTransitRequired.');
  }
  if (!decl.iamRequirements?.runtimePrincipal?.trim() || !decl.iamRequirements?.resourceScope?.trim()) {
    errors.push('iamRequirements.runtimePrincipal and resourceScope are required.');
  }
  for (const role of decl.iamRequirements?.requiredRoles || []) {
    if (FORBIDDEN_ROLES.has(role)) {
      errors.push(`Forbidden broad IAM role '${role}' rejected in iamRequirements.`);
    }
  }
  if (!decl.dataIsolationRequirements?.isolationModel) {
    errors.push('dataIsolationRequirements.isolationModel is required.');
  }
  if (!decl.costParameters?.costCenter?.trim()) {
    errors.push('costParameters.costCenter is required.');
  }
  if (!Array.isArray(decl.verificationCriteria) || decl.verificationCriteria.length === 0) {
    errors.push('At least one independent verification criterion is required.');
  }
  if (!decl.lifecycleRequirements || decl.lifecycleRequirements.driftCheckCadenceHours <= 0) {
    errors.push('lifecycleRequirements with positive driftCheckCadenceHours is required.');
  }

  return {
    declarationId: decl.declarationId || '(unnamed)',
    valid: errors.length === 0,
    errors
  };
}

/**
 * Guard preventing individual application subsystems from attempting direct GCP
 * provisioning calls outside CS-IIME.
 */
export function assertSubsystemUsesCsIimeAuthority(params: {
  readonly requestingSubsystem: RequestingSubsystemId;
  readonly executionAuthority: string;
}): void {
  if (params.executionAuthority !== 'CS-IIME') {
    throw new Error(
      `DIRECT_GCP_PROVISIONING_FORBIDDEN: Subsystem '${params.requestingSubsystem}' must submit InfrastructureRequirementsDeclaration to CS-IIME instead of invoking '${params.executionAuthority}' directly.`
    );
  }
}

export interface CsIimePlannedStepFromContract {
  readonly order: number;
  readonly declarationId: string;
  readonly requestingSubsystem: RequestingSubsystemId;
  readonly capabilityId: CsIimeCapabilityId;
  readonly operationName: string;
  readonly resourceName: string;
  readonly region: string;
  readonly requiresHumanPiam: boolean;
  readonly verificationCriteria: readonly string[];
  readonly lifecycleState: DeclarationLifecycleState;
}

export interface CentralRequirementsPlanResult {
  readonly valid: boolean;
  readonly executionAuthority: 'CS-IIME';
  readonly gcpExecutionPerformed: false;
  readonly planHash: string;
  readonly orderedSteps: readonly CsIimePlannedStepFromContract[];
  readonly requiresHumanPiamDeclarations: readonly string[];
  readonly validationErrors: readonly string[];
  readonly circularDependencies: readonly string[][];
  readonly compatibilityBlockingReasons: readonly string[];
}

export class CentralInfrastructureRequirementsCoordinator {
  private readonly lifecycleByDeclarationId = new Map<string, DeclarationLifecycleState>();

  /**
   * Validates declarations, resolves dependency DAG with cycle detection, runs optional
   * CS-PROD-11 compatibility checks, determines PIAM approval gates, and compiles a
   * deterministic CS-IIME execution plan without executing any GCP calls.
   */
  public compileRequirementsPlan(
    declarations: readonly InfrastructureRequirementsDeclaration[]
  ): CentralRequirementsPlanResult {
    const validationErrors: string[] = [];
    const circularDependencies: string[][] = [];
    const compatibilityBlockingReasons: string[] = [];
    const byId = new Map<string, InfrastructureRequirementsDeclaration>();

    for (const d of declarations) {
      const check = validateInfrastructureDeclaration(d);
      if (!check.valid) {
        validationErrors.push(...check.errors.map(e => `[${check.declarationId}] ${e}`));
      }
      if (d.declarationId) {
        if (byId.has(d.declarationId)) {
          validationErrors.push(`Duplicate declarationId '${d.declarationId}'.`);
        }
        byId.set(d.declarationId, d);
        this.lifecycleByDeclarationId.set(d.declarationId, 'DECLARED');
      }
      if (d.compatibilityCheck) {
        const compat = evaluateFeatureCompatibility(d.compatibilityCheck);
        if (!compat.provisionable) {
          compatibilityBlockingReasons.push(
            `[${d.declarationId}] Compatibility check failed (${compat.overallStatus}): ${compat.blockingReasons.join('; ')}`
          );
        }
      }
    }

    // Topological sort & cycle detection over dependencies
    const visited = new Set<string>();
    const active: string[] = [];
    const orderedIds: string[] = [];

    const visit = (id: string) => {
      const idx = active.indexOf(id);
      if (idx !== -1) {
        const cycle = [...active.slice(idx), id];
        circularDependencies.push(cycle);
        validationErrors.push(`Circular infrastructure requirement dependency: ${cycle.join(' -> ')}.`);
        return;
      }
      if (visited.has(id)) return;
      const decl = byId.get(id);
      if (!decl) return;

      active.push(id);
      for (const depId of decl.dependencies) {
        if (!byId.has(depId)) {
          validationErrors.push(`[${id}] Unknown dependency declarationId '${depId}'.`);
          continue;
        }
        visit(depId);
      }
      active.pop();
      visited.add(id);
      orderedIds.push(id);
    };

    for (const d of declarations) {
      if (d.declarationId) visit(d.declarationId);
    }

    const valid =
      validationErrors.length === 0 &&
      circularDependencies.length === 0 &&
      compatibilityBlockingReasons.length === 0;

    const requiresHumanPiamDeclarations: string[] = [];
    const orderedSteps: CsIimePlannedStepFromContract[] = orderedIds.map((id, idx) => {
      const d = byId.get(id)!;
      const spec = getCsIimeCapabilitySpec(d.requiredResource.capabilityId);
      const needsPiam = spec.requiresHumanPiam;
      if (needsPiam) requiresHumanPiamDeclarations.push(id);
      const nextState: DeclarationLifecycleState = !valid
        ? 'DECLARED'
        : needsPiam
        ? 'AWAITING_PIAM_APPROVAL'
        : 'PLANNED_FOR_CSIIME';
      this.lifecycleByDeclarationId.set(id, nextState);

      return {
        order: idx + 1,
        declarationId: id,
        requestingSubsystem: d.requestingSubsystem,
        capabilityId: d.requiredResource.capabilityId,
        operationName: spec.operationName,
        resourceName: d.requiredResource.resourceName,
        region: d.requiredRegion,
        requiresHumanPiam: needsPiam,
        verificationCriteria: [...new Set([...spec.verificationCriteria, ...d.verificationCriteria])],
        lifecycleState: nextState
      };
    });

    const planHash = createHash('sha256')
      .update(
        JSON.stringify({
          orderedSteps: orderedSteps.map(s => ({
            order: s.order,
            declarationId: s.declarationId,
            capabilityId: s.capabilityId,
            resourceName: s.resourceName,
            region: s.region
          }))
        })
      )
      .digest('hex');

    return {
      valid,
      executionAuthority: 'CS-IIME',
      gcpExecutionPerformed: false,
      planHash,
      orderedSteps,
      requiresHumanPiamDeclarations,
      validationErrors,
      circularDependencies,
      compatibilityBlockingReasons
    };
  }

  public getLifecycleState(declarationId: string): DeclarationLifecycleState | undefined {
    return this.lifecycleByDeclarationId.get(declarationId);
  }

  public transitionLifecycleState(
    declarationId: string,
    nextState: DeclarationLifecycleState
  ): void {
    if (!this.lifecycleByDeclarationId.has(declarationId)) {
      throw new Error(`Unknown declarationId '${declarationId}'.`);
    }
    this.lifecycleByDeclarationId.set(declarationId, nextState);
  }
}
