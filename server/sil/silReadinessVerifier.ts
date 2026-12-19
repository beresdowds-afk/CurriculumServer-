/**
 * Authoritative CFIPRE School Intelligence Layer (SIL) Readiness Verifier
 *
 * Evaluates all 15 mandatory SIL readiness checks without requiring unnecessary
 * live Gemini generation requests, using configuration, dependency, entitlement,
 * RBAC, audit, and Central AI Gateway health checks.
 *
 * CFIPRE remains the sole readiness authority — AI recommendations can NEVER
 * override CFIPRE readiness decisions.
 */

import { randomUUID } from 'node:crypto';
import type { AiGatewayHealthStatus } from '../../packages/shared-types/src/aiGatewayContracts';
import {
  SUPPORTED_SIL_CONFIG_VERSIONS,
  type SchoolSilConfiguration,
  type SilReadinessAssessment,
  type SilReadinessCheckItem,
  type SilReadinessState
} from '../../packages/shared-types/src/schoolIntelligenceLayer';
import { ALLOWED_GEMINI_MODELS, resolveGeminiRuntimeConfig } from '../ai/modelConfig';
import { PERMISSIONS } from '../authorization/permissions';
import { validateSilDisplayName } from './silNamingAndProfiles';

export interface EvaluateSilReadinessInput {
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
  readonly nowIso?: string;
  readonly env?: NodeJS.ProcessEnv;
}

const VALID_PERMISSION_SET = new Set<string>(Object.values(PERMISSIONS));
const MANDATORY_CORE_PROFILES = ['proprietor', 'principal', 'teacher', 'student', 'parent_guardian'] as const;

export function evaluateSilReadiness(input: EvaluateSilReadinessInput): SilReadinessAssessment {
  const verifiedAt = input.nowIso ?? new Date().toISOString();
  const correlationId = input.correlationId ?? `sil_ready_${randomUUID().slice(0, 12)}`;
  const assessmentId = `cfipre_sil_ready_${randomUUID()}`;
  const cfg = input.silConfig ?? null;

  const checks: SilReadinessCheckItem[] = [];
  const runtimeCfg = resolveGeminiRuntimeConfig(input.env ?? process.env);

  // 1. SIL configuration exists
  const existsOk = Boolean(cfg);
  checks.push({
    checkId: 'sil_config_exists',
    title: 'SIL configuration exists',
    mandatory: true,
    passed: existsOk,
    severity: 'blocking',
    responsibleComponent: 'Tenant/Feature Provisioning',
    detail: existsOk
      ? `Authoritative SIL configuration '${cfg!.id}' found for instance '${input.applicationInstanceId}'.`
      : `No SIL configuration record exists for tenant '${input.tenantId}' / instance '${input.applicationInstanceId}'.`,
    remediation: existsOk
      ? null
      : 'Run Tenant/Feature Provisioning via the Provisioning Orchestrator to initialize the mandatory SIL configuration.'
  });

  // 2. SIL is enabled for the school
  const enabledOk = Boolean(cfg && cfg.enabled === true);
  checks.push({
    checkId: 'sil_enabled',
    title: 'SIL enabled for school',
    mandatory: true,
    passed: enabledOk,
    severity: 'blocking',
    responsibleComponent: 'Tenant/Feature Provisioning',
    detail: enabledOk
      ? 'SIL is enabled as a mandatory standard school capability.'
      : 'SIL is missing or disabled for this school instance.',
    remediation: enabledOk
      ? null
      : 'Enable mandatory SIL capability in the school provisioning blueprint and re-verify readiness.'
  });

  // 3. School tenant ID matches provisioning tenant
  const tenantMatchOk = Boolean(
    cfg &&
      cfg.tenantId.trim() &&
      input.tenantId.trim() &&
      cfg.tenantId.trim().toLowerCase() === input.tenantId.trim().toLowerCase()
  );
  checks.push({
    checkId: 'tenant_id_match',
    title: 'School tenant ID matches provisioning tenant',
    mandatory: true,
    passed: tenantMatchOk,
    severity: 'blocking',
    responsibleComponent: 'School Provisioning Repository',
    detail: tenantMatchOk
      ? `SIL tenant '${cfg!.tenantId}' matches provisioning tenant '${input.tenantId}'.`
      : `Tenant mismatch: SIL tenant '${cfg?.tenantId ?? 'none'}' does not match provisioning tenant '${input.tenantId}'.`,
    remediation: tenantMatchOk
      ? null
      : 'Repair tenant association in School Provisioning Repository so SIL is strictly scoped to the provisioning tenant.'
  });

  // 4. School identity is correctly associated
  const schoolMatchOk = Boolean(
    cfg &&
      cfg.schoolId.trim() &&
      input.schoolId.trim() &&
      cfg.schoolId.trim().toLowerCase() === input.schoolId.trim().toLowerCase() &&
      cfg.silServiceIdentity.trim().startsWith('sil:')
  );
  checks.push({
    checkId: 'school_identity_associated',
    title: 'School identity & immutable SIL service identity associated',
    mandatory: true,
    passed: schoolMatchOk,
    severity: 'blocking',
    responsibleComponent: 'School Provisioning Repository',
    detail: schoolMatchOk
      ? `School '${cfg!.schoolId}' bound to technical identity '${cfg!.silServiceIdentity}'.`
      : `School identity association is missing or mismatched (expected '${input.schoolId}', got '${cfg?.schoolId ?? 'none'}').`,
    remediation: schoolMatchOk
      ? null
      : 'Bind the SIL record to the authoritative school ID and immutable sil:<tenantId>:<instanceId> identity.'
  });

  // 5. SIL display name is present and valid
  const nameValidation = cfg ? validateSilDisplayName(cfg.displayName) : { valid: false, normalizedName: '', errors: ['Missing SIL configuration.'] };
  checks.push({
    checkId: 'display_name_valid',
    title: 'SIL display name present and policy-compliant',
    mandatory: true,
    passed: nameValidation.valid,
    severity: 'blocking',
    responsibleComponent: 'Tenant/Feature Provisioning',
    detail: nameValidation.valid
      ? `Display name '${nameValidation.normalizedName}' validated against school naming policy.`
      : `Invalid SIL display name: ${nameValidation.errors.join(' ')}`,
    remediation: nameValidation.valid
      ? null
      : 'Assign a compliant school-specific SIL display name (3–60 characters, non-reserved) in SIL Settings.'
  });

  // 6. SIL configuration version is supported
  const versionOk = Boolean(
    cfg && (SUPPORTED_SIL_CONFIG_VERSIONS as readonly string[]).includes(cfg.configVersion)
  );
  checks.push({
    checkId: 'config_version_supported',
    title: 'SIL configuration version supported',
    mandatory: true,
    passed: versionOk,
    severity: 'blocking',
    responsibleComponent: 'CFIPRE',
    detail: versionOk
      ? `SIL configuration version '${cfg!.configVersion}' is supported.`
      : `Unsupported or missing SIL configuration version '${cfg?.configVersion ?? 'none'}'.`,
    remediation: versionOk
      ? null
      : `Upgrade or re-provision SIL configuration to supported version (${SUPPORTED_SIL_CONFIG_VERSIONS.join(', ')}).`
  });

  // 7. Central AI gateway configuration is present (and health evaluated)
  const gatewayConfiguredInRecord = Boolean(
    cfg && cfg.aiGatewayServiceId === 'central_ai_gateway'
  );
  const gatewayLiveHealthProvided = Boolean(input.aiGatewayHealth);
  const gatewayOperational = gatewayLiveHealthProvided
    ? Boolean(input.aiGatewayHealth?.gatewayReady)
    : runtimeCfg.authMode !== 'unconfigured' || !runtimeCfg.isProduction;

  // Missing central_ai_gateway binding is ALWAYS blocking; temporary outage when configured may be degraded if policy permits
  const gatewayOk = gatewayConfiguredInRecord && gatewayOperational;
  const gatewayTemporaryOutage = gatewayConfiguredInRecord && !gatewayOperational;
  checks.push({
    checkId: 'ai_gateway_configured',
    title: 'Central AI gateway binding & availability',
    mandatory: !gatewayTemporaryOutage || !input.allowDegradedByPolicy,
    passed: gatewayOk,
    severity: gatewayTemporaryOutage && input.allowDegradedByPolicy ? 'warning' : 'blocking',
    responsibleComponent: 'Unified Backend (Central AI Gateway)',
    detail: gatewayOk
      ? `Central AI Gateway ('central_ai_gateway') configured and available (authMode=${input.aiGatewayHealth?.authMode ?? runtimeCfg.authMode}).`
      : gatewayTemporaryOutage
        ? `Central AI Gateway is configured but currently unavailable/degraded (authMode=${input.aiGatewayHealth?.authMode ?? runtimeCfg.authMode}).`
        : 'Central AI Gateway binding (central_ai_gateway) is missing from SIL configuration.',
    remediation: gatewayOk
      ? null
      : gatewayTemporaryOutage
        ? 'Restore Unified Backend Central AI Gateway / Vertex AI runtime connectivity and re-run CFIPRE SIL verification.'
        : 'Bind SIL to central_ai_gateway through Tenant/Feature Provisioning; never create per-school Gemini credentials.'
  });

  // 8. Required model configuration is available
  const modelRef = cfg?.modelConfigRef;
  const modelOk = Boolean(
    modelRef &&
      modelRef.providerId === 'GOOGLE_GEMINI' &&
      modelRef.routingAuthority === 'unified_backend_central_ai_gateway' &&
      ALLOWED_GEMINI_MODELS.has(modelRef.standardModelId) &&
      ALLOWED_GEMINI_MODELS.has(modelRef.fastModelId) &&
      ALLOWED_GEMINI_MODELS.has(modelRef.reasoningModelId)
  );
  checks.push({
    checkId: 'model_config_available',
    title: 'Approved Gemini / Vertex AI model configuration available',
    mandatory: true,
    passed: modelOk,
    severity: 'blocking',
    responsibleComponent: 'Unified Backend (Central AI Gateway)',
    detail: modelOk
      ? `Approved Gemini models configured (fast=${modelRef!.fastModelId}, standard=${modelRef!.standardModelId}, reasoning=${modelRef!.reasoningModelId}).`
      : 'Required Gemini/Vertex AI model configuration is missing or references an unapproved model.',
    remediation: modelOk
      ? null
      : 'Configure approved Gemini model references from server/ai/modelConfig.ts via Central AI Gateway.'
  });

  // 9. Role intelligence profiles are configured
  const enabledProfiles = (cfg?.roleProfiles ?? []).filter(p => p.enabled);
  const enabledProfileIds = new Set(enabledProfiles.map(p => p.profileId));
  const missingCoreProfiles = MANDATORY_CORE_PROFILES.filter(id => !enabledProfileIds.has(id));
  const roleProfilesOk = enabledProfiles.length >= MANDATORY_CORE_PROFILES.length && missingCoreProfiles.length === 0;
  checks.push({
    checkId: 'role_profiles_configured',
    title: 'School role intelligence profiles configured',
    mandatory: true,
    passed: roleProfilesOk,
    severity: 'blocking',
    responsibleComponent: 'Tenant/Feature Provisioning',
    detail: roleProfilesOk
      ? `${enabledProfiles.length} role intelligence profiles active (including proprietor, principal, teacher, student, parent_guardian).`
      : `Missing mandatory school role intelligence profiles: [${missingCoreProfiles.join(', ')}].`,
    remediation: roleProfilesOk
      ? null
      : 'Initialize standard school role intelligence profiles during provisioning before activating the school.'
  });

  // 10. Role permissions reference existing school authorisation system
  const invalidPermissionRefs: string[] = [];
  for (const profile of cfg?.roleProfiles ?? []) {
    for (const perm of profile.requiredPermissions) {
      if (!VALID_PERMISSION_SET.has(perm)) {
        invalidPermissionRefs.push(`${profile.profileId}:${perm}`);
      }
    }
  }
  const rolePermsOk = Boolean(
    cfg &&
      cfg.permissionAuthority === 'school_rbac_production_role_permissions' &&
      cfg.roleProfiles.length > 0 &&
      invalidPermissionRefs.length === 0
  );
  checks.push({
    checkId: 'role_permissions_bound',
    title: 'Role permissions bound to existing school RBAC authority',
    mandatory: true,
    passed: rolePermsOk,
    severity: 'blocking',
    responsibleComponent: 'Central IAM / School RBAC',
    detail: rolePermsOk
      ? 'All role intelligence profiles bind cleanly to existing production.role_permissions codes.'
      : `Invalid or unbound RBAC permission references detected: [${invalidPermissionRefs.join(', ') || 'missing authority binding'}].`,
    remediation: rolePermsOk
      ? null
      : 'Bind SIL role profiles strictly to canonical PERMISSIONS in server/authorization/permissions.ts.'
  });

  // 11. School knowledge context is initialised
  const knowledgeOk = Boolean(
    cfg &&
      cfg.knowledgeContext.initialized === true &&
      cfg.knowledgeContext.isolationBoundary === 'school_tenant_rls' &&
      cfg.knowledgeContext.tenantId.toLowerCase() === input.tenantId.toLowerCase() &&
      cfg.knowledgeContext.schoolId.toLowerCase() === input.schoolId.toLowerCase() &&
      cfg.knowledgeContext.enabledSources.length > 0
  );
  checks.push({
    checkId: 'knowledge_context_initialised',
    title: 'Tenant-isolated school knowledge context initialised',
    mandatory: true,
    passed: knowledgeOk,
    severity: 'blocking',
    responsibleComponent: 'Tenant/Feature Provisioning',
    detail: knowledgeOk
      ? `School knowledge context initialised with ${cfg!.knowledgeContext.enabledSources.length} tenant-isolated source(s).`
      : 'School knowledge context is uninitialised, empty, or not bound to the school tenant boundary.',
    remediation: knowledgeOk
      ? null
      : 'Initialise the school-scoped SIL knowledge context referencing authoritative school repositories.'
  });

  // 12. Subscription or AI entitlement configuration is valid
  const entitlementOk = Boolean(
    cfg &&
      cfg.entitlement.valid === true &&
      (cfg.entitlement.entitlementStatus === 'active' || cfg.entitlement.entitlementStatus === 'grace_period') &&
      Boolean(cfg.entitlement.planReference?.trim())
  );
  checks.push({
    checkId: 'entitlement_valid',
    title: 'Commercial subscription & AI entitlement valid',
    mandatory: true,
    passed: entitlementOk,
    severity: 'blocking',
    responsibleComponent: 'Commercial Platform Engine',
    detail: entitlementOk
      ? `Entitlement active under plan '${cfg!.entitlement.planReference}' (${cfg!.entitlement.commercialModel}).`
      : `Invalid or inactive AI entitlement (status=${cfg?.entitlement.entitlementStatus ?? 'missing'}).`,
    remediation: entitlementOk
      ? null
      : 'Validate the school commercial subscription and AI allowance in the Commercial Platform Engine.'
  });

  // 13. Usage limits or quota configuration are present
  const quota = cfg?.usageQuota;
  const quotaOk = Boolean(
    quota &&
      Number.isInteger(quota.dailyRequestLimit) &&
      quota.dailyRequestLimit > 0 &&
      Number.isInteger(quota.monthlyTokenLimit) &&
      quota.monthlyTokenLimit >= 10000 &&
      quota.softCapPercent >= 50 &&
      quota.softCapPercent <= 100 &&
      quota.maxConcurrentRequests >= 1
  );
  checks.push({
    checkId: 'usage_quota_present',
    title: 'AI usage limits and token quota configured',
    mandatory: true,
    passed: quotaOk,
    severity: 'blocking',
    responsibleComponent: 'Commercial Platform Engine',
    detail: quotaOk
      ? `Quotas active (${quota!.dailyRequestLimit} req/day, ${quota!.monthlyTokenLimit.toLocaleString()} tokens/month, soft cap ${quota!.softCapPercent}%).`
      : 'Required AI usage limits or monthly token quota configuration is missing or invalid.',
    remediation: quotaOk
      ? null
      : 'Configure positive daily request limits, monthly token limits, and soft cap thresholds from the subscription plan.'
  });

  // 14. Audit configuration is active
  const auditOk = Boolean(
    cfg &&
      cfg.auditConfig.enabled === true &&
      cfg.auditConfig.redactSensitiveContent === true &&
      cfg.auditConfig.logSecretsProhibited === true &&
      cfg.auditConfig.retainMetadataDays >= 30
  );
  checks.push({
    checkId: 'audit_active',
    title: 'SIL audit logging & secret redaction active',
    mandatory: true,
    passed: auditOk,
    severity: 'blocking',
    responsibleComponent: 'Audit Ledger',
    detail: auditOk
      ? `SIL metadata audit trail active (${cfg!.auditConfig.retainMetadataDays}-day retention, secrets prohibited).`
      : 'SIL audit logging configuration is missing or disabled.',
    remediation: auditOk
      ? null
      : 'Enable SIL audit configuration with sensitive-content redaction and secret-logging prohibition.'
  });

  // 15. Required backend dependencies are available or correctly registered
  const depsOk = input.backendDependenciesRegistered !== false;
  checks.push({
    checkId: 'backend_dependencies_registered',
    title: 'Required Unified Backend SIL dependencies registered',
    mandatory: true,
    passed: depsOk,
    severity: 'blocking',
    responsibleComponent: 'Unified Backend (Central AI Gateway)',
    detail: depsOk
      ? 'Unified Backend SIL router (/api/v1/sil/*), Central AI Gateway, RBAC middleware, and Audit Ledger are registered.'
      : 'Required Unified Backend SIL service dependencies are unavailable or unregistered.',
    remediation: depsOk
      ? null
      : 'Verify Unified Backend route registration and dependent shared services before retrying CFIPRE verification.'
  });

  const failedChecks = checks.filter(c => !c.passed && c.severity === 'blocking');
  const warningChecks = checks.filter(c => !c.passed && c.severity === 'warning');

  let status: SilReadinessState;
  if (!existsOk) {
    status = 'NOT_CONFIGURED';
  } else if (failedChecks.length === 0 && warningChecks.length === 0) {
    status = 'READY';
  } else if (failedChecks.length === 0 && warningChecks.length > 0) {
    status = 'DEGRADED';
  } else if (
    failedChecks.some(c =>
      c.checkId === 'entitlement_valid' ||
      c.checkId === 'ai_gateway_configured' ||
      c.checkId === 'backend_dependencies_registered' ||
      c.checkId === 'sil_enabled'
    )
  ) {
    status = 'BLOCKED';
  } else {
    status = 'FAILED';
  }

  const passed = status === 'READY';
  const acceptedByPolicy = status === 'READY' || (status === 'DEGRADED' && Boolean(input.allowDegradedByPolicy));
  const remediationInstructions = [...failedChecks, ...warningChecks]
    .map(c => (c.remediation ? `[${c.responsibleComponent}] ${c.remediation}` : null))
    .filter((item): item is string => Boolean(item));

  return {
    assessmentId,
    status,
    tenantId: input.tenantId,
    schoolId: input.schoolId,
    applicationInstanceId: input.applicationInstanceId,
    silConfigVersion: cfg?.configVersion ?? null,
    verifiedAt,
    passed,
    acceptedByPolicy,
    checks,
    failedChecks,
    warningChecks,
    remediationInstructions,
    correlationId
  };
}
