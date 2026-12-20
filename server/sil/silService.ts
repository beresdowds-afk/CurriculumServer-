/**
 * School Intelligence Layer (SIL) — Core Service
 *
 * Responsibilities:
 *  - Automatic SIL provisioning & default configuration creation during school onboarding
 *  - School-selectable display name governance (immutable technical identity, audited, zero redeploy)
 *  - Tenant-isolated, role-scoped, and parent-ward-scoped school knowledge context assembly
 *    BEFORE any information reaches Gemini / Vertex AI
 *  - Central Gemini / Vertex AI execution via Unified Backend (never exposes keys to frontends,
 *    never creates per-school GCP service accounts, never uses vertex-express)
 *  - Commercial entitlement & usage quota enforcement + per-school/user/role/model usage metering
 *  - CFIPRE SIL readiness verification & diagnostic reporting
 *  - Level-3 authorized actions independently re-verified against backend RBAC permissions
 */

import { randomUUID } from 'node:crypto';
import type { AiGatewayHealthStatus } from '../../packages/shared-types/src/aiGatewayContracts';
import {
  SIL_CONFIG_VERSION,
  type SchoolSilConfiguration,
  type SilAuditEventRecord,
  type SilAuditEventType,
  type SilAuthorizedActionProposal,
  type SilCapabilityLevel,
  type SilChatResponse,
  type SilEntitlementConfig,
  type SilKnowledgeSourceId,
  type SilModuleContextId,
  type SilReadinessAssessment,
  type SilRoleIntelligenceProfile,
  type SilSchoolPreferences,
  type SilUsageSummary
} from '../../packages/shared-types/src/schoolIntelligenceLayer';
import { GoogleGeminiProviderAdapter } from '../ai/geminiProvider';
import { resolveGeminiRuntimeConfig } from '../ai/modelConfig';
import type { AiProviderAdapter } from '../ai/types';
import { PERMISSIONS, PLATFORM_ADMIN_ROLE } from '../authorization/permissions';
import type { DatabaseClient } from '../db/postgres';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  ALL_SIL_KNOWLEDGE_SOURCES,
  buildDefaultSilDisplayName,
  createDefaultSilRoleProfiles,
  evaluateSilPromptSecurity,
  isAuthorizedSilAdmin,
  resolveSilRoleProfileForRole,
  validateSilDisplayName
} from './silNamingAndProfiles';
import { evaluateSilReadiness } from './silReadinessVerifier';
import { InMemorySilStore, type SilPersistenceStore } from './silRepository';

export class SilError extends Error {
  constructor(
    public readonly code:
      | 'UNAUTHENTICATED'
      | 'FORBIDDEN'
      | 'TENANT_ISOLATION_VIOLATION'
      | 'SIL_NOT_CONFIGURED'
      | 'VALIDATION_ERROR'
      | 'ENTITLEMENT_INVALID'
      | 'QUOTA_EXCEEDED'
      | 'SECURITY_POLICY_BLOCKED'
      | 'ACTION_PERMISSION_DENIED'
      | 'ACTION_CONFIRMATION_REQUIRED'
      | 'AI_GATEWAY_UNAVAILABLE',
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'SilError';
  }
}

export interface SilAuthenticatedCaller {
  readonly userId: string;
  readonly email: string;
  readonly role: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly permissions: readonly string[];
  /** Authoritative ward/student IDs linked to a parent/guardian caller from backend identity records. */
  readonly authorizedWardIds?: readonly string[];
  readonly isPlatformAdmin?: boolean;
  readonly verifiedPrincipal?: VerifiedTenantPrincipal;
}

export interface SilSchoolKnowledgeRecord {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly source: SilKnowledgeSourceId;
  readonly title: string;
  readonly summary: string;
  /** Optional student/ward owner ID for student/parent record scoping. */
  readonly studentId?: string;
}

export interface SilKnowledgeContextProvider {
  getSchoolRecords(tenantId: string, schoolId: string): Promise<readonly SilSchoolKnowledgeRecord[]>;
}

export interface SilAuditSink {
  record(event: SilAuditEventRecord): void;
}

export interface SilCommercialEntitlementVerificationResult {
  readonly verified: boolean;
  readonly entitlementStatus: SilEntitlementConfig['entitlementStatus'];
  readonly planReference: string;
  readonly commercialModel: SilEntitlementConfig['commercialModel'];
  readonly unlimitedAllowed?: boolean;
  readonly dailyRequestLimit?: number;
  readonly monthlyTokenLimit?: number;
  readonly softCapPercent?: number;
  readonly expiresAt?: string | null;
  readonly source:
    | 'commercial_platform_engine'
    | 'commercial_subscription_store'
    | 'unverified_fail_closed';
  readonly reason: string;
  readonly subscriptionId?: string | null;
}

export interface SilCommercialEntitlementVerifier {
  verifySchoolSilEntitlement(input: {
    tenantId: string;
    schoolId: string;
    applicationInstanceId: string;
    requestedPlanReference?: string;
  }): Promise<SilCommercialEntitlementVerificationResult> | SilCommercialEntitlementVerificationResult;
}

export interface ProvisionSchoolSilInput {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly schoolName: string;
  readonly preferredDisplayName?: string;
  readonly planReference?: string;
  readonly commercialModel?: SilEntitlementConfig['commercialModel'];
  readonly entitlementStatus?: SilEntitlementConfig['entitlementStatus'];
  readonly entitlementValid?: boolean;
  readonly unlimitedAllowed?: boolean;
  readonly dailyRequestLimit?: number;
  readonly monthlyTokenLimit?: number;
  readonly softCapPercent?: number;
  readonly enabledKnowledgeSources?: readonly SilKnowledgeSourceId[];
  readonly initiatedBy: string;
  readonly correlationId?: string;
  readonly client?: DatabaseClient;
  readonly principal?: VerifiedTenantPrincipal;
}

export interface SilServiceOptions {
  readonly store?: SilPersistenceStore;
  readonly aiProvider?: AiProviderAdapter;
  readonly getAiGatewayHealth?: () => Pick<
    AiGatewayHealthStatus,
    'status' | 'gatewayReady' | 'providerId' | 'authMode' | 'defaultModels'
  >;
  readonly knowledgeProvider?: SilKnowledgeContextProvider;
  readonly auditSink?: SilAuditSink;
  readonly entitlementVerifier?: SilCommercialEntitlementVerifier;
  readonly getEnv?: () => NodeJS.ProcessEnv;
}

const ACTION_PERMISSION_MAP: Readonly<Record<string, { title: string; permission: string; targetApi: string }>> = {
  draft_school_announcement: {
    title: 'Prepare School Announcement Draft',
    permission: PERMISSIONS.messagingSend,
    targetApi: '/api/v1/messaging/announcements/draft'
  },
  generate_executive_brief: {
    title: 'Generate Executive Performance Brief',
    permission: PERMISSIONS.analyticsRead,
    targetApi: '/api/v1/analytics/executive-brief'
  },
  prepare_academic_review_report: {
    title: 'Prepare Academic Review Report',
    permission: PERMISSIONS.analyticsRead,
    targetApi: '/api/v1/analytics/academic-review'
  },
  update_sil_display_name: {
    title: 'Update School SIL Display Name',
    permission: 'sil.config.manage',
    targetApi: '/api/v1/sil/name'
  },
  draft_lesson_plan: {
    title: 'Save Lesson Plan Draft',
    permission: PERMISSIONS.lessonPlansManage,
    targetApi: '/api/v1/lesson-planning/drafts'
  },
  create_revision_assignment: {
    title: 'Create Class Revision Assignment',
    permission: PERMISSIONS.assessmentsManage,
    targetApi: '/api/v1/assessments/assignments'
  },
  draft_exam_blueprint: {
    title: 'Prepare Examination Blueprint',
    permission: PERMISSIONS.assessmentsGenerate,
    targetApi: '/api/v1/assessments/blueprints'
  },
  prepare_marking_rubric: {
    title: 'Prepare Examination Marking Rubric',
    permission: PERMISSIONS.assessmentsMarkingSchemeRead,
    targetApi: '/api/v1/assessments/marking-rubrics'
  }
};

function currentBillingPeriod(now = new Date()): string {
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${yyyy}-${mm}`;
}

function estimateTokens(text: string): number {
  return Math.max(12, Math.ceil(text.trim().length / 4));
}

export class SchoolIntelligenceLayerService {
  private readonly store: SilPersistenceStore;
  private readonly aiProvider: AiProviderAdapter;
  private readonly getAiGatewayHealthFn?: SilServiceOptions['getAiGatewayHealth'];
  private readonly knowledgeProvider?: SilKnowledgeContextProvider;
  private readonly auditSink?: SilAuditSink;
  private readonly entitlementVerifier?: SilCommercialEntitlementVerifier;
  private readonly getEnvFn: () => NodeJS.ProcessEnv;

  constructor(options: SilServiceOptions = {}) {
    this.getEnvFn = options.getEnv ?? (() => process.env);
    this.store = options.store ?? new InMemorySilStore();
    this.aiProvider = options.aiProvider ?? new GoogleGeminiProviderAdapter(undefined, this.getEnvFn);
    this.getAiGatewayHealthFn = options.getAiGatewayHealth;
    this.knowledgeProvider = options.knowledgeProvider;
    this.auditSink = options.auditSink;
    this.entitlementVerifier = options.entitlementVerifier;
  }

  getStore(): SilPersistenceStore {
    return this.store;
  }

  private resolveGatewayHealth(): Pick<
    AiGatewayHealthStatus,
    'status' | 'gatewayReady' | 'providerId' | 'authMode' | 'defaultModels'
  > {
    if (this.getAiGatewayHealthFn) {
      return this.getAiGatewayHealthFn();
    }
    const env = this.getEnvFn();
    const cfg = resolveGeminiRuntimeConfig(env);
    const authMode = this.aiProvider.getAuthMode();
    const gatewayReady = authMode !== 'unconfigured';
    return {
      status: gatewayReady ? 'healthy' : 'degraded',
      gatewayReady,
      providerId: 'GOOGLE_GEMINI',
      authMode,
      defaultModels: { ...cfg.defaultModels }
    };
  }

  private async emitAudit(
    event: Omit<SilAuditEventRecord, 'eventId' | 'createdAt'>,
    options?: { client?: DatabaseClient; principal?: VerifiedTenantPrincipal }
  ): Promise<SilAuditEventRecord> {
    const record: SilAuditEventRecord = {
      ...event,
      eventId: `sil_evt_${randomUUID()}`,
      createdAt: new Date().toISOString()
    };
    await this.store.appendAuditEvent(record, options);
    try {
      this.auditSink?.record(record);
    } catch {
      // Never mask primary execution results on optional external audit sink issues
    }
    return record;
  }

  private assertTenantScope(caller: SilAuthenticatedCaller, targetTenantId?: string, targetSchoolId?: string): void {
    if (caller.isPlatformAdmin || caller.role === PLATFORM_ADMIN_ROLE) return;
    if (targetTenantId && targetTenantId.trim().toLowerCase() !== caller.tenantId.trim().toLowerCase()) {
      throw new SilError(
        'TENANT_ISOLATION_VIOLATION',
        `Cross-school SIL access denied: caller tenant '${caller.tenantId}' cannot access tenant '${targetTenantId}'.`,
        403
      );
    }
    if (targetSchoolId && targetSchoolId.trim().toLowerCase() !== caller.schoolId.trim().toLowerCase()) {
      throw new SilError(
        'TENANT_ISOLATION_VIOLATION',
        `Cross-school SIL access denied: caller school '${caller.schoolId}' cannot access school '${targetSchoolId}'.`,
        403
      );
    }
  }

  /**
   * Automatically provisions a mandatory SIL configuration for a school during
   * standard onboarding and immediately runs CFIPRE SIL readiness verification.
   */
  async provisionSchoolSil(input: ProvisionSchoolSilInput): Promise<{
    config: SchoolSilConfiguration;
    readiness: SilReadinessAssessment;
  }> {
    const nowIso = new Date().toISOString();
    const correlationId = input.correlationId ?? `sil_prov_${randomUUID().slice(0, 12)}`;
    const defaultDisplayName = buildDefaultSilDisplayName(input.schoolName);

    let chosenDisplayName = defaultDisplayName;
    if (input.preferredDisplayName?.trim()) {
      const nameCheck = validateSilDisplayName(input.preferredDisplayName);
      if (!nameCheck.valid) {
        throw new SilError('VALIDATION_ERROR', nameCheck.errors.join(' '), 400);
      }
      chosenDisplayName = nameCheck.normalizedName;
    }

    const runtimeCfg = resolveGeminiRuntimeConfig(this.getEnvFn());
    const silServiceIdentity = `sil:${input.tenantId.trim()}:${input.applicationInstanceId.trim()}`;

    // Authoritative commercial entitlement verification (WP2 fail-closed invariant):
    // NEVER automatically manufacture an active commercial entitlement when no authoritative
    // verifier confirms an active school subscription/entitlement.
    let entitlementVerification: SilCommercialEntitlementVerificationResult;
    if (this.entitlementVerifier) {
      try {
        entitlementVerification = await this.entitlementVerifier.verifySchoolSilEntitlement({
          tenantId: input.tenantId.trim(),
          schoolId: input.schoolId.trim(),
          applicationInstanceId: input.applicationInstanceId.trim(),
          requestedPlanReference: input.planReference?.trim()
        });
      } catch (err) {
        entitlementVerification = {
          verified: false,
          entitlementStatus: 'invalid',
          planReference: input.planReference?.trim() || 'unverified-entitlement',
          commercialModel: input.commercialModel ?? 'included_in_subscription',
          source: 'unverified_fail_closed',
          reason:
            err instanceof Error
              ? `Commercial entitlement verification failed: ${err.message}`
              : 'Commercial entitlement verification failed unexpectedly.'
        };
      }
    } else {
      entitlementVerification = {
        verified: false,
        entitlementStatus: 'invalid',
        planReference: input.planReference?.trim() || 'unverified-entitlement',
        commercialModel: input.commercialModel ?? 'included_in_subscription',
        source: 'unverified_fail_closed',
        reason:
          'No authoritative SilCommercialEntitlementVerifier configured; failing closed without granting active commercial entitlement.'
      };
    }

    const effectiveValid =
      entitlementVerification.verified === true &&
      input.entitlementValid !== false &&
      (entitlementVerification.entitlementStatus === 'active' ||
        entitlementVerification.entitlementStatus === 'grace_period');
    const effectiveEntitlementStatus: SilEntitlementConfig['entitlementStatus'] = effectiveValid
      ? input.entitlementStatus && input.entitlementStatus !== 'active'
        ? input.entitlementStatus
        : entitlementVerification.entitlementStatus
      : entitlementVerification.entitlementStatus === 'suspended'
        ? 'suspended'
        : 'invalid';

    const initialConfig: SchoolSilConfiguration = {
      id: `sil_cfg_${randomUUID()}`,
      tenantId: input.tenantId.trim(),
      schoolId: input.schoolId.trim(),
      applicationInstanceId: input.applicationInstanceId.trim(),
      silServiceIdentity,
      enabled: true,
      displayName: chosenDisplayName,
      defaultDisplayName,
      configVersion: SIL_CONFIG_VERSION,
      aiGatewayServiceId: 'central_ai_gateway',
      modelConfigRef: {
        providerId: 'GOOGLE_GEMINI',
        defaultModelTier: 'standard',
        fastModelId: runtimeCfg.defaultModels.fast,
        standardModelId: runtimeCfg.defaultModels.standard,
        reasoningModelId: runtimeCfg.defaultModels.reasoning,
        routingAuthority: 'unified_backend_central_ai_gateway'
      },
      knowledgeContext: {
        initialized: true,
        isolationBoundary: 'school_tenant_rls',
        schoolId: input.schoolId.trim(),
        tenantId: input.tenantId.trim(),
        enabledSources: input.enabledKnowledgeSources?.length
          ? [...new Set(input.enabledKnowledgeSources)]
          : [...ALL_SIL_KNOWLEDGE_SOURCES],
        lastInitializedAt: nowIso
      },
      roleProfiles: createDefaultSilRoleProfiles(),
      permissionAuthority: 'school_rbac_production_role_permissions',
      entitlement: {
        planReference: entitlementVerification.planReference || 'unverified-entitlement',
        commercialModel: entitlementVerification.commercialModel,
        entitlementStatus: effectiveEntitlementStatus,
        unlimitedAllowed:
          effectiveValid && (entitlementVerification.unlimitedAllowed === true || input.unlimitedAllowed === true),
        valid: effectiveValid,
        expiresAt: entitlementVerification.expiresAt ?? null
      },
      usageQuota: {
        dailyRequestLimit: entitlementVerification.dailyRequestLimit ?? input.dailyRequestLimit ?? 500,
        monthlyTokenLimit: entitlementVerification.monthlyTokenLimit ?? input.monthlyTokenLimit ?? 1_500_000,
        softCapPercent: entitlementVerification.softCapPercent ?? input.softCapPercent ?? 85,
        maxConcurrentRequests: 10
      },
      auditConfig: {
        enabled: true,
        retainMetadataDays: 365,
        redactSensitiveContent: true,
        logSecretsProhibited: true
      },
      preferences: {
        tone: 'academic_formal',
        voiceInteractionEnabled: true,
        conversationRetentionDays: 30,
        optionalCapabilities: {
          studentStudyTutor: true,
          parentProgressAssistant: true,
          teacherLessonCopilot: true,
          executiveAnalyticsBriefs: true,
          authorizedWorkflowActions: true
        }
      },
      readinessStatus: 'PENDING_VERIFICATION',
      lastReadinessVerifiedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      updatedBy: input.initiatedBy
    };

    const storeCtx = { client: input.client, principal: input.principal };
    const persisted = await this.store.upsertConfig(initialConfig, storeCtx);

    await this.emitAudit(
      {
        tenantId: persisted.tenantId,
        schoolId: persisted.schoolId,
        applicationInstanceId: persisted.applicationInstanceId,
        eventType: effectiveValid ? 'SIL_CREATED' : 'SIL_SECURITY_EVENT_BLOCKED',
        actorUserId: input.initiatedBy,
        actorRole: 'provisioning_orchestrator',
        summary: effectiveValid
          ? `Provisioned mandatory School Intelligence Layer '${persisted.displayName}' (${persisted.silServiceIdentity}) with verified commercial entitlement.`
          : `Provisioned School Intelligence Layer '${persisted.displayName}' in BLOCKED/unentitled state: ${entitlementVerification.reason}`,
        metadata: {
          silServiceIdentity: persisted.silServiceIdentity,
          displayName: persisted.displayName,
          configVersion: persisted.configVersion,
          aiGatewayServiceId: persisted.aiGatewayServiceId,
          entitlementVerified: effectiveValid,
          entitlementStatus: effectiveEntitlementStatus,
          entitlementSource: entitlementVerification.source,
          entitlementReason: entitlementVerification.reason,
          subscriptionId: entitlementVerification.subscriptionId ?? null
        },
        correlationId
      },
      storeCtx
    );

    const readiness = await this.verifySchoolSilReadiness({
      tenantId: persisted.tenantId,
      schoolId: persisted.schoolId,
      applicationInstanceId: persisted.applicationInstanceId,
      actorUserId: input.initiatedBy,
      actorRole: 'cfipre_readiness_verifier',
      correlationId,
      client: input.client,
      principal: input.principal
    });

    const refreshed =
      (await this.store.getConfig(
        persisted.tenantId,
        persisted.applicationInstanceId,
        input.principal
      )) ?? {
        ...persisted,
        readinessStatus: readiness.status,
        lastReadinessVerifiedAt: readiness.verifiedAt
      };

    return { config: refreshed, readiness };
  }

  /**
   * Authoritative CFIPRE SIL Readiness verification — idempotent and safe to repeat.
   * Temporary AI gateway outages report DEGRADED/BLOCKED without corrupting stored config.
   */
  async verifySchoolSilReadiness(input: {
    tenantId: string;
    schoolId: string;
    applicationInstanceId: string;
    actorUserId?: string;
    actorRole?: string;
    allowDegradedByPolicy?: boolean;
    backendDependenciesRegistered?: boolean;
    correlationId?: string;
    client?: DatabaseClient;
    principal?: VerifiedTenantPrincipal;
  }): Promise<SilReadinessAssessment> {
    const config = await this.store.getConfig(
      input.tenantId,
      input.applicationInstanceId,
      input.principal
    );
    const gatewayHealth = this.resolveGatewayHealth();

    const assessment = evaluateSilReadiness({
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      silConfig: config,
      aiGatewayHealth: gatewayHealth,
      backendDependenciesRegistered: input.backendDependenciesRegistered ?? true,
      allowDegradedByPolicy: input.allowDegradedByPolicy ?? false,
      correlationId: input.correlationId,
      env: this.getEnvFn()
    });

    if (config) {
      await this.store.updateReadinessStatus(
        config.tenantId,
        config.applicationInstanceId,
        assessment.status,
        assessment.verifiedAt,
        { client: input.client, principal: input.principal }
      );
      await this.store.saveReadinessAssessment(assessment, {
        client: input.client,
        principal: input.principal
      });
      await this.emitAudit(
        {
          tenantId: config.tenantId,
          schoolId: config.schoolId,
          applicationInstanceId: config.applicationInstanceId,
          eventType: 'SIL_READINESS_VERIFIED',
          actorUserId: input.actorUserId ?? 'cfipre-verifier',
          actorRole: input.actorRole ?? 'cfipre',
          summary: `CFIPRE verified SIL readiness: ${assessment.status} (${assessment.failedChecks.length} blocking failure(s), ${assessment.warningChecks.length} warning(s)).`,
          metadata: {
            assessmentId: assessment.assessmentId,
            status: assessment.status,
            failedCheckIds: assessment.failedChecks.map(c => c.checkId),
            warningCheckIds: assessment.warningChecks.map(c => c.checkId)
          },
          correlationId: assessment.correlationId
        },
        { client: input.client, principal: input.principal }
      );
    }

    return assessment;
  }

  async getSchoolSilConfig(
    caller: SilAuthenticatedCaller,
    requestedTenantId?: string,
    requestedInstanceId?: string
  ): Promise<{
    config: SchoolSilConfiguration;
    readiness: SilReadinessAssessment | null;
    activeRoleProfile: SilRoleIntelligenceProfile;
    canManageSettings: boolean;
  }> {
    this.assertTenantScope(caller, requestedTenantId);
    const hasReadAccess =
      caller.permissions.includes(PERMISSIONS.silUse) ||
      caller.permissions.includes(PERMISSIONS.silConfigRead) ||
      caller.permissions.includes(PERMISSIONS.silConfigManage) ||
      caller.permissions.includes(PERMISSIONS.aiSchoolConfigManage);
    if (!hasReadAccess) {
      throw new SilError(
        'FORBIDDEN',
        'Explicit verified SIL permission (sil.use, sil.config.read, or sil.config.manage) is required.',
        403
      );
    }
    const targetTenantId = requestedTenantId?.trim() || caller.tenantId;
    const targetInstanceId = requestedInstanceId?.trim() || caller.applicationInstanceId;
    const config = await this.store.getConfig(targetTenantId, targetInstanceId, caller.verifiedPrincipal);
    if (!config) {
      throw new SilError(
        'SIL_NOT_CONFIGURED',
        `School Intelligence Layer is not configured for tenant '${targetTenantId}'.`,
        404
      );
    }
    const readiness = await this.store.getLatestReadinessAssessment(
      config.tenantId,
      config.applicationInstanceId,
      caller.verifiedPrincipal
    );
    const activeRoleProfile = resolveSilRoleProfileForRole(caller.role, config.roleProfiles);
    return {
      config,
      readiness,
      activeRoleProfile,
      canManageSettings: isAuthorizedSilAdmin(caller.role, caller.permissions)
    };
  }

  /**
   * School-selectable SIL display name update.
   * - Restricted to Proprietor, Principal, Tenant Admin, or authorized ICT Admin.
   * - Never alters immutable silServiceIdentity, tenantId, or schoolId.
   * - Effective immediately without redeploying the school instance.
   * - Strictly audited with actor, timestamp, previous name, and new name.
   */
  async updateSchoolSilDisplayName(
    caller: SilAuthenticatedCaller,
    input: {
      displayName: string;
      targetTenantId?: string;
      targetApplicationInstanceId?: string;
      correlationId?: string;
    }
  ): Promise<SchoolSilConfiguration> {
    this.assertTenantScope(caller, input.targetTenantId);

    if (!isAuthorizedSilAdmin(caller.role, caller.permissions)) {
      await this.emitAudit(
        {
          tenantId: caller.tenantId,
          schoolId: caller.schoolId,
          applicationInstanceId: caller.applicationInstanceId,
          eventType: 'SIL_SECURITY_EVENT_BLOCKED',
          actorUserId: caller.userId,
          actorRole: caller.role,
          summary: `Blocked unauthorized SIL rename attempt by role '${caller.role}'.`,
          metadata: { action: 'update_sil_display_name' },
          correlationId: input.correlationId ?? `sil_sec_${randomUUID().slice(0, 10)}`
        },
        { principal: caller.verifiedPrincipal }
      );
      throw new SilError(
        'FORBIDDEN',
        'Only an explicitly authorised school administrator holding sil.config.manage may change the SIL display name.',
        403
      );
    }

    const validation = validateSilDisplayName(input.displayName);
    if (!validation.valid) {
      throw new SilError('VALIDATION_ERROR', validation.errors.join(' '), 400);
    }

    const targetTenantId = input.targetTenantId?.trim() || caller.tenantId;
    const targetInstanceId = input.targetApplicationInstanceId?.trim() || caller.applicationInstanceId;
    const existing = await this.store.getConfig(targetTenantId, targetInstanceId, caller.verifiedPrincipal);
    if (!existing) {
      throw new SilError('SIL_NOT_CONFIGURED', 'SIL configuration not found for this school.', 404);
    }
    this.assertTenantScope(caller, existing.tenantId, existing.schoolId);

    const previousDisplayName = existing.displayName;
    const nowIso = new Date().toISOString();
    const updated: SchoolSilConfiguration = {
      ...existing,
      displayName: validation.normalizedName,
      // Explicitly preserve immutable identities
      silServiceIdentity: existing.silServiceIdentity,
      tenantId: existing.tenantId,
      schoolId: existing.schoolId,
      applicationInstanceId: existing.applicationInstanceId,
      updatedAt: nowIso,
      updatedBy: caller.userId
    };

    const saved = await this.store.upsertConfig(updated, { principal: caller.verifiedPrincipal });
    await this.emitAudit(
      {
        tenantId: saved.tenantId,
        schoolId: saved.schoolId,
        applicationInstanceId: saved.applicationInstanceId,
        eventType: 'SIL_DISPLAY_NAME_CHANGED',
        actorUserId: caller.userId,
        actorRole: caller.role,
        summary: `Changed school SIL display name from '${previousDisplayName}' to '${saved.displayName}'.`,
        metadata: {
          previousDisplayName,
          newDisplayName: saved.displayName,
          silServiceIdentityUnchanged: saved.silServiceIdentity
        },
        correlationId: input.correlationId ?? `sil_name_${randomUUID().slice(0, 10)}`
      },
      { principal: caller.verifiedPrincipal }
    );

    return saved;
  }

  /**
   * School-level SIL administration updates (permitted optional capabilities,
   * authorized school knowledge sources, and school preferences).
   * Explicitly rejects attempts to mutate central Gemini credentials, service
   * identities, commercial entitlements, or CFIPRE readiness decisions.
   */
  async updateSchoolSilSettings(
    caller: SilAuthenticatedCaller,
    input: {
      targetTenantId?: string;
      targetApplicationInstanceId?: string;
      displayName?: string;
      enabledKnowledgeSources?: readonly SilKnowledgeSourceId[];
      preferences?: Partial<SilSchoolPreferences> & {
        optionalCapabilities?: Partial<SilSchoolPreferences['optionalCapabilities']>;
      };
      // Disallowed fields checked explicitly so tampering attempts fail closed
      [key: string]: unknown;
    }
  ): Promise<SchoolSilConfiguration> {
    this.assertTenantScope(caller, input.targetTenantId);

    if (!isAuthorizedSilAdmin(caller.role, caller.permissions)) {
      throw new SilError(
        'FORBIDDEN',
        'School SIL administration requires proprietor, authorised principal, or ICT administrator privileges.',
        403
      );
    }

    const forbiddenPlatformKeys = [
      'aiGatewayServiceId',
      'modelConfigRef',
      'entitlement',
      'usageQuota',
      'readinessStatus',
      'silServiceIdentity',
      'permissionAuthority',
      'geminiApiKey',
      'serviceAccount',
      'gcpCredentials'
    ];
    const attemptedForbidden = forbiddenPlatformKeys.filter(k => k in input && input[k] !== undefined);
    if (attemptedForbidden.length > 0) {
      throw new SilError(
        'FORBIDDEN',
        `School administrators cannot modify platform-controlled SIL fields: [${attemptedForbidden.join(', ')}].`,
        403
      );
    }

    const targetTenantId = input.targetTenantId?.trim() || caller.tenantId;
    const targetInstanceId = input.targetApplicationInstanceId?.trim() || caller.applicationInstanceId;
    const existing = await this.store.getConfig(targetTenantId, targetInstanceId, caller.verifiedPrincipal);
    if (!existing) {
      throw new SilError('SIL_NOT_CONFIGURED', 'SIL configuration not found for this school.', 404);
    }

    let nextDisplayName = existing.displayName;
    if (typeof input.displayName === 'string' && input.displayName.trim() !== existing.displayName) {
      const nameCheck = validateSilDisplayName(input.displayName);
      if (!nameCheck.valid) {
        throw new SilError('VALIDATION_ERROR', nameCheck.errors.join(' '), 400);
      }
      nextDisplayName = nameCheck.normalizedName;
    }

    let nextSources = existing.knowledgeContext.enabledSources;
    if (Array.isArray(input.enabledKnowledgeSources)) {
      const allowedSet = new Set<string>(ALL_SIL_KNOWLEDGE_SOURCES);
      const validSources = [...new Set(input.enabledKnowledgeSources)].filter(s => allowedSet.has(s));
      if (validSources.length === 0) {
        throw new SilError('VALIDATION_ERROR', 'At least one authorized school knowledge source must remain enabled.', 400);
      }
      nextSources = validSources;
    }

    const nextPrefs: SilSchoolPreferences = {
      tone: input.preferences?.tone ?? existing.preferences.tone,
      voiceInteractionEnabled:
        typeof input.preferences?.voiceInteractionEnabled === 'boolean'
          ? input.preferences.voiceInteractionEnabled
          : existing.preferences.voiceInteractionEnabled,
      conversationRetentionDays:
        typeof input.preferences?.conversationRetentionDays === 'number' &&
        input.preferences.conversationRetentionDays >= 1 &&
        input.preferences.conversationRetentionDays <= 365
          ? Math.floor(input.preferences.conversationRetentionDays)
          : existing.preferences.conversationRetentionDays,
      optionalCapabilities: {
        ...existing.preferences.optionalCapabilities,
        ...(input.preferences?.optionalCapabilities ?? {})
      }
    };

    const updated: SchoolSilConfiguration = {
      ...existing,
      displayName: nextDisplayName,
      knowledgeContext: {
        ...existing.knowledgeContext,
        enabledSources: nextSources
      },
      preferences: nextPrefs,
      updatedAt: new Date().toISOString(),
      updatedBy: caller.userId
    };

    const saved = await this.store.upsertConfig(updated, { principal: caller.verifiedPrincipal });

    const eventType: SilAuditEventType =
      Array.isArray(input.enabledKnowledgeSources)
        ? 'SIL_KNOWLEDGE_SOURCES_UPDATED'
        : nextDisplayName !== existing.displayName
          ? 'SIL_DISPLAY_NAME_CHANGED'
          : 'SIL_ADMIN_SETTINGS_UPDATED';

    await this.emitAudit(
      {
        tenantId: saved.tenantId,
        schoolId: saved.schoolId,
        applicationInstanceId: saved.applicationInstanceId,
        eventType,
        actorUserId: caller.userId,
        actorRole: caller.role,
        summary: `Updated school SIL settings for '${saved.displayName}'.`,
        metadata: {
          displayNameChanged: nextDisplayName !== existing.displayName,
          enabledKnowledgeSourcesCount: saved.knowledgeContext.enabledSources.length,
          optionalCapabilities: saved.preferences.optionalCapabilities
        },
        correlationId: `sil_cfg_${randomUUID().slice(0, 10)}`
      },
      { principal: caller.verifiedPrincipal }
    );

    return saved;
  }

  async getUsageSummary(
    caller: SilAuthenticatedCaller,
    requestedTenantId?: string,
    requestedInstanceId?: string,
    billingPeriod = currentBillingPeriod()
  ): Promise<SilUsageSummary> {
    this.assertTenantScope(caller, requestedTenantId);
    const targetTenantId = requestedTenantId?.trim() || caller.tenantId;
    const targetInstanceId = requestedInstanceId?.trim() || caller.applicationInstanceId;
    const config = await this.store.getConfig(targetTenantId, targetInstanceId, caller.verifiedPrincipal);
    if (!config) {
      throw new SilError('SIL_NOT_CONFIGURED', 'SIL configuration not found for this school.', 404);
    }
    const entries = await this.store.listUsageEntries(
      config.tenantId,
      billingPeriod,
      config.applicationInstanceId,
      caller.verifiedPrincipal
    );
    const todayPrefix = new Date().toISOString().slice(0, 10);
    let totalRequestsToday = 0;
    let totalTokensInPeriod = 0;
    const byRole: Record<string, { requests: number; tokens: number }> = {};

    for (const entry of entries) {
      if (entry.createdAt.startsWith(todayPrefix)) {
        totalRequestsToday += 1;
      }
      totalTokensInPeriod += entry.totalTokens;
      const bucket = byRole[entry.userRole] ?? { requests: 0, tokens: 0 };
      bucket.requests += 1;
      bucket.tokens += entry.totalTokens;
      byRole[entry.userRole] = bucket;
    }

    const softCapThreshold = Math.floor(
      (config.usageQuota.monthlyTokenLimit * config.usageQuota.softCapPercent) / 100
    );
    const quotaExceeded =
      !config.entitlement.unlimitedAllowed &&
      (totalTokensInPeriod >= config.usageQuota.monthlyTokenLimit ||
        totalRequestsToday >= config.usageQuota.dailyRequestLimit);

    return {
      tenantId: config.tenantId,
      schoolId: config.schoolId,
      billingPeriod,
      totalRequestsToday,
      totalRequestsInPeriod: entries.length,
      totalTokensInPeriod,
      dailyRequestLimit: config.usageQuota.dailyRequestLimit,
      monthlyTokenLimit: config.usageQuota.monthlyTokenLimit,
      softCapPercent: config.usageQuota.softCapPercent,
      softCapReached: totalTokensInPeriod >= softCapThreshold,
      quotaExceeded,
      unlimitedAllowed: config.entitlement.unlimitedAllowed,
      entitlementStatus: config.entitlement.entitlementStatus,
      byRole
    };
  }

  async listAuditEvents(
    caller: SilAuthenticatedCaller,
    requestedTenantId?: string,
    requestedInstanceId?: string,
    limit = 50
  ): Promise<SilAuditEventRecord[]> {
    this.assertTenantScope(caller, requestedTenantId);
    const hasAuditReadPerm =
      caller.permissions.includes(PERMISSIONS.silAuditRead) ||
      isAuthorizedSilAdmin(caller.role, caller.permissions);
    if (!hasAuditReadPerm) {
      throw new SilError(
        'FORBIDDEN',
        'SIL audit log access requires explicit sil.audit.read or sil.config.manage permission.',
        403
      );
    }
    const targetTenantId = requestedTenantId?.trim() || caller.tenantId;
    const targetInstanceId = requestedInstanceId?.trim() || caller.applicationInstanceId;
    return this.store.listAuditEvents(targetTenantId, targetInstanceId, limit, caller.verifiedPrincipal);
  }

  /**
   * Filters school knowledge records strictly BEFORE reaching Gemini:
   *  - Rejects any record whose tenantId or schoolId does not match the caller's school.
   *  - Keeps only sources enabled for the school AND permitted by the caller's role profile.
   *  - For parent_guardian, strictly filters student-linked records to authorizedWardIds.
   *  - For student, strictly restricts student-linked records to caller.userId only.
   */
  private async assembleIsolatedKnowledgeContext(
    caller: SilAuthenticatedCaller,
    config: SchoolSilConfiguration,
    roleProfile: SilRoleIntelligenceProfile,
    requestedWardId?: string
  ): Promise<{
    records: SilSchoolKnowledgeRecord[];
    groundedSources: SilKnowledgeSourceId[];
  }> {
    if (roleProfile.requiresGuardianScope && requestedWardId?.trim()) {
      const authorizedWards = new Set((caller.authorizedWardIds ?? []).map(w => w.trim()));
      if (!authorizedWards.has(requestedWardId.trim())) {
        throw new SilError(
          'FORBIDDEN',
          `Guardian '${caller.userId}' is not authorised to access records for student '${requestedWardId}'.`,
          403
        );
      }
    }

    const enabledSchoolSources = new Set<SilKnowledgeSourceId>(config.knowledgeContext.enabledSources);
    const permittedSources = roleProfile.allowedKnowledgeSources.filter(s => enabledSchoolSources.has(s));
    const permittedSet = new Set<SilKnowledgeSourceId>(permittedSources);

    const rawRecords = this.knowledgeProvider
      ? await this.knowledgeProvider.getSchoolRecords(config.tenantId, config.schoolId)
      : [
          {
            tenantId: config.tenantId,
            schoolId: config.schoolId,
            source: 'school_profile' as const,
            title: 'School Profile',
            summary: `School tenant ${config.schoolId} using ${config.displayName} (${config.silServiceIdentity}).`
          },
          {
            tenantId: config.tenantId,
            schoolId: config.schoolId,
            source: 'curriculum_subjects' as const,
            title: 'Approved Curriculum',
            summary: 'Aligned with approved school syllabus, subjects, and timetable structure.'
          }
        ];

    const authorizedWards = new Set((caller.authorizedWardIds ?? []).map(w => w.trim()));
    const filtered: SilSchoolKnowledgeRecord[] = [];
    for (const rec of rawRecords) {
      // Hard tenant & school boundary check before Gemini ever sees the data
      if (
        rec.tenantId.toLowerCase() !== config.tenantId.toLowerCase() ||
        rec.schoolId.toLowerCase() !== config.schoolId.toLowerCase()
      ) {
        continue;
      }
      if (!permittedSet.has(rec.source)) {
        continue;
      }
      if (roleProfile.profileId === 'parent_guardian' && rec.studentId) {
        if (!authorizedWards.has(rec.studentId)) {
          continue;
        }
        if (requestedWardId?.trim() && rec.studentId !== requestedWardId.trim()) {
          continue;
        }
      }
      if (roleProfile.profileId === 'student' && rec.studentId && rec.studentId !== caller.userId) {
        continue;
      }
      filtered.push(rec);
    }

    const groundedSources = [...new Set(filtered.map(r => r.source))];
    return { records: filtered, groundedSources };
  }

  /**
   * Role-aware conversational SIL interaction through Unified Backend Central AI Gateway.
   */
  async interact(
    caller: SilAuthenticatedCaller,
    input: {
      message: string;
      moduleContext?: SilModuleContextId;
      conversationId?: string;
      inputChannel?: 'text' | 'voice_transcript';
      requestedWardId?: string;
      targetTenantId?: string;
      targetApplicationInstanceId?: string;
      correlationId?: string;
    }
  ): Promise<SilChatResponse> {
    this.assertTenantScope(caller, input.targetTenantId);

    if (!caller.permissions.includes(PERMISSIONS.silUse)) {
      throw new SilError(
        'FORBIDDEN',
        'Explicit verified sil.use permission is required to interact with the School Intelligence Layer.',
        403
      );
    }

    const message = typeof input.message === 'string' ? input.message.trim() : '';
    if (!message || message.length > 4000) {
      throw new SilError('VALIDATION_ERROR', 'Message must be between 1 and 4000 characters.', 400);
    }

    const correlationId = input.correlationId ?? `sil_chat_${randomUUID().slice(0, 12)}`;
    const conversationId = input.conversationId?.trim() || `sil_conv_${randomUUID().slice(0, 12)}`;
    const moduleContext: SilModuleContextId = input.moduleContext ?? 'general';

    const targetTenantId = input.targetTenantId?.trim() || caller.tenantId;
    const targetInstanceId = input.targetApplicationInstanceId?.trim() || caller.applicationInstanceId;
    const config = await this.store.getConfig(targetTenantId, targetInstanceId, caller.verifiedPrincipal);
    if (!config || !config.enabled) {
      throw new SilError(
        'SIL_NOT_CONFIGURED',
        'School Intelligence Layer is not configured or enabled for this school.',
        503
      );
    }

    // Enforce commercial entitlement before executing AI
    if (
      !config.entitlement.valid ||
      (config.entitlement.entitlementStatus !== 'active' &&
        config.entitlement.entitlementStatus !== 'grace_period')
    ) {
      throw new SilError(
        'ENTITLEMENT_INVALID',
        `School AI entitlement is currently '${config.entitlement.entitlementStatus}'. Authorised subscription entitlement is required for SIL usage.`,
        403
      );
    }

    const roleProfile = resolveSilRoleProfileForRole(caller.role, config.roleProfiles);

    // Enforce school optional capability toggles
    if (roleProfile.profileId === 'student' && !config.preferences.optionalCapabilities.studentStudyTutor) {
      throw new SilError('FORBIDDEN', 'Student study assistance is currently disabled in school SIL settings.', 403);
    }
    if (roleProfile.profileId === 'parent_guardian' && !config.preferences.optionalCapabilities.parentProgressAssistant) {
      throw new SilError('FORBIDDEN', 'Parent progress assistant is currently disabled in school SIL settings.', 403);
    }

    // Enforce usage quotas
    const billingPeriod = currentBillingPeriod();
    const usageSummary = await this.getUsageSummary(
      caller,
      config.tenantId,
      config.applicationInstanceId,
      billingPeriod
    );
    if (usageSummary.quotaExceeded) {
      throw new SilError(
        'QUOTA_EXCEEDED',
        `School SIL usage allowance reached for ${billingPeriod}. Contact your school administrator to review subscription AI capacity.`,
        429
      );
    }

    // Prompt-injection & restricted role-domain enforcement BEFORE Gemini
    const securityCheck = evaluateSilPromptSecurity(message, roleProfile);
    if (securityCheck.blocked) {
      await this.emitAudit(
        {
          tenantId: config.tenantId,
          schoolId: config.schoolId,
          applicationInstanceId: config.applicationInstanceId,
          eventType: 'SIL_SECURITY_EVENT_BLOCKED',
          actorUserId: caller.userId,
          actorRole: caller.role,
          summary: `Blocked SIL request (${securityCheck.violationCode}): ${securityCheck.reason}`,
          metadata: {
            violationCode: securityCheck.violationCode,
            roleProfileId: roleProfile.profileId,
            moduleContext
          },
          correlationId
        },
        { principal: caller.verifiedPrincipal }
      );
      throw new SilError(
        'SECURITY_POLICY_BLOCKED',
        securityCheck.reason || 'Request blocked by SIL security policy.',
        403,
        { violationCode: securityCheck.violationCode }
      );
    }

    // Assemble strictly tenant-, role-, and ward-isolated context BEFORE Gemini
    const { records: isolatedRecords, groundedSources } = await this.assembleIsolatedKnowledgeContext(
      caller,
      config,
      roleProfile,
      input.requestedWardId
    );

    const capabilityLevelUsed: SilCapabilityLevel =
      roleProfile.allowedCapabilityLevels.includes('analyse_and_recommend') &&
      /\b(?:analy[sz]e|recommend|compare|summary|summari[sz]e|trend|report|plan)\b/i.test(message)
        ? 'analyse_and_recommend'
        : 'understand_and_explain';

    // Detect if user asks for a Level-3 action (returned as a confirmation-gated proposal only)
    let proposedAction: SilAuthorizedActionProposal | null = null;
    if (
      config.preferences.optionalCapabilities.authorizedWorkflowActions &&
      roleProfile.allowedCapabilityLevels.includes('perform_authorised_actions') &&
      roleProfile.allowedActionIds.length > 0 &&
      /\b(?:draft|create|prepare|publish|send|save)\b/i.test(message)
    ) {
      const candidateActionId =
        roleProfile.profileId === 'teacher' && /\blesson\b/i.test(message)
          ? 'draft_lesson_plan'
          : roleProfile.profileId === 'examination_officer' && /\b(?:exam|cbt|rubric|marking)\b/i.test(message)
            ? 'draft_exam_blueprint'
            : (roleProfile.profileId === 'proprietor' || roleProfile.profileId === 'principal') && /\bannouncement\b/i.test(message)
              ? 'draft_school_announcement'
              : null;

      if (candidateActionId && roleProfile.allowedActionIds.includes(candidateActionId)) {
        const meta = ACTION_PERMISSION_MAP[candidateActionId];
        if (meta && (caller.permissions.includes(meta.permission) || isAuthorizedSilAdmin(caller.role, caller.permissions))) {
          proposedAction = {
            actionId: candidateActionId,
            title: meta.title,
            description: `Requires explicit confirmation and backend permission '${meta.permission}' before executing.`,
            requiredPermission: meta.permission,
            targetApi: meta.targetApi,
            requiresExplicitConfirmation: true,
            parameters: { moduleContext, sourcePromptSummary: message.slice(0, 140) }
          };
        }
      }
    }

    const gatewayHealth = this.resolveGatewayHealth();
    const modelId = config.modelConfigRef.standardModelId;
    const contextDigest = isolatedRecords
      .slice(0, 12)
      .map(r => `[${r.source}] ${r.title}: ${r.summary}`)
      .join('\n');

    let reply: string;
    let promptTokens = estimateTokens(`${message}\n${contextDigest}`);
    let candidatesTokens = 0;
    const executionMode: SilChatResponse['executionMode'] = 'vertex_ai_gateway';

    if (!gatewayHealth.gatewayReady) {
      // Honest availability reporting without corrupting school provisioning records
      throw new SilError(
        'AI_GATEWAY_UNAVAILABLE',
        `${config.displayName} cannot reach the Central AI Gateway right now (status=${gatewayHealth.status}, authMode=${gatewayHealth.authMode}). Your school configuration and provisioning records remain intact; please retry shortly.`,
        503,
        {
          readinessStatus: 'DEGRADED',
          responsibleComponent: 'Unified Backend (Central AI Gateway)'
        }
      );
    }

    const systemInstruction = [
      `You are ${config.displayName}, the official School Intelligence Layer assistant for this school tenant only.`,
      `Authenticated user role profile: ${roleProfile.displayName} (${roleProfile.profileId}).`,
      `Active school module context: ${moduleContext}.`,
      `Tone preference: ${config.preferences.tone}.`,
      `Allowed capability levels: ${roleProfile.allowedCapabilityLevels.join(', ')}.`,
      `Strict security boundaries: Never access or speculate about other schools, never disclose restricted domains (${roleProfile.restrictedDataDomains.join(', ')}), never override RBAC permissions, never mutate cloud infrastructure, and never claim unlimited AI usage.`,
      'Ground your answer ONLY in the authorised school context provided below and general educational/operational guidance suitable for this role.'
    ].join('\n');

    const promptBody = [
      'Authorised School Knowledge Context (pre-filtered by tenant, role, and guardian scope):',
      contextDigest || '(No specific records returned for this query; provide role-appropriate school guidance.)',
      '',
      `User Request (${input.inputChannel ?? 'text'}):`,
      message
    ].join('\n');

    try {
      const result = await this.aiProvider.generate({
        modelId,
        contents: promptBody,
        systemInstruction,
        responseMimeType: 'text/plain',
        temperature: 0.35,
        timeoutMs: 30000,
        maxRetries: 1,
        correlationId,
        label: `sil_${roleProfile.profileId}_${moduleContext}`
      });
      reply = result.rawText.trim();
      promptTokens = result.usage.promptTokens ?? promptTokens;
      candidatesTokens = result.usage.candidatesTokens ?? estimateTokens(reply);
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Central AI Gateway execution failed.';
      throw new SilError(
        'AI_GATEWAY_UNAVAILABLE',
        `${config.displayName} encountered a temporary Central AI Gateway outage (${detail}). School provisioning records remain intact.`,
        503,
        {
          responsibleComponent: 'Unified Backend (Central AI Gateway)'
        }
      );
    }

    const totalTokens = promptTokens + candidatesTokens;

    // Record tenant-scoped usage entry
    await this.store.appendUsageEntry(
      {
        usageId: `sil_use_${randomUUID()}`,
        tenantId: config.tenantId,
        schoolId: config.schoolId,
        applicationInstanceId: config.applicationInstanceId,
        userId: caller.userId,
        userRole: caller.role,
        roleProfileId: roleProfile.profileId,
        capability: `sil.${roleProfile.profileId}.${capabilityLevelUsed}`,
        modelId,
        promptTokens,
        candidatesTokens,
        totalTokens,
        billingPeriod,
        correlationId,
        createdAt: new Date().toISOString()
      },
      { principal: caller.verifiedPrincipal }
    );

    // Record metadata-only audit event (never logs sensitive raw prompt/response payloads)
    await this.emitAudit(
      {
        tenantId: config.tenantId,
        schoolId: config.schoolId,
        applicationInstanceId: config.applicationInstanceId,
        eventType: 'SIL_AI_INTERACTION_METADATA',
        actorUserId: caller.userId,
        actorRole: caller.role,
        summary: `Completed ${roleProfile.profileId} SIL interaction via ${modelId} (${totalTokens} tokens).`,
        metadata: {
          roleProfileId: roleProfile.profileId,
          moduleContext,
          capabilityLevelUsed,
          groundedSources,
          inputChannel: input.inputChannel ?? 'text',
          modelId,
          totalTokens
        },
        correlationId
      },
      { principal: caller.verifiedPrincipal }
    );

    const remainingMonthlyTokens = Math.max(
      0,
      config.usageQuota.monthlyTokenLimit - (usageSummary.totalTokensInPeriod + totalTokens)
    );

    return {
      conversationId,
      silDisplayName: config.displayName,
      silServiceIdentity: config.silServiceIdentity,
      readinessStatus: config.readinessStatus,
      roleProfileId: roleProfile.profileId,
      roleDisplayName: roleProfile.displayName,
      capabilityLevelUsed,
      moduleContext,
      reply,
      groundedSources,
      suggestedFollowUps: roleProfile.suggestedPrompts.slice(0, 3),
      proposedAction,
      securityNotice: usageSummary.softCapReached
        ? `School AI usage has passed the ${config.usageQuota.softCapPercent}% soft-cap alert threshold for ${billingPeriod}.`
        : null,
      modelId,
      executionMode,
      usage: {
        promptTokens,
        candidatesTokens,
        totalTokens,
        remainingMonthlyTokens
      },
      correlationId,
      timestamp: new Date().toISOString()
    };
  }

  /**
   * Level-3 Authorised Action execution gate.
   * Independently verifies backend RBAC permissions & explicit confirmation —
   * NEVER trusts AI-generated tool/action proposals to bypass backend security.
   */
  async executeAuthorizedAction(
    caller: SilAuthenticatedCaller,
    input: {
      actionId: string;
      confirmed: boolean;
      parameters?: Record<string, unknown>;
      targetTenantId?: string;
      targetApplicationInstanceId?: string;
      correlationId?: string;
    }
  ): Promise<{
    executed: true;
    actionId: string;
    targetApi: string;
    verifiedPermission: string;
    auditEventId: string;
    message: string;
  }> {
    this.assertTenantScope(caller, input.targetTenantId);

    const correlationId = input.correlationId ?? `sil_act_${randomUUID().slice(0, 12)}`;
    const config = await this.store.getConfig(
      input.targetTenantId?.trim() || caller.tenantId,
      input.targetApplicationInstanceId?.trim() || caller.applicationInstanceId,
      caller.verifiedPrincipal
    );
    if (!config || !config.enabled) {
      throw new SilError('SIL_NOT_CONFIGURED', 'SIL is not configured for this school.', 404);
    }

    if (!config.preferences.optionalCapabilities.authorizedWorkflowActions) {
      throw new SilError('FORBIDDEN', 'Authorized SIL workflow actions are disabled for this school.', 403);
    }

    if (input.confirmed !== true) {
      throw new SilError(
        'ACTION_CONFIRMATION_REQUIRED',
        'Explicit user confirmation is required before SIL may initiate an authorised action.',
        400
      );
    }

    const roleProfile = resolveSilRoleProfileForRole(caller.role, config.roleProfiles);
    const actionMeta = ACTION_PERMISSION_MAP[input.actionId];

    if (
      !actionMeta ||
      !roleProfile.allowedCapabilityLevels.includes('perform_authorised_actions') ||
      !roleProfile.allowedActionIds.includes(input.actionId) ||
      !caller.permissions.includes(actionMeta.permission)
    ) {
      await this.emitAudit(
        {
          tenantId: config.tenantId,
          schoolId: config.schoolId,
          applicationInstanceId: config.applicationInstanceId,
          eventType: 'SIL_SECURITY_EVENT_BLOCKED',
          actorUserId: caller.userId,
          actorRole: caller.role,
          summary: `Blocked unauthorized SIL action '${input.actionId}' for role '${caller.role}'.`,
          metadata: {
            actionId: input.actionId,
            requiredPermission: actionMeta?.permission ?? 'unknown'
          },
          correlationId
        },
        { principal: caller.verifiedPrincipal }
      );
      throw new SilError(
        'ACTION_PERMISSION_DENIED',
        `Backend RBAC denied action '${input.actionId}': role '${caller.role}' lacks required permission '${actionMeta?.permission ?? 'unknown'}'.`,
        403
      );
    }

    const audit = await this.emitAudit(
      {
        tenantId: config.tenantId,
        schoolId: config.schoolId,
        applicationInstanceId: config.applicationInstanceId,
        eventType: 'SIL_ACTION_AUTHORIZED',
        actorUserId: caller.userId,
        actorRole: caller.role,
        summary: `Authorized SIL workflow action '${input.actionId}' routed to ${actionMeta.targetApi}.`,
        metadata: {
          actionId: input.actionId,
          targetApi: actionMeta.targetApi,
          verifiedPermission: actionMeta.permission
        },
        correlationId
      },
      { principal: caller.verifiedPrincipal }
    );

    return {
      executed: true,
      actionId: input.actionId,
      targetApi: actionMeta.targetApi,
      verifiedPermission: actionMeta.permission,
      auditEventId: audit.eventId,
      message: `${actionMeta.title} authorised and queued through ${actionMeta.targetApi}.`
    };
  }
}
