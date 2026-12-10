export const REUSABLE_FEATURE_IDS = [
  'adaptive_remedial_engine',
  'ai_curriculum_advisor',
  'secure_cbt_lockdown',
  'bursary_psp_multi_split',
  'parent_ward_security_hub'
] as const;

export type ReusableFeatureId = (typeof REUSABLE_FEATURE_IDS)[number];

export const FEATURE_LIFECYCLE_STATES = [
  'available',
  'installed',
  'configured',
  'entitled',
  'enabled',
  'operational',
  'degraded',
  'suspended',
  'disabled'
] as const;

export type FeatureLifecycleState = (typeof FEATURE_LIFECYCLE_STATES)[number];

export interface AdaptiveRemedialConfigSettings {
  masteryThresholdPercent: number;
  maxAttemptsBeforeEscalation: number;
  requireTeacherInterventionApproval: boolean;
  enableAiInterventionDrafts: boolean;
  reassessmentCooldownHours: number;
  allowMasteryOverrideWithAudit: boolean;
}

export interface AiCurriculumAdvisorConfigSettings {
  curriculumStandard: 'NERDC' | 'WAEC' | 'NECO' | 'CAMBRIDGE' | 'CUSTOM';
  defaultModelTier: 'fast' | 'standard' | 'reasoning';
  monthlyTokenBudget: number;
  softCapPercent: number;
  requireTeacherReviewForLessonDrafts: boolean;
  enableStudentPolicyTutor: boolean;
  requireParentConsentForMinorTutoring: boolean;
}

export interface SecureCbtLockdownConfigSettings {
  enforceFullscreenKiosk: boolean;
  maxFocusViolationsBeforeFlag: number;
  maxFocusViolationsBeforeTerminate: number;
  heartbeatIntervalSeconds: number;
  autosaveIntervalSeconds: number;
  graceSubmitWindowSeconds: number;
  requireDualReleaseApproval: boolean;
  managedKioskRequiredForHighStakes: boolean;
}

export interface BursaryPspMultiSplitConfigSettings {
  currency: 'NGN' | 'GHS' | 'KES' | 'USD';
  enabledProviders: Array<'paystack' | 'flutterwave' | 'opay'>;
  proprietorApprovalRequired: true;
  requireBalancedDoubleEntry: true;
  requireExternalPspSplitForMultiBeneficiary: boolean;
  allowInstallmentPlans: boolean;
  allowPartialPayments: boolean;
}

export interface ParentWardSecurityHubConfigSettings {
  requireVerifiedGuardianBinding: boolean;
  requirePickupPin: boolean;
  defaultPassTtlMinutes: number;
  maxPassUses: number;
  enableEmergencyReleaseOverride: boolean;
  dispatchSecurityAlertsViaCmag: boolean;
  defaultGuardianPermissions: {
    viewAcademics: boolean;
    viewAttendance: boolean;
    viewBehavior: boolean;
    viewMedicalSummary: boolean;
    viewFinanceAndReceipts: boolean;
    receiveCommunications: boolean;
    manageConsent: boolean;
    authorizePickup: boolean;
  };
}

export type ReusableFeatureSettingsMap = {
  adaptive_remedial_engine: AdaptiveRemedialConfigSettings;
  ai_curriculum_advisor: AiCurriculumAdvisorConfigSettings;
  secure_cbt_lockdown: SecureCbtLockdownConfigSettings;
  bursary_psp_multi_split: BursaryPspMultiSplitConfigSettings;
  parent_ward_security_hub: ParentWardSecurityHubConfigSettings;
};

export interface FeatureExternalDependencyStatus {
  dependencyKey: string;
  label: string;
  requiredForLiveTraffic: boolean;
  configured: boolean;
  status: 'ready' | 'unconfigured' | 'advisory';
  detail: string;
}

export interface FeatureReadinessReport {
  featureId: ReusableFeatureId;
  templateId: string;
  templateVersion: string;
  registryReady: boolean;
  migrationsVerified: boolean;
  routesVerified: boolean;
  authorizationVerified: boolean;
  operationalState: 'operational' | 'degraded' | 'unavailable';
  externalDependencies: FeatureExternalDependencyStatus[];
  honestLimitations: string[];
  checkedAt: string;
}

export interface InstanceFeatureRecord {
  tenantId: string;
  applicationInstanceId: string;
  schoolId: string | null;
  featureId: ReusableFeatureId;
  templateId: string;
  templateVersion: string;
  lifecycleState: FeatureLifecycleState;
  entitled: boolean;
  enabled: boolean;
  config: Record<string, unknown>;
  configVersion: number;
  dependencySnapshot: string[];
  readinessEvidence: string[];
  degradedReason: string | null;
  suspendedReason: string | null;
  retentionPolicyOnDisable: 'preserve_tenant_data_read_locked' | 'preserve_for_audit';
  installedAt: string | null;
  configuredAt: string | null;
  activatedAt: string | null;
  updatedAt: string;
}

export interface InstanceFeatureTransitionEvent {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  featureId: ReusableFeatureId;
  fromState: FeatureLifecycleState | null;
  toState: FeatureLifecycleState;
  action:
    | 'install'
    | 'configure'
    | 'entitle'
    | 'enable'
    | 'mark_operational'
    | 'mark_degraded'
    | 'suspend'
    | 'disable'
    | 'upgrade'
    | 'deprovision';
  actorUserId: string | null;
  reason: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export function isReusableFeatureId(value: string): value is ReusableFeatureId {
  return (REUSABLE_FEATURE_IDS as readonly string[]).includes(value);
}
