/**
 * Authoritative Internal Provisioning Orchestration Routes (`/api/v1/internal/provisioning/*`).
 *
 * Connects `buildAuthorizedOrchestrationPlan()` into the actual server-authorized
 * backend path consumed by Google Cloud Workflows (`deploy/workflows/school-provisioning-orchestrator.yaml`):
 *   - POST /api/v1/internal/provisioning/verify-gates
 *   - POST /api/v1/internal/provisioning/record-checkpoint
 *
 * Security invariants (Remediation B & C):
 *  - Strictly protected by `authorizationMiddleware.internalService` (Google OIDC identity
 *    token verification for `provisioning-orchestrator@curious-subject-477114-e4.iam.gserviceaccount.com`
 *    or authorized internal control-plane caller).
 *  - NEVER accepts raw caller-supplied job JSON or unverified authorization flags from the
 *    HTTP request body; all gate records, requesting principal claims, MFA assurance, and
 *    ownership/PIAM decisions are loaded from authoritative server-side control-plane records
 *    and verified fail-closed via `verifyAuthoritativeResourceOwnership` +
 *    `CsIimePiamGovernanceAdapter` + `buildAuthorizedOrchestrationPlan`.
 *  - Every gate evaluation and stage checkpoint records tamper-evident audit evidence in
 *    `CsIimeLedgerStore`.
 */

import { Router, type Request, type Response } from 'express';
import type { AuthorizationMiddleware } from '../authorization/middleware';
import type {
  CloudRunIsolation,
  DatabaseIsolation
} from '../../packages/shared-types/src/csiime';
import {
  buildAuthorizedOrchestrationPlan,
  JobOrchestrationContractError,
  type VerifiedGateOrchestrationInput,
  type VerifiedOrchestrationPiamDecision,
  type VerifiedOrchestrationPrincipal
} from './jobOrchestrationContracts';
import {
  InMemoryCsIimeLedgerStore,
  sha256Hex,
  type CsIimeLedgerStore
} from './ledgerRepository';
import {
  AUTHORITATIVE_PIAM_POLICY_VERSION,
  CsIimePiamGovernanceAdapter
} from './piamGovernanceBridge';
import {
  AUTHORITATIVE_SHARED_PLATFORM_PROJECT_ID,
  verifyAuthoritativeResourceOwnership,
  type AuthoritativeResourceMetadata
} from './resourceOwnershipVerifier';
import { SPECIALIST_JOB_CONTRACTS } from './specialistJobContracts';
import { createProductionPiamVerificationAdapter } from '../piamVerificationAdapter';

export interface StoredProvisioningOrchestrationRecord {
  readonly provisioningRequestId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly cloudRunIsolation: CloudRunIsolation;
  readonly databaseIsolation: DatabaseIsolation;
  readonly verifiedPrincipal: VerifiedOrchestrationPrincipal;
  readonly gates: {
    readonly provisioningRequestApproved: boolean;
    readonly commercialPaymentEligible: boolean;
    readonly cfiprePassed: boolean;
    readonly humanApprovalRecorded?: boolean;
    readonly piamApprovalId?: string | null;
    readonly humanApproverSubject?: string | null;
    readonly approvalExpiresAt?: string | null;
  };
  readonly gcpResourceMetadata?: AuthoritativeResourceMetadata | null;
  readonly projectFactorySpec?: VerifiedGateOrchestrationInput['projectFactorySpec'];
  readonly domainManagerSpec?: VerifiedGateOrchestrationInput['domainManagerSpec'];
  readonly sharedPlatformInfraSpec?: VerifiedGateOrchestrationInput['sharedPlatformInfraSpec'];
  readonly preVerifiedPiamDecision?: VerifiedOrchestrationPiamDecision | null;
}

export interface ProvisioningOrchestrationCheckpointRecord {
  readonly provisioningRequestId: string;
  readonly correlationId: string;
  readonly stage: 'GATE_VERIFICATION' | 'PROJECT_FACTORY' | 'INFRASTRUCTURE_DEPLOYER' | 'DOMAIN_MANAGER';
  readonly workload: string | null;
  readonly executionId: string | null;
  readonly status: 'LAUNCHED' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'TIMED_OUT' | 'BLOCKED';
  readonly reason: string | null;
  readonly recordedBy: string;
  readonly recordedAt: string;
}

export interface ProvisioningOrchestrationStore {
  getProvisioningRecord(provisioningRequestId: string): Promise<StoredProvisioningOrchestrationRecord | null>;
  saveCheckpoint(record: ProvisioningOrchestrationCheckpointRecord): Promise<void>;
  listCheckpoints(provisioningRequestId: string): Promise<readonly ProvisioningOrchestrationCheckpointRecord[]>;
}

export class InMemoryProvisioningOrchestrationStore implements ProvisioningOrchestrationStore {
  private readonly records = new Map<string, StoredProvisioningOrchestrationRecord>();
  private readonly checkpoints = new Map<string, ProvisioningOrchestrationCheckpointRecord[]>();

  registerRecord(record: StoredProvisioningOrchestrationRecord): void {
    this.records.set(record.provisioningRequestId, structuredClone(record));
  }

  async getProvisioningRecord(
    provisioningRequestId: string
  ): Promise<StoredProvisioningOrchestrationRecord | null> {
    const found = this.records.get(provisioningRequestId);
    return found ? structuredClone(found) : null;
  }

  async saveCheckpoint(record: ProvisioningOrchestrationCheckpointRecord): Promise<void> {
    const list = this.checkpoints.get(record.provisioningRequestId) ?? [];
    list.push(structuredClone(record));
    this.checkpoints.set(record.provisioningRequestId, list);
  }

  async listCheckpoints(
    provisioningRequestId: string
  ): Promise<readonly ProvisioningOrchestrationCheckpointRecord[]> {
    return (this.checkpoints.get(provisioningRequestId) ?? []).map((c) => structuredClone(c));
  }
}

export interface CreateInternalProvisioningOrchestrationRouterOptions {
  readonly authorizationMiddleware: Pick<AuthorizationMiddleware, 'internalService'>;
  readonly store: ProvisioningOrchestrationStore;
  readonly getLedger?: () => CsIimeLedgerStore | undefined;
  readonly piamGovernance?: CsIimePiamGovernanceAdapter;
  readonly nowMs?: () => number;
}

export function createInternalProvisioningOrchestrationRouter(
  options: CreateInternalProvisioningOrchestrationRouterOptions
): Router {
  const router = Router();
  const fallbackLedger = new InMemoryCsIimeLedgerStore();
  const getLedger = () => options.getLedger?.() ?? fallbackLedger;
  const piamGovernance =
    options.piamGovernance ??
    new CsIimePiamGovernanceAdapter({
      piamAdapter: createProductionPiamVerificationAdapter()
    });
  const nowMsFn = options.nowMs ?? (() => Date.now());

  router.use(options.authorizationMiddleware.internalService);

  /**
   * POST /api/v1/internal/provisioning/verify-gates
   *
   * Consumed by Cloud Workflows (`school-provisioning-orchestrator.yaml`).
   * Evaluates authoritative server-side gates, ownership, and PIAM authorization,
   * then invokes `buildAuthorizedOrchestrationPlan()` to emit workload-bound job payloads.
   */
  router.post('/verify-gates', async (req: Request, res: Response) => {
    const provisioningRequestId = String(req.body?.provisioningRequestId || '').trim();
    const tenantId = String(req.body?.tenantId || '').trim();
    const schoolId = String(req.body?.schoolId || '').trim();
    const correlationId = String(req.body?.correlationId || req.correlationId || '').trim();
    const callerIdentity =
      req.internalServiceIdentity?.email ||
      req.internalServiceIdentity?.actorId ||
      'unknown-internal-caller';

    if (!provisioningRequestId || !tenantId || !schoolId || !correlationId) {
      res.status(400).json({
        success: false,
        approved: false,
        code: 'INVALID_PROVISIONING_REQUEST',
        error: 'provisioningRequestId, tenantId, schoolId, and correlationId are required.'
      });
      return;
    }

    const ledger = getLedger();
    const record = await options.store.getProvisioningRecord(provisioningRequestId);
    if (!record) {
      await ledger.appendAuditEvent({
        executionId: provisioningRequestId,
        tenantId,
        targetProjectId: AUTHORITATIVE_SHARED_PLATFORM_PROJECT_ID,
        requestedBy: callerIdentity,
        executionIdentity: callerIdentity,
        action: 'INTERNAL_PROVISIONING_VERIFY_GATES',
        verificationOutcome: 'failed',
        outcome: 'blocked',
        details: { correlationId, reason: 'PROVISIONING_RECORD_NOT_FOUND' }
      });
      res.status(404).json({
        success: false,
        approved: false,
        code: 'PROVISIONING_RECORD_NOT_FOUND',
        error: `Authoritative provisioning record '${provisioningRequestId}' was not found.`
      });
      return;
    }

    // Prevent cross-tenant request substitution
    if (record.tenantId !== tenantId || record.schoolId !== schoolId) {
      await ledger.appendAuditEvent({
        executionId: provisioningRequestId,
        tenantId,
        targetProjectId: AUTHORITATIVE_SHARED_PLATFORM_PROJECT_ID,
        requestedBy: callerIdentity,
        executionIdentity: callerIdentity,
        action: 'INTERNAL_PROVISIONING_VERIFY_GATES',
        verificationOutcome: 'failed',
        outcome: 'blocked',
        details: { correlationId, reason: 'TENANT_OR_SCHOOL_BINDING_MISMATCH' }
      });
      res.status(403).json({
        success: false,
        approved: false,
        code: 'TENANT_SCOPE_MISMATCH',
        error: 'Requested tenantId/schoolId does not match the authoritative server-side provisioning record.'
      });
      return;
    }

    try {
      const nowMs = nowMsFn();

      // Authoritative resource ownership verification for shared-platform or standalone targets
      const targetProjectId =
        record.projectFactorySpec?.targetProjectId ??
        record.sharedPlatformInfraSpec?.targetProjectId ??
        AUTHORITATIVE_SHARED_PLATFORM_PROJECT_ID;
      const targetResource =
        record.sharedPlatformInfraSpec?.targetResource ??
        record.projectFactorySpec?.targetProjectId ??
        record.domainManagerSpec?.domainName ??
        provisioningRequestId;

      const isStandaloneRequest =
        record.cloudRunIsolation === 'dedicated' ||
        record.databaseIsolation === 'dedicated_cloudsql' ||
        record.databaseIsolation === 'shared_cloudsql';

      const verifiedOwnership =
        record.gcpResourceMetadata || record.sharedPlatformInfraSpec
          ? await verifyAuthoritativeResourceOwnership(
              {
                targetProjectId,
                targetResource,
                declaredOwnershipScope: isStandaloneRequest ? 'tenant_dedicated' : 'shared_platform',
                declaredCloudRunIsolation: record.cloudRunIsolation,
                declaredDatabaseIsolation: record.databaseIsolation,
                declaredTenantId: record.tenantId,
                declaredSchoolId: record.schoolId,
                expectedWorkloadOwnership: isStandaloneRequest ? 'standalone_school' : 'shared_platform',
                gcpMetadata: record.gcpResourceMetadata ?? null,
                requireAuthoritativeEvidence: true
              },
              ledger
            )
          : null;

      // Obtain or evaluate authoritative PIAM decision (fail closed if unauthorized or PIAM unavailable)
      let piamDecision: VerifiedOrchestrationPiamDecision;
      if (record.preVerifiedPiamDecision) {
        piamDecision = record.preVerifiedPiamDecision;
      } else {
        const planHash = sha256Hex({
          provisioningRequestId,
          tenantId,
          schoolId,
          cloudRunIsolation: record.cloudRunIsolation,
          databaseIsolation: record.databaseIsolation,
          targetProjectId,
          targetResource
        });
        const evalResult = await piamGovernance.evaluateAuthorization({
          executionId: provisioningRequestId,
          principal: {
            userId: record.verifiedPrincipal.userId,
            role: record.verifiedPrincipal.role,
            status: record.verifiedPrincipal.status,
            authenticated: record.verifiedPrincipal.authenticated,
            mfaVerified: record.verifiedPrincipal.mfaVerified,
            grantedPermissions: record.verifiedPrincipal.grantedPermissions
          },
          serviceIdentity: isStandaloneRequest
            ? SPECIALIST_JOB_CONTRACTS['project-factory'].serviceAccount
            : SPECIALIST_JOB_CONTRACTS['infrastructure-deployer'].serviceAccount,
          action: 'gcp_infrastructure_mutation',
          requiredPermissions: ['platform.infrastructure.execute'],
          targetProjectId,
          targetResource,
          targetEnvironment: 'production',
          tenantId,
          schoolId,
          region: record.projectFactorySpec?.region ?? 'europe-west1',
          planHash,
          policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
          destructive: Boolean(record.sharedPlatformInfraSpec?.destructive),
          recoveryStrategy: record.sharedPlatformInfraSpec?.recoveryStrategy ?? null,
          cloudRunIsolation: record.cloudRunIsolation,
          databaseIsolation: record.databaseIsolation,
          ownershipScope: isStandaloneRequest ? 'tenant_dedicated' : 'shared_platform',
          sharedPlatformAutomationEligible: !isStandaloneRequest,
          standaloneSchoolProvisioning: isStandaloneRequest,
          privilegedIamModification: Boolean(record.sharedPlatformInfraSpec?.privilegedIamModification),
          requestedRoles: record.sharedPlatformInfraSpec?.requestedRoles,
          piamApprovalId: record.gates.piamApprovalId ?? null,
          approvalExpiresAt: record.gates.approvalExpiresAt ?? null,
          automatedAuthNonce: `orch_${provisioningRequestId}_${correlationId}`,
          nowMs
        });

        if (!evalResult.authorized || evalResult.authorizationMode === 'denied') {
          await ledger.appendAuditEvent({
            executionId: provisioningRequestId,
            tenantId,
            targetProjectId,
            requestedBy: record.verifiedPrincipal.userId,
            executionIdentity: callerIdentity,
            action: 'INTERNAL_PROVISIONING_VERIFY_GATES',
            verificationOutcome: 'failed',
            outcome: 'blocked',
            details: {
              correlationId,
              piamStatus: evalResult.status,
              reasons: evalResult.reasons
            }
          });
          res.status(403).json({
            success: false,
            approved: false,
            commercialPaymentEligible: record.gates.commercialPaymentEligible,
            cfiprePassed: record.gates.cfiprePassed,
            piamVerified: false,
            code: evalResult.status,
            error: evalResult.reasons.join(' | ') || 'PIAM authorization denied.'
          });
          return;
        }

        piamDecision = {
          decisionId: evalResult.decisionId,
          authorized: true,
          authorizationMode: evalResult.authorizationMode,
          evaluatedAt: evalResult.evaluatedAt,
          expiresAt:
            record.gates.approvalExpiresAt ?? new Date(nowMs + 300_000).toISOString(),
          policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
          planHash,
          evidenceReference: evalResult.piamEvidenceReference || `piam://${evalResult.decisionId}`,
          evidenceHash: evalResult.piamEvidenceHash || sha256Hex(evalResult),
          approvalId: evalResult.approvalId,
          approverIdentity:
            evalResult.approverIdentity ?? record.gates.humanApproverSubject ?? null
        };
      }

      const plan = buildAuthorizedOrchestrationPlan({
        provisioningRequestId,
        correlationId,
        tenantId,
        schoolId,
        verifiedPrincipal: record.verifiedPrincipal,
        piamDecision,
        verifiedOwnership,
        cloudRunIsolation: record.cloudRunIsolation,
        databaseIsolation: record.databaseIsolation,
        gates: {
          provisioningRequestApproved: record.gates.provisioningRequestApproved,
          commercialPaymentEligible: record.gates.commercialPaymentEligible,
          cfiprePassed: record.gates.cfiprePassed,
          piamVerified: piamDecision.authorized,
          piamApprovalId: piamDecision.approvalId ?? record.gates.piamApprovalId ?? null,
          humanApprovalRecorded: Boolean(record.gates.humanApprovalRecorded)
        },
        projectFactorySpec: record.projectFactorySpec ?? null,
        domainManagerSpec: record.domainManagerSpec ?? null,
        sharedPlatformInfraSpec: record.sharedPlatformInfraSpec ?? null,
        nowMs
      });

      const pfStage = plan.stages.find((s) => s.jobKind === 'project-factory');
      const infraStage = plan.stages.find((s) => s.jobKind === 'infrastructure-deployer');
      const dmStage = plan.stages.find((s) => s.jobKind === 'domain-manager');

      const getStagePayload = (stage: typeof pfStage) =>
        stage?.containerOverridesEnv.find((e) => e.name === stage.envVarName)?.value ?? '';

      await ledger.appendAuditEvent({
        executionId: provisioningRequestId,
        tenantId,
        targetProjectId,
        requestedBy: plan.principalUserId,
        authorizedBy: piamDecision.approverIdentity ?? piamDecision.decisionId,
        executionIdentity: callerIdentity,
        action: 'INTERNAL_PROVISIONING_VERIFY_GATES',
        verificationOutcome: 'passed',
        outcome: 'succeeded',
        details: {
          correlationId,
          architectureScope: plan.architecture.architectureClassification,
          authorizationMode: plan.authorizationMode,
          piamDecisionId: plan.piamDecisionId,
          stageCount: plan.stages.length,
          workloads: plan.stages.map((s) => s.jobName)
        }
      });

      res.status(200).json({
        success: true,
        approved: true,
        commercialPaymentEligible: record.gates.commercialPaymentEligible,
        cfiprePassed: record.gates.cfiprePassed,
        piamVerified: true,
        humanApprovalRecorded: Boolean(record.gates.humanApprovalRecorded),
        architectureScope: plan.architecture.architectureClassification,
        authorizationMode: plan.authorizationMode,
        piamDecisionId: plan.piamDecisionId,
        piamEvidenceHash: plan.piamEvidenceHash,
        correlationId: plan.correlationId,
        invokeInfrastructureDeployer: plan.invokeInfrastructureDeployer,
        projectFactoryRequestJson: getStagePayload(pfStage),
        infrastructureDeployerRequestJson: getStagePayload(infraStage),
        domainManagerRequestJson: getStagePayload(dmStage),
        stages: plan.stages.map((s) => ({
          stageIndex: s.stageIndex,
          jobKind: s.jobKind,
          jobName: s.jobName,
          expectedServiceAccount: s.expectedServiceAccount,
          payloadHash: s.payloadHash,
          payloadBindingDigest: s.payloadBindingDigest,
          authorizationMode: s.authorizationMode,
          requiresHumanApproval: s.requiresHumanApproval
        }))
      });
    } catch (err: unknown) {
      const code =
        err instanceof JobOrchestrationContractError ? err.code : 'ORCHESTRATION_VERIFICATION_FAILED';
      const status = err instanceof JobOrchestrationContractError ? err.httpStatus : 403;
      const message = err instanceof Error ? err.message : 'Provisioning gate verification failed.';
      await ledger.appendAuditEvent({
        executionId: provisioningRequestId,
        tenantId,
        targetProjectId: AUTHORITATIVE_SHARED_PLATFORM_PROJECT_ID,
        requestedBy: record.verifiedPrincipal?.userId || callerIdentity,
        executionIdentity: callerIdentity,
        action: 'INTERNAL_PROVISIONING_VERIFY_GATES',
        verificationOutcome: 'failed',
        outcome: 'blocked',
        details: { correlationId, code, message }
      });
      res.status(status).json({
        success: false,
        approved: false,
        code,
        error: message
      });
    }
  });

  /**
   * POST /api/v1/internal/provisioning/record-checkpoint
   *
   * Records durable per-stage execution checkpoints and audit evidence from
   * Cloud Workflows (`school-provisioning-orchestrator.yaml`).
   */
  router.post('/record-checkpoint', async (req: Request, res: Response) => {
    const provisioningRequestId = String(req.body?.provisioningRequestId || '').trim();
    const correlationId = String(req.body?.correlationId || req.correlationId || '').trim();
    const stage = String(req.body?.stage || '').trim().toUpperCase();
    const status = String(req.body?.status || '').trim().toUpperCase();
    const workload = typeof req.body?.workload === 'string' ? req.body.workload.trim() : null;
    const executionId = typeof req.body?.executionId === 'string' ? req.body.executionId.trim() : null;
    const reason =
      typeof req.body?.reason === 'string'
        ? req.body.reason.trim()
        : req.body?.error
          ? String(typeof req.body.error === 'string' ? req.body.error : JSON.stringify(req.body.error)).slice(0, 500)
          : null;
    const callerIdentity =
      req.internalServiceIdentity?.email ||
      req.internalServiceIdentity?.actorId ||
      'unknown-internal-caller';

    const validStages = new Set([
      'GATE_VERIFICATION',
      'PROJECT_FACTORY',
      'INFRASTRUCTURE_DEPLOYER',
      'DOMAIN_MANAGER'
    ]);
    const validStatuses = new Set(['LAUNCHED', 'COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'BLOCKED']);

    if (!provisioningRequestId || !correlationId || !validStages.has(stage) || !validStatuses.has(status)) {
      res.status(400).json({
        success: false,
        code: 'INVALID_CHECKPOINT_PAYLOAD',
        error: 'Valid provisioningRequestId, correlationId, stage, and status are required.'
      });
      return;
    }

    const checkpoint: ProvisioningOrchestrationCheckpointRecord = {
      provisioningRequestId,
      correlationId,
      stage: stage as ProvisioningOrchestrationCheckpointRecord['stage'],
      workload,
      executionId,
      status: status as ProvisioningOrchestrationCheckpointRecord['status'],
      reason,
      recordedBy: callerIdentity,
      recordedAt: new Date(nowMsFn()).toISOString()
    };

    await options.store.saveCheckpoint(checkpoint);
    const ledger = getLedger();
    const auditVerificationOutcome: 'passed' | 'failed' =
      status === 'COMPLETED' || status === 'LAUNCHED' ? 'passed' : 'failed';
    const auditOutcome: 'succeeded' | 'failed' | 'blocked' | 'reconciliation_required' =
      status === 'COMPLETED' || status === 'LAUNCHED'
        ? 'succeeded'
        : status === 'TIMED_OUT'
          ? 'reconciliation_required'
          : status === 'BLOCKED'
            ? 'blocked'
            : 'failed';
    await ledger.appendAuditEvent({
      executionId: executionId || provisioningRequestId,
      targetProjectId: AUTHORITATIVE_SHARED_PLATFORM_PROJECT_ID,
      requestedBy: callerIdentity,
      executionIdentity: callerIdentity,
      action: `INTERNAL_PROVISIONING_CHECKPOINT_${stage}`,
      verificationOutcome: auditVerificationOutcome,
      outcome: auditOutcome,
      details: {
        provisioningRequestId,
        correlationId,
        stage,
        workload,
        status,
        reason
      }
    });

    res.status(200).json({
      success: true,
      checkpoint
    });
  });

  return router;
}
