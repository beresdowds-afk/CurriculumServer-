// Versioned application-instance configuration contract shared by the
// Application Builder, the backend validator, the provisioning engine, the
// PostgreSQL application-instance repository, and runtime feature
// authorization. It has no server-only dependencies.
import {
  canonicalFeatureId,
  deriveFeatureReadiness,
  INITIAL_REGISTERED_APPLICATIONS,
  INITIAL_REGISTERED_FEATURES,
  validateProvisionableFeatures
} from './applicationRegistryData';
import { SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE } from '../../packages/shared-types/src/schoolAdministrationTemplate';
import {
  SIRAT_AUTHENTICATION_TEMPLATE,
  validateSiratAuthConfiguration,
  type SiratAuthMethod
} from '../../packages/shared-types/src/schoolInstanceAuthTemplate';
import type { ApplicationBuilderConfigurationV1 } from '../../packages/shared-types/src/apiContracts';
import {
  SIL_CONFIG_VERSION,
  SIL_TEMPLATE_ID,
  SUPPORTED_SIL_CONFIG_VERSIONS,
  type SilBlueprintSection
} from '../../packages/shared-types/src/schoolIntelligenceLayer';
import {
  CANONICAL_CENTRAL_SERVICE_IDS,
  CENTRAL_SHARED_SERVICE_IDS
} from '../../packages/shared-types/src/sharedServiceContracts';
import { isCanonicalFeatureOrFoundationId } from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import {
  getCanonicalFeatureDefinition,
  validateCanonicalFeatureConfiguration
} from './canonicalSchoolFeatureCatalog';
import {
  LOGISTICS_FEATURE_TEMPLATE,
  validateLogisticsFeatureConfiguration
} from './logisticsFeatureTemplate';
import {
  SCHOOL_FINANCE_FEATURE_TEMPLATE,
  validateSchoolFinanceTemplateSettings
} from './schoolFinanceFeatureTemplate';
import { ACADEMIC_RECORDS_FEATURE_TEMPLATE } from './academicRecordsFeatureTemplate';
import { ADAPTIVE_REMEDIAL_CBT_FEATURE_TEMPLATE } from './adaptiveRemedialCbtFeatureTemplate';
import {
  ATTENDANCE_DEVICE_PROVISIONING_TEMPLATE,
  validateAttendanceCapabilityRequest
} from './attendanceDeviceProvisioningTemplate';
import {
  MESSAGING_GATEWAY_FEATURE_TEMPLATE,
  validateMessagingGatewaySettings
} from './messagingGatewayFeatureTemplate';
import {
  ADAPTIVE_REMEDIAL_FEATURE_TEMPLATE,
  validateAdaptiveRemedialSettings
} from './adaptiveRemedialFeatureTemplate';
import {
  AI_CURRICULUM_ADVISOR_FEATURE_TEMPLATE,
  validateAiCurriculumAdvisorSettings
} from './aiCurriculumAdvisorFeatureTemplate';
import {
  SECURE_CBT_LOCKDOWN_FEATURE_TEMPLATE,
  validateSecureCbtLockdownSettings
} from './secureCbtLockdownFeatureTemplate';
import {
  BURSARY_PSP_MULTI_SPLIT_FEATURE_TEMPLATE,
  validateBursaryPspMultiSplitSettings
} from './bursaryPspMultiSplitFeatureTemplate';
import {
  PARENT_WARD_SECURITY_HUB_FEATURE_TEMPLATE,
  validateParentWardSecurityHubSettings
} from './parentWardSecurityHubFeatureTemplate';
import {
  ACADEMIC_ANALYTICS_FEATURE_TEMPLATE,
  LESSON_PLANNING_APPROVAL_TEMPLATE,
  QUESTION_BANK_FEATURE_TEMPLATE,
  STUDENT_REGISTRATION_FEATURE_TEMPLATE,
  TEACHER_DELIVERY_TRACKING_TEMPLATE,
  validateAcademicAnalyticsSettings,
  validateLessonPlanningApprovalSettings,
  validateQuestionBankSettings,
  validateStudentRegistrationSettings,
  validateTeacherDeliveryTrackingSettings
} from './sevenFeatureTemplates';
import {
  HR_MANAGEMENT_FEATURE_TEMPLATE,
  validateHrManagementSettings
} from './hrManagementFeatureTemplate';

export const APPLICATION_CONFIGURATION_CONTRACT_VERSION = 1;

export type DeploymentArchitecture = 'shared_database' | 'dedicated_database' | 'dedicated_infrastructure';

// Architectures the provisioning engine can currently execute.
export const PROVISIONABLE_ARCHITECTURES: readonly DeploymentArchitecture[] = ['shared_database'];

export interface ApplicationTemplateReference {
  templateId: string;
  templateVersion: string;
}

export interface SupportedApplicationTemplate {
  applicationId: string;
  templateId: string;
  versions: string[];
}

export interface ApplicationTemplateRegistration extends SupportedApplicationTemplate {
  status: 'published' | 'draft';
  provisionable: boolean;
  capabilities: readonly string[];
}

export const APPLICATION_TEMPLATE_REGISTRY: readonly ApplicationTemplateRegistration[] = [
  {
    applicationId: 'app_curriculum_flow',
    templateId: 'school-standard',
    versions: ['1'],
    status: 'published',
    provisionable: true,
    capabilities: ['school_identity', 'student_register', 'class_groups', 'staff_records']
  },
  {
    applicationId: 'app_curriculum_flow',
    templateId: SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE.templateId,
    versions: [SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE.templateVersion],
    status: 'draft',
    provisionable: false,
    capabilities: SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE.capabilities
  },
  {
    applicationId: 'app_curriculum_flow',
    templateId: SIRAT_AUTHENTICATION_TEMPLATE.templateId,
    versions: [SIRAT_AUTHENTICATION_TEMPLATE.templateVersion],
    status: SIRAT_AUTHENTICATION_TEMPLATE.status,
    provisionable: SIRAT_AUTHENTICATION_TEMPLATE.provisionable,
    capabilities: [
      'school_instance_identity',
      'google_sso_oidc',
      'cmag_otp_auth',
      'central_iam_verification_bridge',
      'session_refresh_rotation',
      'school_scoped_rbac',
      'parent_ward_access_isolation'
    ]
  }
];

export interface ApplicationFeatureTemplateRegistration {
  applicationId: string;
  featureId: string;
  templateId: string;
  versions: string[];
  status: 'published' | 'draft';
  provisionable: boolean;
}

export const APPLICATION_FEATURE_TEMPLATE_REGISTRY: readonly ApplicationFeatureTemplateRegistration[] = [
  {
    applicationId: 'app_curriculum_flow',
    featureId: LOGISTICS_FEATURE_TEMPLATE.featureId,
    templateId: LOGISTICS_FEATURE_TEMPLATE.templateId,
    versions: [LOGISTICS_FEATURE_TEMPLATE.templateVersion],
    status: 'draft',
    provisionable: false
  },
  {
    applicationId: SCHOOL_FINANCE_FEATURE_TEMPLATE.applicationId,
    featureId: SCHOOL_FINANCE_FEATURE_TEMPLATE.featureId,
    templateId: SCHOOL_FINANCE_FEATURE_TEMPLATE.templateId,
    versions: [SCHOOL_FINANCE_FEATURE_TEMPLATE.templateVersion],
    status: SCHOOL_FINANCE_FEATURE_TEMPLATE.status,
    provisionable: SCHOOL_FINANCE_FEATURE_TEMPLATE.provisionable
  },
  {
    applicationId: ACADEMIC_RECORDS_FEATURE_TEMPLATE.applicationId,
    featureId: ACADEMIC_RECORDS_FEATURE_TEMPLATE.featureId,
    templateId: ACADEMIC_RECORDS_FEATURE_TEMPLATE.templateId,
    versions: [ACADEMIC_RECORDS_FEATURE_TEMPLATE.templateVersion],
    status: ACADEMIC_RECORDS_FEATURE_TEMPLATE.status,
    provisionable: ACADEMIC_RECORDS_FEATURE_TEMPLATE.provisionable
  },
  {
    applicationId: ADAPTIVE_REMEDIAL_CBT_FEATURE_TEMPLATE.applicationId,
    featureId: ADAPTIVE_REMEDIAL_CBT_FEATURE_TEMPLATE.featureId,
    templateId: ADAPTIVE_REMEDIAL_CBT_FEATURE_TEMPLATE.templateId,
    versions: [ADAPTIVE_REMEDIAL_CBT_FEATURE_TEMPLATE.templateVersion],
    status: ADAPTIVE_REMEDIAL_CBT_FEATURE_TEMPLATE.status,
    provisionable: ADAPTIVE_REMEDIAL_CBT_FEATURE_TEMPLATE.provisionable
  },
  {
    applicationId: 'app_curriculum_flow',
    featureId: ATTENDANCE_DEVICE_PROVISIONING_TEMPLATE.featureId,
    templateId: ATTENDANCE_DEVICE_PROVISIONING_TEMPLATE.templateId,
    versions: [ATTENDANCE_DEVICE_PROVISIONING_TEMPLATE.templateVersion],
    status: 'draft',
    provisionable: false
  },
  {
    applicationId: MESSAGING_GATEWAY_FEATURE_TEMPLATE.applicationId,
    featureId: MESSAGING_GATEWAY_FEATURE_TEMPLATE.featureId,
    templateId: MESSAGING_GATEWAY_FEATURE_TEMPLATE.templateId,
    versions: [MESSAGING_GATEWAY_FEATURE_TEMPLATE.templateVersion],
    status: MESSAGING_GATEWAY_FEATURE_TEMPLATE.status,
    provisionable: MESSAGING_GATEWAY_FEATURE_TEMPLATE.provisionable
  },
  {
    applicationId: ADAPTIVE_REMEDIAL_FEATURE_TEMPLATE.applicationId,
    featureId: ADAPTIVE_REMEDIAL_FEATURE_TEMPLATE.featureId,
    templateId: ADAPTIVE_REMEDIAL_FEATURE_TEMPLATE.templateId,
    versions: [ADAPTIVE_REMEDIAL_FEATURE_TEMPLATE.templateVersion],
    status: ADAPTIVE_REMEDIAL_FEATURE_TEMPLATE.status,
    provisionable: ADAPTIVE_REMEDIAL_FEATURE_TEMPLATE.provisionable
  },
  {
    applicationId: AI_CURRICULUM_ADVISOR_FEATURE_TEMPLATE.applicationId,
    featureId: AI_CURRICULUM_ADVISOR_FEATURE_TEMPLATE.featureId,
    templateId: AI_CURRICULUM_ADVISOR_FEATURE_TEMPLATE.templateId,
    versions: [AI_CURRICULUM_ADVISOR_FEATURE_TEMPLATE.templateVersion],
    status: AI_CURRICULUM_ADVISOR_FEATURE_TEMPLATE.status,
    provisionable: AI_CURRICULUM_ADVISOR_FEATURE_TEMPLATE.provisionable
  },
  {
    applicationId: SECURE_CBT_LOCKDOWN_FEATURE_TEMPLATE.applicationId,
    featureId: SECURE_CBT_LOCKDOWN_FEATURE_TEMPLATE.featureId,
    templateId: SECURE_CBT_LOCKDOWN_FEATURE_TEMPLATE.templateId,
    versions: [SECURE_CBT_LOCKDOWN_FEATURE_TEMPLATE.templateVersion],
    status: SECURE_CBT_LOCKDOWN_FEATURE_TEMPLATE.status,
    provisionable: SECURE_CBT_LOCKDOWN_FEATURE_TEMPLATE.provisionable
  },
  {
    applicationId: BURSARY_PSP_MULTI_SPLIT_FEATURE_TEMPLATE.applicationId,
    featureId: BURSARY_PSP_MULTI_SPLIT_FEATURE_TEMPLATE.featureId,
    templateId: BURSARY_PSP_MULTI_SPLIT_FEATURE_TEMPLATE.templateId,
    versions: [BURSARY_PSP_MULTI_SPLIT_FEATURE_TEMPLATE.templateVersion],
    status: BURSARY_PSP_MULTI_SPLIT_FEATURE_TEMPLATE.status,
    provisionable: BURSARY_PSP_MULTI_SPLIT_FEATURE_TEMPLATE.provisionable
  },
  {
    applicationId: PARENT_WARD_SECURITY_HUB_FEATURE_TEMPLATE.applicationId,
    featureId: PARENT_WARD_SECURITY_HUB_FEATURE_TEMPLATE.featureId,
    templateId: PARENT_WARD_SECURITY_HUB_FEATURE_TEMPLATE.templateId,
    versions: [PARENT_WARD_SECURITY_HUB_FEATURE_TEMPLATE.templateVersion],
    status: PARENT_WARD_SECURITY_HUB_FEATURE_TEMPLATE.status,
    provisionable: PARENT_WARD_SECURITY_HUB_FEATURE_TEMPLATE.provisionable
  },
  {
    applicationId: STUDENT_REGISTRATION_FEATURE_TEMPLATE.applicationId,
    featureId: STUDENT_REGISTRATION_FEATURE_TEMPLATE.featureId,
    templateId: STUDENT_REGISTRATION_FEATURE_TEMPLATE.templateId,
    versions: [STUDENT_REGISTRATION_FEATURE_TEMPLATE.templateVersion],
    status: STUDENT_REGISTRATION_FEATURE_TEMPLATE.status,
    provisionable: STUDENT_REGISTRATION_FEATURE_TEMPLATE.provisionable
  },
  {
    applicationId: LESSON_PLANNING_APPROVAL_TEMPLATE.applicationId,
    featureId: LESSON_PLANNING_APPROVAL_TEMPLATE.featureId,
    templateId: LESSON_PLANNING_APPROVAL_TEMPLATE.templateId,
    versions: [LESSON_PLANNING_APPROVAL_TEMPLATE.templateVersion],
    status: LESSON_PLANNING_APPROVAL_TEMPLATE.status,
    provisionable: LESSON_PLANNING_APPROVAL_TEMPLATE.provisionable
  },
  {
    applicationId: TEACHER_DELIVERY_TRACKING_TEMPLATE.applicationId,
    featureId: TEACHER_DELIVERY_TRACKING_TEMPLATE.featureId,
    templateId: TEACHER_DELIVERY_TRACKING_TEMPLATE.templateId,
    versions: [TEACHER_DELIVERY_TRACKING_TEMPLATE.templateVersion],
    status: TEACHER_DELIVERY_TRACKING_TEMPLATE.status,
    provisionable: TEACHER_DELIVERY_TRACKING_TEMPLATE.provisionable
  },
  {
    applicationId: QUESTION_BANK_FEATURE_TEMPLATE.applicationId,
    featureId: QUESTION_BANK_FEATURE_TEMPLATE.featureId,
    templateId: QUESTION_BANK_FEATURE_TEMPLATE.templateId,
    versions: [QUESTION_BANK_FEATURE_TEMPLATE.templateVersion],
    status: QUESTION_BANK_FEATURE_TEMPLATE.status,
    provisionable: QUESTION_BANK_FEATURE_TEMPLATE.provisionable
  },
  {
    applicationId: ACADEMIC_ANALYTICS_FEATURE_TEMPLATE.applicationId,
    featureId: ACADEMIC_ANALYTICS_FEATURE_TEMPLATE.featureId,
    templateId: ACADEMIC_ANALYTICS_FEATURE_TEMPLATE.templateId,
    versions: [ACADEMIC_ANALYTICS_FEATURE_TEMPLATE.templateVersion],
    status: ACADEMIC_ANALYTICS_FEATURE_TEMPLATE.status,
    provisionable: ACADEMIC_ANALYTICS_FEATURE_TEMPLATE.provisionable
  },
  {
    applicationId: HR_MANAGEMENT_FEATURE_TEMPLATE.applicationId,
    featureId: HR_MANAGEMENT_FEATURE_TEMPLATE.featureId,
    templateId: HR_MANAGEMENT_FEATURE_TEMPLATE.templateId,
    versions: [HR_MANAGEMENT_FEATURE_TEMPLATE.templateVersion],
    status: HR_MANAGEMENT_FEATURE_TEMPLATE.status,
    provisionable: HR_MANAGEMENT_FEATURE_TEMPLATE.provisionable
  }
];

export const SUPPORTED_APPLICATION_TEMPLATES: readonly SupportedApplicationTemplate[] =
  APPLICATION_TEMPLATE_REGISTRY.filter(template => template.provisionable);

export type ApplicationInstanceConfiguration = ApplicationBuilderConfigurationV1;

export interface ApplicationConfigurationInput {
  applicationId: string;
  templateId: string;
  templateVersion: string;
  enabledCapabilities: string[];
  centralServiceDependencies?: string[];
  configurationVersion?: number;
  deploymentArchitecture: DeploymentArchitecture;
  featureConfigurations?: ApplicationBuilderConfigurationV1['featureConfigurations'];
  authenticationFoundation?: ApplicationBuilderConfigurationV1['authenticationFoundation'];
  schoolIntelligenceLayer?: Partial<SilBlueprintSection>;
  schoolName?: string;
}

export function validateApplicationInstanceConfiguration(
  value: unknown
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const config = value as Partial<ApplicationInstanceConfiguration> | undefined;
  if (!config || typeof config !== 'object') return { valid: false, errors: ['Configuration is required.'] };
  if (config.contractVersion !== APPLICATION_CONFIGURATION_CONTRACT_VERSION) {
    errors.push(`Unsupported configuration contract version '${String(config.contractVersion)}'.`);
  }
  const application = INITIAL_REGISTERED_APPLICATIONS.find(item => item.appId === config.applicationId);
  if (!application || application.lifecycleStatus !== 'published') {
    errors.push('Application is not a published registry application.');
  } else if (config.applicationVersion !== application.version) {
    errors.push(`Application version '${String(config.applicationVersion)}' is not the registered version.`);
  }
  if (!Number.isInteger(config.configurationVersion) || (config.configurationVersion as number) < 1) {
    errors.push('Configuration version must be a positive integer.');
  }
  if (!config.deploymentArchitecture || !PROVISIONABLE_ARCHITECTURES.includes(config.deploymentArchitecture)) {
    errors.push('Deployment architecture is not provisionable.');
  } else if (config.databaseStrategy?.engine !== 'postgresql' ||
             config.databaseStrategy.isolation !== config.deploymentArchitecture) {
    errors.push('Database strategy does not match the deployment architecture.');
  }

  if (!Array.isArray(config.templates) || config.templates.length === 0) {
    errors.push('At least one template is required.');
  } else {
    for (const template of config.templates) {
      const registration = APPLICATION_TEMPLATE_REGISTRY.find(item =>
        item.applicationId === config.applicationId && item.templateId === template?.templateId
      );
      if (!registration) errors.push(`Unsupported template '${String(template?.templateId)}'.`);
      else if (!registration.versions.includes(template.templateVersion)) {
        errors.push(`Unsupported template version '${String(template.templateVersion)}' for '${template.templateId}'.`);
      } else if (!registration.provisionable || registration.status !== 'published') {
        errors.push(`Template '${template.templateId}' is registered but not provisionable.`);
      }
    }
  }

  if (!Array.isArray(config.enabledCapabilities) || config.enabledCapabilities.length === 0) {
    errors.push('At least one capability must be enabled.');
  } else {
    for (const id of config.enabledCapabilities) {
      const canonical = canonicalFeatureId(id);
      if (canonical !== id) errors.push(`Use canonical capability '${canonical}' instead of '${id}'.`);
    }
    const serviceDependencies = config.centralServiceDependencies;
    if (serviceDependencies !== undefined) {
      if (!Array.isArray(serviceDependencies) ||
          serviceDependencies.some(id => typeof id !== 'string' ||
            (!CENTRAL_SHARED_SERVICE_IDS.includes(id as typeof CENTRAL_SHARED_SERVICE_IDS[number]) &&
              !CANONICAL_CENTRAL_SERVICE_IDS.includes(id as typeof CANONICAL_CENTRAL_SERVICE_IDS[number]))) ||
          new Set(serviceDependencies).size !== serviceDependencies.length) {
        errors.push('Central service dependencies must be unique registered central service identifiers.');
      }
    }
    errors.push(...validateProvisionableFeatures(config.applicationId ?? '', config.enabledCapabilities).errors);
    // The identity capability must never depend on unrelated modules.
    const identity = INITIAL_REGISTERED_FEATURES.find(f => f.featureId === 'feat_school_administration_identity');
    if (identity && identity.dependencies.length > 0) {
      errors.push('School Administration & Identity must not depend on other capabilities.');
    }
    for (const id of config.enabledCapabilities) {
      const registered = INITIAL_REGISTERED_FEATURES.find(f => f.featureId === id);
      const declared = config.capabilityDependencies?.[id];
      if (registered && JSON.stringify([...(declared ?? [])].sort()) !== JSON.stringify([...registered.dependencies].sort())) {
        errors.push(`Declared dependencies for '${id}' do not match the registry.`);
      }
    }

    // Shared Central AI Gateway mandatory & conditional dependency enforcement
    const centralDeps = new Set(config.centralServiceDependencies ?? []);
    if (config.enabledCapabilities.includes('ai_curriculum_advisor') && !centralDeps.has('central_ai_gateway')) {
      errors.push("Feature 'ai_curriculum_advisor' requires shared platform service 'central_ai_gateway' in centralServiceDependencies.");
    }
    const qbSettings = config.featureConfigurations?.['feat_question_bank']?.settings as Record<string, unknown> | undefined;
    if (config.enabledCapabilities.includes('feat_question_bank') && qbSettings?.enableAiQuestionGeneration === true && !centralDeps.has('central_ai_gateway')) {
      errors.push("Feature 'feat_question_bank' with AI question generation enabled requires shared platform service 'central_ai_gateway'.");
    }
    const lpSettings = config.featureConfigurations?.['feat_lesson_planning_approval']?.settings as Record<string, unknown> | undefined;
    if (config.enabledCapabilities.includes('feat_lesson_planning_approval') && lpSettings?.enableAiLessonDrafting === true && !centralDeps.has('central_ai_gateway')) {
      errors.push("Feature 'feat_lesson_planning_approval' with AI lesson drafting enabled requires shared platform service 'central_ai_gateway'.");
    }
  }
  const evidence = config.validationEvidence;
  if (!evidence || evidence.validator !== 'application-configuration-contract' ||
      !evidence.validatedAt || !Array.isArray(evidence.checks) || evidence.checks.length === 0) {
    errors.push('Validation evidence is required.');
  }
  const featureConfigurations = config.featureConfigurations;
  if (featureConfigurations !== undefined &&
      (!featureConfigurations || typeof featureConfigurations !== 'object' || Array.isArray(featureConfigurations))) {
    errors.push('Feature configurations must be an object keyed by feature identifier.');
  } else for (const [featureId, rawFeatureConfiguration] of Object.entries(featureConfigurations ?? {})) {
    if (!rawFeatureConfiguration || typeof rawFeatureConfiguration !== 'object' ||
        Array.isArray(rawFeatureConfiguration)) {
      errors.push(`Feature configuration '${featureId}' must be an object.`);
      continue;
    }
    const featureConfiguration = rawFeatureConfiguration;
    if (isCanonicalFeatureOrFoundationId(featureId)) {
      const canonicalDef = getCanonicalFeatureDefinition(featureId);
      if (
        !canonicalDef ||
        canonicalDef.provisioningRequirements.templateId !== featureConfiguration.templateId ||
        canonicalDef.provisioningRequirements.templateVersion !== featureConfiguration.templateVersion
      ) {
        errors.push(`Unsupported canonical feature configuration '${featureId}'.`);
        continue;
      }
      const canonicalValidation = validateCanonicalFeatureConfiguration(featureId, featureConfiguration.settings);
      errors.push(...canonicalValidation.errors);
      continue;
    }
    const featureTemplate = APPLICATION_FEATURE_TEMPLATE_REGISTRY.find(template =>
      template.applicationId === config.applicationId &&
      template.featureId === featureId &&
      template.templateId === featureConfiguration.templateId
    );
    if (!featureTemplate) {
      errors.push(`Unsupported feature configuration '${featureId}'.`);
      continue;
    }
    if (!featureTemplate.versions.includes(featureConfiguration.templateVersion)) {
      errors.push(`Unsupported version for feature configuration '${featureId}'.`);
    }
    if (featureId === SCHOOL_FINANCE_FEATURE_TEMPLATE.featureId) {
      errors.push(...validateSchoolFinanceTemplateSettings(featureConfiguration.settings).errors);
      if (!featureTemplate.provisionable || featureTemplate.status !== 'published') {
        errors.push('School finance template is registered but not provisionable.');
      }
      continue;
    }
    if (featureId === ACADEMIC_RECORDS_FEATURE_TEMPLATE.featureId) {
      errors.push('Academic records template is registered but not provisionable.');
      continue;
    }
    if (featureId === ADAPTIVE_REMEDIAL_CBT_FEATURE_TEMPLATE.featureId) {
      errors.push('Adaptive remedial and secure CBT template is registered but not provisionable.');
      continue;
    }
    if (featureId === ATTENDANCE_DEVICE_PROVISIONING_TEMPLATE.featureId) {
      errors.push(...validateAttendanceCapabilityRequest(featureConfiguration.settings).errors);
      continue;
    }
    if (featureId === MESSAGING_GATEWAY_FEATURE_TEMPLATE.featureId) {
      errors.push(...validateMessagingGatewaySettings(featureConfiguration.settings).errors);
      if (!featureTemplate.provisionable || featureTemplate.status !== 'published') {
        errors.push('SMS & WhatsApp Communication Gateway template is registered but not provisionable.');
      }
      continue;
    }
    if (featureId === ADAPTIVE_REMEDIAL_FEATURE_TEMPLATE.featureId) {
      errors.push(...validateAdaptiveRemedialSettings(featureConfiguration.settings).errors);
      continue;
    }
    if (featureId === AI_CURRICULUM_ADVISOR_FEATURE_TEMPLATE.featureId) {
      errors.push(...validateAiCurriculumAdvisorSettings(featureConfiguration.settings).errors);
      continue;
    }
    if (featureId === SECURE_CBT_LOCKDOWN_FEATURE_TEMPLATE.featureId) {
      errors.push(...validateSecureCbtLockdownSettings(featureConfiguration.settings).errors);
      continue;
    }
    if (featureId === BURSARY_PSP_MULTI_SPLIT_FEATURE_TEMPLATE.featureId) {
      errors.push(...validateBursaryPspMultiSplitSettings(featureConfiguration.settings).errors);
      continue;
    }
    if (featureId === PARENT_WARD_SECURITY_HUB_FEATURE_TEMPLATE.featureId) {
      errors.push(...validateParentWardSecurityHubSettings(featureConfiguration.settings).errors);
      continue;
    }
    if (featureId === STUDENT_REGISTRATION_FEATURE_TEMPLATE.featureId) {
      errors.push(...validateStudentRegistrationSettings(featureConfiguration.settings).errors);
      continue;
    }
    if (featureId === LESSON_PLANNING_APPROVAL_TEMPLATE.featureId) {
      errors.push(...validateLessonPlanningApprovalSettings(featureConfiguration.settings).errors);
      continue;
    }
    if (featureId === TEACHER_DELIVERY_TRACKING_TEMPLATE.featureId) {
      errors.push(...validateTeacherDeliveryTrackingSettings(featureConfiguration.settings).errors);
      continue;
    }
    if (featureId === QUESTION_BANK_FEATURE_TEMPLATE.featureId) {
      errors.push(...validateQuestionBankSettings(featureConfiguration.settings).errors);
      continue;
    }
    if (featureId === ACADEMIC_ANALYTICS_FEATURE_TEMPLATE.featureId) {
      errors.push(...validateAcademicAnalyticsSettings(featureConfiguration.settings).errors);
      continue;
    }
    if (featureId === HR_MANAGEMENT_FEATURE_TEMPLATE.featureId) {
      errors.push(...validateHrManagementSettings(featureConfiguration.settings).errors);
      continue;
    }
    const logistics = validateLogisticsFeatureConfiguration(featureConfiguration.settings);
    errors.push(...logistics.errors);
    if (logistics.configuration) {
      const featureForCapability: Record<string, string> = {
        gate_security: 'feat_logistics_gate_security',
        guardian_pickup: 'feat_logistics_gate_security',
        hostel_management: 'feat_logistics_boarding_house',
        exeat_management: 'feat_logistics_boarding_house',
        dining_management: 'feat_logistics_boarding_house',
        school_transport: 'feat_logistics_transportation',
        digital_library: 'feat_logistics_elibrary'
      };
      for (const [capability, enabled] of Object.entries(logistics.configuration.capabilities)) {
        if (enabled && !config.enabledCapabilities?.includes(featureForCapability[capability])) {
          errors.push(`Logistics capability '${capability}' must also be enabled in the application feature selection.`);
        }
      }
    }
  }
  if (config.authenticationFoundation !== undefined) {
    const auth = config.authenticationFoundation;
    if (
      auth.templateId !== SIRAT_AUTHENTICATION_TEMPLATE.templateId ||
      auth.mandatory !== true
    ) {
      errors.push('School instance authentication foundation must reference the mandatory SIRAT template.');
    } else {
      const siratValidation = validateSiratAuthConfiguration({
        enabledMethods: auth.enabledMethods as SiratAuthMethod[],
        registrationPolicy: auth.registrationPolicy,
        loginPolicy: auth.loginPolicy,
        allowedRedirectUris: auth.allowedRedirectUris
      });
      errors.push(...siratValidation.errors);
    }
  }
  if (config.schoolIntelligenceLayer !== undefined) {
    const sil = config.schoolIntelligenceLayer;
    if (
      sil.templateId !== SIL_TEMPLATE_ID ||
      sil.mandatory !== true ||
      sil.enabled !== true
    ) {
      errors.push('School Intelligence Layer (SIL) must be included and enabled as a mandatory blueprint foundation.');
    }
    if (sil.aiGatewayServiceId !== 'central_ai_gateway') {
      errors.push("School Intelligence Layer (SIL) must bind to the centrally managed 'central_ai_gateway'.");
    }
    if (!(SUPPORTED_SIL_CONFIG_VERSIONS as readonly string[]).includes(sil.configVersion)) {
      errors.push(`Unsupported School Intelligence Layer configuration version '${String(sil.configVersion)}'.`);
    }
    if (!sil.defaultDisplayName || sil.defaultDisplayName.trim().length < 3 || sil.defaultDisplayName.trim().length > 60) {
      errors.push('School Intelligence Layer default display name must be between 3 and 60 characters.');
    }
    if (!Array.isArray(sil.configuredRoleProfiles) || sil.configuredRoleProfiles.length === 0) {
      errors.push('School Intelligence Layer blueprint must include role intelligence profiles.');
    }
    if (sil.auditEnabled !== true) {
      errors.push('School Intelligence Layer audit configuration must be active.');
    }
  }
  return { valid: errors.length === 0, errors: [...new Set(errors)] };
}

/**
 * Builds and validates a configuration from Application Builder selections.
 * Throws if the selection is not valid, so an invalid configuration can
 * never be persisted or provisioned.
 */
export function buildApplicationInstanceConfiguration(
  input: ApplicationConfigurationInput
): ApplicationInstanceConfiguration {
  const application = INITIAL_REGISTERED_APPLICATIONS.find(item => item.appId === input.applicationId);
  const selected = INITIAL_REGISTERED_FEATURES.filter(f => input.enabledCapabilities.includes(f.featureId));
  const configuration: ApplicationInstanceConfiguration = {
    schemaVersion: 1,
    contractVersion: APPLICATION_CONFIGURATION_CONTRACT_VERSION,
    applicationId: input.applicationId,
    applicationVersion: application?.version ?? '',
    templates: [{ templateId: input.templateId, templateVersion: input.templateVersion }],
    enabledCapabilities: [...input.enabledCapabilities].sort(),
    capabilityDependencies: Object.fromEntries(selected.map(f => [f.featureId, f.dependencies])),
    centralServiceDependencies: [...new Set(input.centralServiceDependencies ?? [])].sort(),
    configurationVersion: input.configurationVersion ?? 1,
    deploymentArchitecture: input.deploymentArchitecture,
    databaseStrategy: { engine: 'postgresql', isolation: input.deploymentArchitecture },
    validationEvidence: {
      validatedAt: new Date().toISOString(),
      validator: 'application-configuration-contract',
      capabilityVersions: Object.fromEntries(selected.map(f => [f.featureId, f.version])),
      checks: [
        'application_published',
        'template_supported',
        'capabilities_canonical',
        'capabilities_production_ready',
        'capability_dependencies_satisfied',
        'architecture_provisionable',
        'sirat_authentication_foundation_included',
        'school_intelligence_layer_foundation_included'
      ]
    },
    authenticationFoundation: input.authenticationFoundation ?? {
      templateId: SIRAT_AUTHENTICATION_TEMPLATE.templateId,
      templateVersion: SIRAT_AUTHENTICATION_TEMPLATE.templateVersion,
      mandatory: true,
      enabledMethods: ['email_password', 'google_sso', 'phone_otp', 'email_otp'],
      registrationPolicy: 'invitation_only',
      loginPolicy: 'mfa_privileged'
    },
    schoolIntelligenceLayer: {
      templateId: SIL_TEMPLATE_ID,
      templateVersion: input.schoolIntelligenceLayer?.templateVersion ?? SIL_CONFIG_VERSION,
      mandatory: true,
      enabled: input.schoolIntelligenceLayer?.enabled ?? true,
      defaultDisplayName:
        input.schoolIntelligenceLayer?.defaultDisplayName?.trim() ||
        (input.schoolName?.trim()
          ? `${input.schoolName.trim().slice(0, 44)} Intelligence`
          : 'School Intelligence'),
      configVersion: input.schoolIntelligenceLayer?.configVersion ?? SIL_CONFIG_VERSION,
      aiGatewayServiceId: input.schoolIntelligenceLayer?.aiGatewayServiceId ?? 'central_ai_gateway',
      modelConfigRef: input.schoolIntelligenceLayer?.modelConfigRef ?? {
        providerId: 'GOOGLE_GEMINI',
        defaultModelTier: 'standard',
        fastModelId: 'gemini-3.1-flash-lite',
        standardModelId: 'gemini-4-hydrogen',
        reasoningModelId: 'gemini-4-hydrogen',
        routingAuthority: 'unified_backend_central_ai_gateway'
      },
      knowledgeContextScope: 'school_tenant_isolated',
      enabledKnowledgeSources: input.schoolIntelligenceLayer?.enabledKnowledgeSources ?? [
        'school_profile',
        'curriculum_subjects',
        'school_policies',
        'timetables',
        'approved_textbooks',
        'academic_records',
        'school_announcements',
        'operational_records',
        'financial_summaries',
        'exam_and_cbt_bank',
        'library_catalog',
        'logistics_transport_boarding'
      ],
      configuredRoleProfiles: input.schoolIntelligenceLayer?.configuredRoleProfiles ?? [
        'proprietor',
        'principal',
        'vice_principal',
        'teacher',
        'student',
        'parent_guardian',
        'bursar_finance',
        'examination_officer',
        'librarian',
        'ict_administrator',
        'logistics_boarding_transport',
        'staff_general'
      ],
      permissionAuthority: 'school_rbac_production_role_permissions',
      entitlementModel: input.schoolIntelligenceLayer?.entitlementModel ?? 'included_in_subscription',
      quotaDefaults: input.schoolIntelligenceLayer?.quotaDefaults ?? {
        dailyRequestLimit: 500,
        monthlyTokenLimit: 1_500_000,
        softCapPercent: 85,
        maxConcurrentRequests: 10
      },
      auditEnabled: true
    },
    ...(input.featureConfigurations ? { featureConfigurations: input.featureConfigurations } : {})
  };
  const result = validateApplicationInstanceConfiguration(configuration);
  if (!result.valid) throw new Error(`INVALID_APPLICATION_CONFIGURATION: ${result.errors.join(' ')}`);
  return configuration;
}

/** Runtime feature authorization: only capabilities recorded in the validated configuration. */
export function isCapabilityEnabled(
  configuration: Pick<ApplicationInstanceConfiguration, 'enabledCapabilities'>,
  capabilityId: string
): boolean {
  return configuration.enabledCapabilities.includes(canonicalFeatureId(capabilityId)) &&
    deriveFeatureReadiness(
      INITIAL_REGISTERED_FEATURES.find(f => f.featureId === canonicalFeatureId(capabilityId))!
    ).productionReady;
}

export { composeSchoolApplicationProvisioning } from './provisioningCompositionEngine';
