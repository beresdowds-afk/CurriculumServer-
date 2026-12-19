/**
 * School Intelligence Layer (SIL) — Shared Contracts
 *
 * Mandatory, school-branded, role-aware AI capability provisioned automatically
 * for every Curriculum Server school instance through CFIPRE and the existing
 * Provisioning Orchestrator.
 */

export const SIL_TEMPLATE_ID = 'school_intelligence_layer' as const;
export const SIL_CONFIG_VERSION = '1.0.0' as const;
export const SUPPORTED_SIL_CONFIG_VERSIONS = ['1.0.0'] as const;

export type SilReadinessState =
  | 'NOT_CONFIGURED'
  | 'CONFIGURING'
  | 'PENDING_VERIFICATION'
  | 'READY'
  | 'DEGRADED'
  | 'BLOCKED'
  | 'FAILED';

export type SilCapabilityLevel =
  | 'understand_and_explain'
  | 'analyse_and_recommend'
  | 'perform_authorised_actions';

export type SilRoleProfileId =
  | 'proprietor'
  | 'principal'
  | 'vice_principal'
  | 'teacher'
  | 'student'
  | 'parent_guardian'
  | 'bursar_finance'
  | 'examination_officer'
  | 'librarian'
  | 'ict_administrator'
  | 'logistics_boarding_transport'
  | 'staff_general';

export type SilKnowledgeSourceId =
  | 'school_profile'
  | 'curriculum_subjects'
  | 'school_policies'
  | 'timetables'
  | 'approved_textbooks'
  | 'academic_records'
  | 'school_announcements'
  | 'operational_records'
  | 'financial_summaries'
  | 'exam_and_cbt_bank'
  | 'library_catalog'
  | 'logistics_transport_boarding';

export type SilModuleContextId =
  | 'general'
  | 'command_center'
  | 'lesson_planning'
  | 'student_learning'
  | 'parent_portal'
  | 'examinations_cbt'
  | 'finance_bursary'
  | 'library'
  | 'ict_administration'
  | 'logistics_operations';

export interface SilModelConfigurationRef {
  readonly providerId: 'GOOGLE_GEMINI';
  readonly defaultModelTier: 'fast' | 'standard' | 'reasoning';
  readonly fastModelId: string;
  readonly standardModelId: string;
  readonly reasoningModelId: string;
  readonly routingAuthority: 'unified_backend_central_ai_gateway';
}

export interface SilRoleIntelligenceProfile {
  readonly profileId: SilRoleProfileId;
  readonly displayName: string;
  readonly mappedSchoolRoles: readonly string[];
  readonly enabled: boolean;
  readonly allowedCapabilityLevels: readonly SilCapabilityLevel[];
  readonly allowedKnowledgeSources: readonly SilKnowledgeSourceId[];
  readonly restrictedDataDomains: readonly string[];
  readonly requiredPermissions: readonly string[];
  readonly allowedActionIds: readonly string[];
  readonly suggestedPrompts: readonly string[];
  readonly requiresGuardianScope?: boolean;
}

export interface SilKnowledgeContextConfig {
  readonly initialized: boolean;
  readonly isolationBoundary: 'school_tenant_rls';
  readonly schoolId: string;
  readonly tenantId: string;
  readonly enabledSources: readonly SilKnowledgeSourceId[];
  readonly lastInitializedAt: string;
}

export interface SilEntitlementConfig {
  readonly planReference: string;
  readonly commercialModel: 'included_in_subscription' | 'usage_based' | 'premium_allocation';
  readonly entitlementStatus: 'active' | 'grace_period' | 'suspended' | 'invalid';
  readonly unlimitedAllowed: boolean;
  readonly valid: boolean;
  readonly expiresAt?: string | null;
}

export interface SilUsageQuotaConfig {
  readonly dailyRequestLimit: number;
  readonly monthlyTokenLimit: number;
  readonly softCapPercent: number;
  readonly maxConcurrentRequests: number;
}

export interface SilAuditConfig {
  readonly enabled: boolean;
  readonly retainMetadataDays: number;
  readonly redactSensitiveContent: true;
  readonly logSecretsProhibited: true;
}

export interface SilSchoolPreferences {
  readonly tone: 'academic_formal' | 'supportive_coach' | 'concise_executive';
  readonly voiceInteractionEnabled: boolean;
  readonly conversationRetentionDays: number;
  readonly optionalCapabilities: {
    readonly studentStudyTutor: boolean;
    readonly parentProgressAssistant: boolean;
    readonly teacherLessonCopilot: boolean;
    readonly executiveAnalyticsBriefs: boolean;
    readonly authorizedWorkflowActions: boolean;
  };
}

/**
 * Mandatory SIL section included in the standard school provisioning blueprint
 * (ApplicationBuilderConfigurationV1.schoolIntelligenceLayer).
 */
export interface SilBlueprintSection {
  readonly templateId: typeof SIL_TEMPLATE_ID;
  readonly templateVersion: string;
  readonly mandatory: true;
  readonly enabled: boolean;
  readonly defaultDisplayName: string;
  readonly configVersion: string;
  readonly aiGatewayServiceId: 'central_ai_gateway';
  readonly modelConfigRef: SilModelConfigurationRef;
  readonly knowledgeContextScope: 'school_tenant_isolated';
  readonly enabledKnowledgeSources: readonly SilKnowledgeSourceId[];
  readonly configuredRoleProfiles: readonly SilRoleProfileId[];
  readonly permissionAuthority: 'school_rbac_production_role_permissions';
  readonly entitlementModel: SilEntitlementConfig['commercialModel'];
  readonly quotaDefaults: SilUsageQuotaConfig;
  readonly auditEnabled: true;
}

/**
 * Authoritative per-school SIL configuration record persisted in the School
 * Provisioning Repository (production.school_sil_configurations).
 */
export interface SchoolSilConfiguration {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  /** Immutable technical identity — NEVER changed by display-name edits. */
  readonly silServiceIdentity: string;
  readonly enabled: boolean;
  readonly displayName: string;
  readonly defaultDisplayName: string;
  readonly configVersion: string;
  readonly aiGatewayServiceId: 'central_ai_gateway';
  readonly modelConfigRef: SilModelConfigurationRef;
  readonly knowledgeContext: SilKnowledgeContextConfig;
  readonly roleProfiles: readonly SilRoleIntelligenceProfile[];
  readonly permissionAuthority: 'school_rbac_production_role_permissions';
  readonly entitlement: SilEntitlementConfig;
  readonly usageQuota: SilUsageQuotaConfig;
  readonly auditConfig: SilAuditConfig;
  readonly preferences: SilSchoolPreferences;
  readonly readinessStatus: SilReadinessState;
  readonly lastReadinessVerifiedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

export type SilReadinessCheckId =
  | 'sil_config_exists'
  | 'sil_enabled'
  | 'tenant_id_match'
  | 'school_identity_associated'
  | 'display_name_valid'
  | 'config_version_supported'
  | 'ai_gateway_configured'
  | 'model_config_available'
  | 'role_profiles_configured'
  | 'role_permissions_bound'
  | 'knowledge_context_initialised'
  | 'entitlement_valid'
  | 'usage_quota_present'
  | 'audit_active'
  | 'backend_dependencies_registered';

export interface SilReadinessCheckItem {
  readonly checkId: SilReadinessCheckId;
  readonly title: string;
  readonly mandatory: boolean;
  readonly passed: boolean;
  readonly severity: 'blocking' | 'warning';
  readonly responsibleComponent:
    | 'Tenant/Feature Provisioning'
    | 'School Provisioning Repository'
    | 'Unified Backend (Central AI Gateway)'
    | 'Commercial Platform Engine'
    | 'Central IAM / School RBAC'
    | 'Audit Ledger'
    | 'CFIPRE';
  readonly detail: string;
  readonly remediation: string | null;
}

export interface SilReadinessAssessment {
  readonly assessmentId: string;
  readonly status: SilReadinessState;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly silConfigVersion: string | null;
  readonly verifiedAt: string;
  readonly passed: boolean;
  readonly acceptedByPolicy: boolean;
  readonly checks: readonly SilReadinessCheckItem[];
  readonly failedChecks: readonly SilReadinessCheckItem[];
  readonly warningChecks: readonly SilReadinessCheckItem[];
  readonly remediationInstructions: readonly string[];
  readonly correlationId: string;
}

export type SilAuditEventType =
  | 'SIL_CREATED'
  | 'SIL_CONFIGURED'
  | 'SIL_DISPLAY_NAME_CHANGED'
  | 'SIL_ROLE_PROFILES_UPDATED'
  | 'SIL_PERMISSIONS_UPDATED'
  | 'SIL_KNOWLEDGE_SOURCES_UPDATED'
  | 'SIL_ENTITLEMENT_UPDATED'
  | 'SIL_READINESS_VERIFIED'
  | 'SIL_ADMIN_SETTINGS_UPDATED'
  | 'SIL_AI_INTERACTION_METADATA'
  | 'SIL_ACTION_AUTHORIZED'
  | 'SIL_SECURITY_EVENT_BLOCKED';

export interface SilAuditEventRecord {
  readonly eventId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly eventType: SilAuditEventType;
  readonly actorUserId: string;
  readonly actorRole: string;
  readonly summary: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly correlationId: string;
  readonly createdAt: string;
}

export interface SilUsageLedgerEntry {
  readonly usageId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly userId: string;
  readonly userRole: string;
  readonly roleProfileId: SilRoleProfileId;
  readonly capability: string;
  readonly modelId: string;
  readonly promptTokens: number;
  readonly candidatesTokens: number;
  readonly totalTokens: number;
  readonly billingPeriod: string;
  readonly correlationId: string;
  readonly createdAt: string;
}

export interface SilUsageSummary {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly billingPeriod: string;
  readonly totalRequestsToday: number;
  readonly totalRequestsInPeriod: number;
  readonly totalTokensInPeriod: number;
  readonly dailyRequestLimit: number;
  readonly monthlyTokenLimit: number;
  readonly softCapPercent: number;
  readonly softCapReached: boolean;
  readonly quotaExceeded: boolean;
  readonly unlimitedAllowed: boolean;
  readonly entitlementStatus: SilEntitlementConfig['entitlementStatus'];
  readonly byRole: Readonly<Record<string, { requests: number; tokens: number }>>;
}

export interface SilAuthorizedActionProposal {
  readonly actionId: string;
  readonly title: string;
  readonly description: string;
  readonly requiredPermission: string;
  readonly targetApi: string;
  readonly requiresExplicitConfirmation: true;
  readonly parameters: Readonly<Record<string, unknown>>;
}

export interface SilChatResponse {
  readonly conversationId: string;
  readonly silDisplayName: string;
  readonly silServiceIdentity: string;
  readonly readinessStatus: SilReadinessState;
  readonly roleProfileId: SilRoleProfileId;
  readonly roleDisplayName: string;
  readonly capabilityLevelUsed: SilCapabilityLevel;
  readonly moduleContext: SilModuleContextId;
  readonly reply: string;
  readonly groundedSources: readonly SilKnowledgeSourceId[];
  readonly suggestedFollowUps: readonly string[];
  readonly proposedAction: SilAuthorizedActionProposal | null;
  readonly securityNotice: string | null;
  readonly modelId: string;
  readonly executionMode: 'vertex_ai_gateway' | 'gateway_degraded_notice';
  readonly usage: {
    readonly promptTokens: number;
    readonly candidatesTokens: number;
    readonly totalTokens: number;
    readonly remainingMonthlyTokens: number;
  };
  readonly correlationId: string;
  readonly timestamp: string;
}
