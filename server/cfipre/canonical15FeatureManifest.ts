/**
 * CFIPRE Modules 1–6:
 *  - M1: Application Intelligence
 *  - M2: Canonical 15-Feature Business Inventory + F0 Mandatory Foundation
 *        & Complete F1–F17 -> 15-Feature Canonical Refactoring Manifest
 *  - M3: Feature Discovery & Selection (catalogue, suites, multi-app, NL)
 *  - M4: Dependency Intelligence (transitive resolution + cycle detection)
 *  - M5: Compatibility & Conflict Intelligence
 *  - M6: Template Intelligence
 *
 * Consolidates (does NOT replace) the existing Canonical School Feature Catalog
 * and Provisioning Composition Engine.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  CFIPRE_15_CANONICAL_FEATURE_IDS,
  CFIPRE_FOUNDATION_ID,
  isCampusLogisticsCapabilityId,
  type CampusLogisticsCapabilityId,
  type CanonicalRefactoringManifestEntry,
  type Cfipre15FeatureDefinition,
  type CfipreApplicationDefinition,
  type CfipreApplicationSuiteDefinition,
  type CfipreApplicationSuiteId,
  type CfipreCanonicalId,
  type CfipreCompositionRequest,
  type CfipreCompositionResult,
  type CfipreNaturalLanguageDiscoveryRequest,
  type CfipreNaturalLanguageDiscoveryResult,
  type CfipreNaturalLanguageMatch,
  type CfipreResolvedTemplateBinding,
  type CfipreSubCapabilityDefinition
} from '../../packages/shared-types/src/cfipre';
import type {
  CanonicalApplicationId,
  CanonicalCentralServiceId,
  CanonicalFeatureSuiteId
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import {
  CANONICAL_APPLICATION_OWNERSHIP_MAP,
  CANONICAL_FEATURE_SUITES,
  evaluateCanonicalFeatureEntitlements,
  getCanonicalFeatureDefinition,
  resolveToCanonicalIdentity
} from '../../src/data/canonicalSchoolFeatureCatalog';
import { PERMISSIONS } from '../authorization/permissions';
import {
  getCanonicalMigrationsForChildCapability,
  getCanonicalMigrationsForFeature
} from '../../packages/shared-types/src/canonicalMigrationRegistry';

// ============================================================================
// MODULE 1 — APPLICATION INTELLIGENCE
// ============================================================================

export const CFIPRE_APPLICATIONS: readonly CfipreApplicationDefinition[] = [
  {
    applicationId: 'app_curriculum_flow',
    displayName: 'Curriculum Flow School Platform',
    version: '1.0.0',
    provisionable: true,
    requiresSchoolInstanceFoundationF0: true,
    supportedDeploymentTargets: [
      'shared_application_infrastructure',
      'dedicated_cloud_run_service',
      'dedicated_gcp_project'
    ],
    compatibleWithApplications: ['app_cbt_sovereign'],
    incompatibleWithApplications: ['app_curriculum_server'],
    defaultFeatureIds: ['school_instance_iam'],
    supportedFeatureIds: [CFIPRE_FOUNDATION_ID, ...CFIPRE_15_CANONICAL_FEATURE_IDS],
    templateIds: ['school-standard@1', 'sirat-school-auth@1.0.0'],
    owningEngine: 'schoolProvisioningService + provisioningCompositionEngine',
    description:
      'Primary school-instance operating platform hosting F0 (SIRAT) and the 15 canonical Curriculum Flow business features.'
  },
  {
    applicationId: 'app_cbt_sovereign',
    displayName: 'Sovereign CBT Examination Application',
    version: '1.0.0',
    provisionable: true,
    requiresSchoolInstanceFoundationF0: true,
    supportedDeploymentTargets: [
      'dedicated_cloud_run_service',
      'dedicated_gcp_project'
    ],
    compatibleWithApplications: ['app_curriculum_flow'],
    incompatibleWithApplications: ['app_curriculum_server'],
    defaultFeatureIds: ['school_instance_iam', 'question_bank_assessment', 'secure_cbt'],
    supportedFeatureIds: [
      'school_instance_iam',
      'school_administration',
      'student_guardian_management',
      'curriculum_intelligence',
      'question_bank_assessment',
      'secure_cbt',
      'academic_records_reporting'
    ],
    templateIds: ['app-template-cbt-sovereign@1.0.0', 'sirat-school-auth@1.0.0'],
    owningEngine: 'cbtLockdownService + provisioningOrchestrator',
    description:
      'High-assurance examination runtime that can run standalone or alongside Curriculum Flow using isolated school-owned exam data.'
  },
  {
    applicationId: 'app_research_analytics',
    displayName: 'Curriculum Research & Analytics Platform',
    version: '0.2.0',
    provisionable: false,
    requiresSchoolInstanceFoundationF0: false,
    supportedDeploymentTargets: ['dedicated_cloud_run_service'],
    compatibleWithApplications: [],
    incompatibleWithApplications: ['app_curriculum_flow', 'app_curriculum_server'],
    defaultFeatureIds: [],
    supportedFeatureIds: ['curriculum_intelligence', 'academic_records_reporting'],
    templateIds: [],
    owningEngine: 'unimplemented_standalone_runtime',
    description:
      'Planned standalone research/analytics runtime; currently non-provisionable as a customer school instance.'
  },
  {
    applicationId: 'app_curriculum_server',
    displayName: 'Curriculum Server Control Plane',
    version: '1.0.0',
    provisionable: false,
    requiresSchoolInstanceFoundationF0: false,
    supportedDeploymentTargets: ['dedicated_gcp_project'],
    compatibleWithApplications: [],
    incompatibleWithApplications: ['app_curriculum_flow', 'app_cbt_sovereign', 'app_research_analytics'],
    defaultFeatureIds: [],
    supportedFeatureIds: [],
    templateIds: ['control-plane-platform@1.0.0'],
    owningEngine: 'controlPlaneRuntime',
    description:
      'Central platform control plane and shared-service host. Never provisioned as a customer school instance.'
  }
];

export const CFIPRE_APPLICATION_SUITES: readonly CfipreApplicationSuiteDefinition[] = [
  {
    suiteId: 'suite_school_digital_platform',
    displayName: 'School Digital Platform Suite',
    version: '1.0.0',
    applicationIds: ['app_curriculum_flow'],
    includedFeatureSuites: ['administration', 'teaching'],
    includedFeatures: ['school_communications'],
    description: 'Single-application Curriculum Flow suite for core administration, academics, and communications.'
  },
  {
    suiteId: 'suite_sovereign_assessment_campus',
    displayName: 'Sovereign Assessment Campus Suite',
    version: '1.0.0',
    applicationIds: ['app_curriculum_flow', 'app_cbt_sovereign'],
    includedFeatureSuites: ['assessment'],
    includedFeatures: ['secure_cbt', 'academic_records_reporting'],
    description: 'Multi-application suite combining Curriculum Flow with the Sovereign CBT Examination application.'
  },
  {
    suiteId: 'suite_complete_education_enterprise',
    displayName: 'Complete Education Enterprise Suite',
    version: '1.0.0',
    applicationIds: ['app_curriculum_flow', 'app_cbt_sovereign'],
    includedFeatureSuites: [
      'administration',
      'teaching',
      'assessment',
      'accounts_billing',
      'logistics_support'
    ],
    includedFeatures: ['cf_hr', 'secure_cbt'],
    description: 'Full multi-application enterprise school deployment across Curriculum Flow and Sovereign CBT.'
  }
];

// ============================================================================
// MODULE 2 — F15 CAMPUS LOGISTICS SUB-CAPABILITIES & 15-FEATURE INVENTORY
// ============================================================================

export const CAMPUS_LOGISTICS_SUB_CAPABILITIES: readonly CfipreSubCapabilityDefinition[] = [
  {
    capabilityId: 'digital_library',
    parentFeatureId: 'campus_logistics',
    displayName: 'Digital Library & E-Library',
    legacyFeatureIds: ['digital_library', 'feat_logistics_elibrary', 'feat_library_management'],
    templateId: 'tpl_campus_logistics_digital_library',
    templateVersion: '1.0.0',
    independentlyConfigurable: true,
    independentlyReadinessEvaluable: true,
    operationalStatus: 'provisionable',
    mandatoryDependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    requiredSharedServices: ['central_storage'],
    optionalSharedServices: ['central_textbooks'],
    migrationVersions: getCanonicalMigrationsForChildCapability('digital_library'),
    apiPrefixes: ['/api/v1/logistics/library', '/api/v1/logistics/independent/library'],
    permissions: [
      PERMISSIONS.logisticsLibraryRead,
      PERMISSIONS.logisticsLibraryManage,
      PERMISSIONS.logisticsLibraryStorageManage
    ],
    scriptIds: ['run_migrations', 'provision_central_storage'],
    defaultEnabled: false,
    notes: 'School-owned digital library catalog, lending, and storage quotas. Disabled by default until explicitly selected.'
  },
  {
    capabilityId: 'boarding_hostel',
    parentFeatureId: 'campus_logistics',
    displayName: 'Boarding & Hostel Operations',
    legacyFeatureIds: ['boarding_hostel', 'feat_logistics_boarding_house', 'feat_hostel_boarding'],
    templateId: 'tpl_campus_logistics_boarding_hostel',
    templateVersion: '1.0.0',
    independentlyConfigurable: true,
    independentlyReadinessEvaluable: true,
    operationalStatus: 'provisionable',
    mandatoryDependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    requiredSharedServices: [],
    optionalSharedServices: ['central_messaging'],
    migrationVersions: getCanonicalMigrationsForChildCapability('boarding_hostel'),
    apiPrefixes: ['/api/v1/logistics/hostel', '/api/v1/logistics/exeat', '/api/v1/logistics/dining'],
    permissions: [
      PERMISSIONS.logisticsHostelRead,
      PERMISSIONS.logisticsHostelManage,
      PERMISSIONS.logisticsExeatApprove,
      PERMISSIONS.logisticsDiningManage
    ],
    scriptIds: ['run_migrations'],
    defaultEnabled: false,
    notes: 'Hostel rooms, beds, exeats, boarding roll calls, and dining/dietary records. Disabled by default until explicitly selected.'
  },
  {
    capabilityId: 'school_transport',
    parentFeatureId: 'campus_logistics',
    displayName: 'School Transport & Fleet Routing',
    legacyFeatureIds: ['school_transport', 'feat_logistics_transportation', 'feat_school_transport'],
    templateId: 'tpl_campus_logistics_school_transport',
    templateVersion: '1.0.0',
    independentlyConfigurable: true,
    independentlyReadinessEvaluable: true,
    operationalStatus: 'provisionable',
    mandatoryDependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    requiredSharedServices: [],
    optionalSharedServices: ['central_messaging', 'central_vehicle_tracking'],
    migrationVersions: getCanonicalMigrationsForChildCapability('school_transport'),
    apiPrefixes: ['/api/v1/logistics/transport', '/api/v1/logistics/independent/transport'],
    permissions: [
      PERMISSIONS.logisticsTransportRead,
      PERMISSIONS.logisticsTransportManage,
      PERMISSIONS.logisticsTransportPassengersManage
    ],
    scriptIds: ['run_migrations'],
    defaultEnabled: false,
    notes: 'School-owned transport routes, vehicles, stops, and student passenger manifests. Disabled by default until explicitly selected.'
  },
  {
    capabilityId: 'central_vehicle_tracking_integration',
    parentFeatureId: 'campus_logistics',
    displayName: 'Central Vehicle Tracking Integration (Readiness-Gated)',
    legacyFeatureIds: ['central_vehicle_tracking_integration', 'feat_gps_telemetry'],
    templateId: 'tpl_campus_logistics_vehicle_tracking',
    templateVersion: '0.1.0',
    independentlyConfigurable: true,
    independentlyReadinessEvaluable: true,
    operationalStatus: 'readiness_gated_deferred',
    mandatoryDependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    requiredSharedServices: ['central_vehicle_tracking'],
    optionalSharedServices: [],
    migrationVersions: getCanonicalMigrationsForChildCapability('central_vehicle_tracking_integration'),
    apiPrefixes: ['/api/v1/logistics/independent/transport/telemetry'],
    permissions: [PERMISSIONS.logisticsGpsRead, PERMISSIONS.logisticsGpsManage],
    scriptIds: [],
    defaultEnabled: false,
    notes: 'Disabled by default; explicitly readiness-gated until central_vehicle_tracking shared service exits planned_deferred.'
  }
];

export const CFIPRE_15_FEATURE_INVENTORY: readonly Cfipre15FeatureDefinition[] = [
  {
    code: 'F0',
    featureId: 'school_instance_iam',
    displayName: 'School Instance IAM & Authentication (SIRAT)',
    classification: 'mandatory_foundation',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow', 'app_cbt_sovereign'],
    owningEngine: 'siratAuthService + centralOwnershipAssertionService',
    templateId: 'sirat-school-auth',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'school_instance_iam',
    historicalCanonical17Ids: ['school_instance_iam'],
    legacyAliases: ['feat_sirat_auth', 'feat_school_instance_iam', 'sirat', 'f0'],
    mandatoryDependencies: [],
    optionalDependencies: [],
    incompatibleWith: [],
    requiredSharedServices: ['central_iam'],
    optionalSharedServices: ['central_messaging'],
    migrationVersions: getCanonicalMigrationsForFeature('school_instance_iam'),
    apiPrefixes: ['/api/v1/schools/auth', '/api/v1/platform/auth/sirat', '/api/v1/central-iam/ownership'],
    databaseTables: [
      'production.users',
      'production.memberships',
      'production.user_sessions',
      'production.school_auth_configurations',
      'production.user_external_identities',
      'production.session_refresh_tokens',
      'production.central_iam_verifications'
    ],
    scriptIds: ['run_migrations', 'provision_sirat_auth'],
    permissions: [PERMISSIONS.authConfigRead, PERMISSIONS.authConfigManage, PERMISSIONS.identityManage],
    keywords: ['authentication', 'login', 'iam', 'sirat', 'sso', 'mfa', 'otp', 'roles', 'security'],
    independentSchoolOwnedData: true,
    description:
      'Mandatory school-instance-local authentication, membership, RBAC, session rotation, and Central IAM ownership verification gate.'
  },
  {
    code: 'F1',
    featureId: 'school_administration',
    displayName: 'School Administration & Academic Structure',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow', 'app_cbt_sovereign'],
    owningEngine: 'schoolAdminTemplateService',
    templateId: 'tpl_school_administration',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'school_administration',
    historicalCanonical17Ids: ['school_administration'],
    legacyAliases: ['feat_school_administration', 'feat_school_profile', 'feat_academic_sessions'],
    mandatoryDependencies: ['school_instance_iam'],
    optionalDependencies: [],
    incompatibleWith: [],
    requiredSharedServices: [],
    optionalSharedServices: ['central_custom_domain_whitelabel', 'central_storage'],
    migrationVersions: getCanonicalMigrationsForFeature('school_administration'),
    apiPrefixes: ['/api/v1/schools'],
    databaseTables: ['production.schools', 'production.classes', 'production.school_configurations'],
    scriptIds: ['run_migrations', 'provision_tenant_db'],
    permissions: [PERMISSIONS.schoolProfileRead, PERMISSIONS.schoolProfileUpdate, PERMISSIONS.classesManage],
    keywords: ['school profile', 'administration', 'classes', 'arms', 'terms', 'academic session', 'departments'],
    independentSchoolOwnedData: true,
    description: 'School profile, academic sessions, terms, classes, arms, departments, and administrative structure.'
  },
  {
    code: 'F2',
    featureId: 'student_guardian_management',
    displayName: 'Student & Guardian Management',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow', 'app_cbt_sovereign'],
    owningEngine: 'studentLifecycleService',
    templateId: 'tpl_student_guardian_management',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'student_guardian_management',
    historicalCanonical17Ids: ['student_guardian_management'],
    legacyAliases: ['feat_student_registration', 'feat_student_records', 'feat_admissions'],
    mandatoryDependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: [],
    incompatibleWith: [],
    requiredSharedServices: [],
    optionalSharedServices: ['central_storage', 'central_messaging'],
    migrationVersions: getCanonicalMigrationsForFeature('student_guardian_management'),
    apiPrefixes: ['/api/v1/students', '/api/v1/admissions', '/api/v1/guardians'],
    databaseTables: ['production.students'],
    scriptIds: ['run_migrations'],
    permissions: [PERMISSIONS.studentsRead, PERMISSIONS.studentsManage, PERMISSIONS.guardiansManage],
    keywords: ['students', 'enrollment', 'enrolment', 'admissions', 'guardians', 'parents', 'promotion', 'transfer'],
    independentSchoolOwnedData: true,
    description: 'Admissions, student profiles, guardian bindings, promotions, transfers, and graduation lifecycle.'
  },
  {
    code: 'F3',
    featureId: 'cf_hr',
    displayName: 'Curriculum Flow Human Resource Management Suite (CF-HR)',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    owningEngine: 'hrManagementService',
    templateId: 'curriculum-flow-hr-management',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'cf_hr',
    historicalCanonical17Ids: ['cf_hr'],
    legacyAliases: ['feat_hr_management', 'feat_staff_management', 'cf-hr'],
    mandatoryDependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: [],
    incompatibleWith: [],
    requiredSharedServices: [],
    optionalSharedServices: ['central_storage', 'central_messaging'],
    migrationVersions: getCanonicalMigrationsForFeature('cf_hr'),
    apiPrefixes: ['/api/v1/hr', '/api/v1/asam'],
    databaseTables: [
      'production.hr_feature_configs',
      'production.hr_employees',
      'production.hr_job_postings',
      'production.hr_applicants',
      'production.hr_employment_history',
      'production.hr_documents',
      'production.hr_audit_logs',
      'attendance.asam_policy_configs',
      'attendance.asam_campus_geofences',
      'attendance.asam_staff_profiles',
      'attendance.asam_devices',
      'attendance.asam_device_pairings',
      'attendance.asam_device_events',
      'attendance.asam_workstation_sessions',
      'attendance.asam_daily_records',
      'attendance.asam_exeat_records',
      'attendance.asam_leave_records',
      'attendance.asam_exceptions',
      'attendance.asam_disputes',
      'attendance.asam_corrections',
      'attendance.asam_fraud_signals',
      'attendance.asam_biometric_corroborations',
      'attendance.asam_commissioning_status',
      'attendance.asam_audit_logs',
      'attendance.asam_teacher_onboarding_otp_refs',
      'attendance.asam_location_consents',
      'attendance.asam_qr_commissioning_transactions',
      'attendance.asam_device_reassignments',
      'production.asam_durable_state_snapshots',
      'production.asam_device_nonces',
      'production.asam_attendance_outbox_events'
    ],
    scriptIds: ['run_migrations', 'provision_cf_hr', 'provision_central_storage'],
    permissions: [PERMISSIONS.hrConfigRead, PERMISSIONS.hrEmployeesManage, PERMISSIONS.hrRecruitmentManage],
    keywords: ['hr', 'human resources', 'staff', 'recruitment', 'applicants', 'interviews', 'contracts', 'leave', 'appraisal', 'asam', 'tdaa', 'staff attendance', 'geofence', 'twin device'],
    independentSchoolOwnedData: true,
    description:
      'Strictly school-local HR management (recruitment, staff records, contracts, history, leave, documents, exit clearance) and Automated Staff Attendance Management (ASAM/TDAA) with zero central staff pool.'
  },
  {
    code: 'F4',
    featureId: 'attendance_punctuality',
    displayName: 'Attendance & Punctuality',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    owningEngine: 'attendanceService',
    templateId: 'tpl_attendance_punctuality',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'attendance_punctuality',
    historicalCanonical17Ids: ['attendance_punctuality'],
    legacyAliases: ['feat_attendance', 'feat_biometric_attendance', 'feat_attendance_tracking'],
    mandatoryDependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['cf_hr'],
    incompatibleWith: [],
    requiredSharedServices: [],
    optionalSharedServices: ['central_messaging', 'central_hybrid_edge_sync'],
    migrationVersions: getCanonicalMigrationsForFeature('attendance_punctuality'),
    apiPrefixes: ['/api/v1/attendance', '/api/v1/platform/attendance'],
    databaseTables: ['attendance.attendance_devices', 'attendance.attendance_events'],
    scriptIds: ['run_migrations'],
    permissions: [PERMISSIONS.attendanceRead, PERMISSIONS.attendanceAdjust, PERMISSIONS.attendanceDevicesManage],
    keywords: ['attendance', 'roll call', 'punctuality', 'biometric', 'check-in', 'absent', 'late'],
    independentSchoolOwnedData: true,
    description: 'Daily student and staff attendance tracking, punctuality logs, device provisioning, and parent alerts.'
  },
  {
    code: 'F5',
    featureId: 'curriculum_intelligence',
    displayName: 'Curriculum Intelligence & Textbook Consumption',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow', 'app_cbt_sovereign'],
    owningEngine: 'curriculumConsumptionService + centralAiGatewayService',
    templateId: 'tpl_curriculum_intelligence',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'curriculum_intelligence',
    historicalCanonical17Ids: ['curriculum_intelligence'],
    legacyAliases: ['feat_ai_curriculum_advisor', 'feat_curriculum_management', 'feat_nerdc_curriculum'],
    mandatoryDependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: [],
    incompatibleWith: [],
    requiredSharedServices: ['central_curriculum', 'central_textbooks'],
    optionalSharedServices: ['central_ai_gateway'],
    migrationVersions: getCanonicalMigrationsForFeature('curriculum_intelligence'),
    apiPrefixes: ['/api/v1/curriculum', '/api/v1/ai-advisor'],
    databaseTables: ['production.curriculum_subjects', 'production.central_textbooks'],
    scriptIds: ['run_migrations'],
    permissions: [PERMISSIONS.sharedCurriculumConsume, PERMISSIONS.sharedTextbooksConsume, PERMISSIONS.aiSchoolConfigManage],
    keywords: ['curriculum', 'nerdc', 'scheme of work', 'syllabus', 'textbooks', 'ai advisor', 'subjects'],
    independentSchoolOwnedData: true,
    description: 'Entitled consumption of central NERDC curriculum and approved textbooks with school-scoped pacing and advisor config.'
  },
  {
    code: 'F6',
    featureId: 'lesson_planning_delivery',
    displayName: 'Lesson Planning & Teaching Delivery',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    owningEngine: 'lessonPlanningService',
    templateId: 'tpl_lesson_planning_delivery',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'lesson_planning_delivery',
    historicalCanonical17Ids: ['lesson_planning_delivery'],
    legacyAliases: ['feat_lesson_notes', 'feat_lesson_planning', 'feat_teaching_delivery'],
    mandatoryDependencies: ['school_instance_iam', 'school_administration', 'curriculum_intelligence'],
    optionalDependencies: [],
    incompatibleWith: [],
    requiredSharedServices: ['central_curriculum'],
    optionalSharedServices: ['central_ai_gateway', 'central_textbooks'],
    migrationVersions: getCanonicalMigrationsForFeature('lesson_planning_delivery'),
    apiPrefixes: ['/api/v1/teaching/lesson-notes', '/api/v1/lesson-plans', '/api/v1/teaching/deliveries'],
    databaseTables: ['production.lesson_plans'],
    scriptIds: ['run_migrations'],
    permissions: [PERMISSIONS.lessonPlansRead, PERMISSIONS.lessonPlansManage, PERMISSIONS.lessonPlansApprove],
    keywords: ['lesson plan', 'lesson notes', 'teaching', 'delivery', 'classroom', 'teacher workflow'],
    independentSchoolOwnedData: true,
    description: 'Teacher lesson planning, HOD/VP approval workflows, and classroom teaching evidence.'
  },
  {
    code: 'F7',
    featureId: 'question_bank_assessment',
    displayName: 'Question Bank & AI Assessment Generation',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow', 'app_cbt_sovereign'],
    owningEngine: 'schoolGeminiAssessmentService + serverAcademicPersistence',
    templateId: 'tpl_question_bank_assessment',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'question_bank_assessment',
    historicalCanonical17Ids: ['question_bank_assessment'],
    legacyAliases: ['feat_exam_management', 'feat_question_bank', 'feat_ai_assessment'],
    mandatoryDependencies: ['school_instance_iam', 'school_administration', 'curriculum_intelligence'],
    optionalDependencies: ['lesson_planning_delivery'],
    incompatibleWith: [],
    requiredSharedServices: ['central_curriculum', 'central_textbooks', 'central_ai_gateway'],
    optionalSharedServices: ['central_storage'],
    migrationVersions: getCanonicalMigrationsForFeature('question_bank_assessment'),
    apiPrefixes: ['/api/v1/question-bank', '/api/v1/assessments', '/api/v1/assessment-blueprints'],
    databaseTables: [
      'production.instance_question_bank_items',
      'production.instance_assessment_blueprints',
      'production.school_assessment_papers'
    ],
    scriptIds: ['run_migrations'],
    permissions: [PERMISSIONS.questionBankRead, PERMISSIONS.questionBankManage, PERMISSIONS.assessmentsGenerate],
    keywords: ['question bank', 'test', 'exam', 'assessment', 'quiz', 'marking scheme', 'gemini questions'],
    independentSchoolOwnedData: true,
    description: 'School-owned question bank, assessment blueprints, marking schemes, and textbook-grounded Gemini generation.'
  },
  {
    code: 'F8',
    featureId: 'secure_cbt',
    displayName: 'Secure Computer-Based Testing (CBT)',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow', 'app_cbt_sovereign'],
    owningEngine: 'cbtLockdownService',
    templateId: 'tpl_secure_cbt',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'secure_cbt',
    historicalCanonical17Ids: ['secure_cbt'],
    legacyAliases: ['feat_secure_cbt_lockdown', 'feat_cbt', 'feat_online_exams'],
    mandatoryDependencies: [
      'school_instance_iam',
      'school_administration',
      'student_guardian_management',
      'question_bank_assessment'
    ],
    optionalDependencies: [],
    incompatibleWith: [],
    requiredSharedServices: [],
    optionalSharedServices: ['central_hybrid_edge_sync', 'central_ai_gateway'],
    migrationVersions: getCanonicalMigrationsForFeature('secure_cbt'),
    apiPrefixes: ['/api/v1/cbt'],
    databaseTables: ['production.cbt_exams', 'production.cbt_attempts'],
    scriptIds: ['run_migrations'],
    permissions: [PERMISSIONS.cbtExamsRead, PERMISSIONS.cbtExamsManage, PERMISSIONS.cbtInvigilateManage],
    keywords: ['cbt', 'computer based test', 'lockdown', 'invigilation', 'online examination', 'proctoring'],
    independentSchoolOwnedData: true,
    description: 'Timed, invigilated CBT delivery with browser lockdown, anti-tamper sessions, and automated grading.'
  },
  {
    code: 'F9',
    featureId: 'adaptive_learning_remedial',
    displayName: 'Adaptive Learning & Remedial Intervention',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    owningEngine: 'adaptiveRemedialService',
    templateId: 'tpl_adaptive_learning_remedial',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'adaptive_learning_remedial',
    historicalCanonical17Ids: ['adaptive_learning_remedial'],
    legacyAliases: ['feat_adaptive_remedial', 'feat_remedial_engine', 'feat_ai_tutor'],
    mandatoryDependencies: [
      'school_instance_iam',
      'school_administration',
      'student_guardian_management',
      'curriculum_intelligence',
      'question_bank_assessment'
    ],
    optionalDependencies: ['academic_records_reporting'],
    incompatibleWith: [],
    requiredSharedServices: ['central_ai_gateway'],
    optionalSharedServices: ['central_curriculum'],
    migrationVersions: getCanonicalMigrationsForFeature('adaptive_learning_remedial'),
    apiPrefixes: ['/api/v1/remedial'],
    databaseTables: ['production.remedial_interventions'],
    scriptIds: ['run_migrations'],
    permissions: [PERMISSIONS.remedialEvidenceRead, PERMISSIONS.remedialInterventionsManage],
    keywords: ['remedial', 'adaptive learning', 'intervention', 'weakness', 'mastery', 'tutor', 'personalized'],
    independentSchoolOwnedData: true,
    description: 'Diagnostic mastery tracking and teacher-approved adaptive remedial intervention plans.'
  },
  {
    code: 'F10',
    featureId: 'academic_records_reporting',
    displayName: 'Academic Records, Report Cards & Analytics',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow', 'app_cbt_sovereign'],
    owningEngine: 'academicRecordsService + academicAnalyticsService',
    templateId: 'tpl_academic_records_reporting',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'academic_records_reporting',
    historicalCanonical17Ids: ['academic_records_reporting'],
    legacyAliases: ['feat_results_processing', 'feat_academic_analytics', 'feat_report_cards'],
    mandatoryDependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['question_bank_assessment', 'attendance_punctuality'],
    incompatibleWith: [],
    requiredSharedServices: [],
    optionalSharedServices: ['central_storage', 'central_messaging'],
    migrationVersions: getCanonicalMigrationsForFeature('academic_records_reporting'),
    apiPrefixes: ['/api/v1/assessments/records', '/api/v1/analytics'],
    databaseTables: ['production.academic_records'],
    scriptIds: ['run_migrations'],
    permissions: [PERMISSIONS.analyticsRead, PERMISSIONS.analyticsExport, PERMISSIONS.assessmentsPublish],
    keywords: ['results', 'grades', 'report card', 'transcript', 'broadsheet', 'analytics', 'academic records'],
    independentSchoolOwnedData: true,
    description: 'Continuous assessment compilation, grading scales, broadsheets, transcripts, and performance analytics.'
  },
  {
    code: 'F11',
    featureId: 'school_finance',
    displayName: 'F11 — School Finance, Bursary and Accounting',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    owningEngine: 'bursaryService + schoolFinanceAccountingService',
    templateId: 'school-finance-v1',
    templateVersion: '2.1.0',
    canonicalFeatureId: 'school_finance',
    historicalCanonical17Ids: ['F11', 'school_finance', 'feat_bursary_billing', 'bursary_psp_multi_split'],
    legacyAliases: ['f20_finance_legacy', 'feat_bursary_billing', 'bursary_psp_multi_split', 'tpl_school_finance', 'feat_school_finance_accounting', 'feat_fee_collection', 'bursary_finance'],
    mandatoryDependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['cf_hr'],
    incompatibleWith: [],
    requiredSharedServices: [],
    optionalSharedServices: ['central_payment_connectivity', 'central_messaging', 'central_storage'],
    migrationVersions: getCanonicalMigrationsForFeature('school_finance'),
    apiPrefixes: ['/api/v1/bursary', '/api/v1/school-finance', '/api/v1/school-finance-accounting'],
    databaseTables: [
      'school_finance.fee_policies',
      'school_finance.fee_schedules',
      'school_finance.student_invoices',
      'school_finance.psp_transactions',
      'school_finance.ledger_journals',
      'school_finance.ledger_entries',
      'school_finance.settlement_account_requests',
      'school_finance.chart_of_accounts',
      'school_finance.journal_entries',
      'school_finance.journal_lines',
      'school_finance.expenses',
      'school_finance.payroll_runs',
      'school_finance.disbursements',
      'school_finance.payment_runtime_provisioning'
    ],
    scriptIds: ['run_migrations', 'provision_tenant_db'],
    permissions: [
      PERMISSIONS.bursaryFeesManage,
      PERMISSIONS.bursaryLedgerRead,
      PERMISSIONS.schoolFinanceAccountingPost,
      PERMISSIONS.schoolFinanceStatementsRead
    ],
    keywords: ['finance', 'bursary', 'fees', 'tuition', 'invoices', 'payments', 'accounting', 'payroll', 'ledger', 'f11'],
    independentSchoolOwnedData: true,
    description: 'Authoritative canonical F11 School Finance, Bursary and Accounting feature: fee policies, student invoicing, optional PSP multi-split collection, consolidated double-entry general ledger, expenses, payroll integration, disbursements, financial statements, SCME payment connectivity, and 4-suite integration.'
  },
  {
    code: 'F12',
    featureId: 'parent_guardian_engagement',
    displayName: 'Parent & Guardian Engagement Portal',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    owningEngine: 'parentWardSecurityHubService',
    templateId: 'tpl_parent_guardian_engagement',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'parent_guardian_engagement',
    historicalCanonical17Ids: ['parent_guardian_engagement'],
    legacyAliases: ['feat_parent_ward_security_hub', 'feat_parent_portal'],
    mandatoryDependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['academic_records_reporting', 'attendance_punctuality', 'school_finance'],
    incompatibleWith: [],
    requiredSharedServices: [],
    optionalSharedServices: ['central_messaging'],
    migrationVersions: getCanonicalMigrationsForFeature('parent_guardian_engagement'),
    apiPrefixes: ['/api/v1/parent-ward'],
    databaseTables: ['production.parent_ward_bindings'],
    scriptIds: ['run_migrations'],
    permissions: [PERMISSIONS.parentHubWardsRead, PERMISSIONS.parentHubGuardiansBind],
    keywords: ['parent portal', 'guardian portal', 'ward', 'family', 'parent engagement'],
    independentSchoolOwnedData: true,
    description: 'Guardian portal for ward progress, attendance visibility, fee statements, and verified family permissions.'
  },
  {
    code: 'F13',
    featureId: 'school_communications',
    displayName: 'School Communications & Announcements',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    owningEngine: 'schoolMessagingService',
    templateId: 'tpl_school_communications',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'school_communications',
    historicalCanonical17Ids: ['school_communications'],
    legacyAliases: ['feat_school_messaging', 'feat_notifications', 'feat_communications'],
    mandatoryDependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: ['student_guardian_management', 'parent_guardian_engagement'],
    incompatibleWith: [],
    requiredSharedServices: ['central_messaging'],
    optionalSharedServices: [],
    migrationVersions: getCanonicalMigrationsForFeature('school_communications'),
    apiPrefixes: ['/api/v1/messaging'],
    databaseTables: ['production.school_message_templates', 'production.school_messages'],
    scriptIds: ['run_migrations'],
    permissions: [PERMISSIONS.messagingSend, PERMISSIONS.messagingBroadcast, PERMISSIONS.messagingEmergency],
    keywords: ['messaging', 'sms', 'whatsapp', 'email', 'broadcast', 'announcements', 'communications', 'alerts'],
    independentSchoolOwnedData: true,
    description: 'School announcements, parent notifications, and emergency alerts delivered via entitled CMAG channels.'
  },
  {
    code: 'F14',
    featureId: 'gate_security_pickup',
    displayName: 'Gate Security & Authorized Student Pickup',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    owningEngine: 'campusLogisticsService + parentWardSecurityHubService',
    templateId: 'tpl_gate_security_pickup',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'gate_security_pickup',
    historicalCanonical17Ids: ['gate_security_pickup'],
    legacyAliases: ['feat_logistics_gate_security', 'feat_gate_security', 'feat_student_pickup'],
    mandatoryDependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['parent_guardian_engagement', 'school_communications'],
    incompatibleWith: [],
    requiredSharedServices: [],
    optionalSharedServices: ['central_messaging'],
    migrationVersions: getCanonicalMigrationsForFeature('gate_security_pickup'),
    apiPrefixes: ['/api/v1/logistics/gate', '/api/v1/logistics/pickup-passes', '/api/v1/parent-ward/pickup-passes'],
    databaseTables: ['production.logistics_gate_events'],
    scriptIds: ['run_migrations'],
    permissions: [PERMISSIONS.logisticsGateManage, PERMISSIONS.parentHubPickupPassesIssue, PERMISSIONS.parentHubGateVerify],
    keywords: ['gate', 'security', 'pickup', 'visitor', 'access pass', 'drop off', 'dismissal'],
    independentSchoolOwnedData: true,
    description: 'Visitor check-in, guardian pickup pass issuance, gate verification, and emergency release controls.'
  },
  {
    code: 'F15',
    featureId: 'campus_logistics',
    displayName: 'Campus Logistics (Digital Library, Boarding, Transport)',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    owningEngine: 'independentLogisticsService + campusLogisticsService',
    templateId: 'tpl_campus_logistics',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'campus_logistics',
    historicalCanonical17Ids: ['digital_library', 'boarding_hostel', 'school_transport'],
    legacyAliases: [
      'feat_campus_logistics',
      'digital_library',
      'boarding_hostel',
      'school_transport',
      'feat_logistics_elibrary',
      'feat_logistics_boarding_house',
      'feat_logistics_transportation',
      'feat_gps_telemetry',
      'central_vehicle_tracking_integration'
    ],
    mandatoryDependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['gate_security_pickup', 'school_communications'],
    incompatibleWith: [],
    requiredSharedServices: [],
    optionalSharedServices: [],
    migrationVersions: getCanonicalMigrationsForFeature('campus_logistics'),
    apiPrefixes: ['/api/v1/logistics', '/api/v1/logistics/independent'],
    databaseTables: [
      'production.logistics_configurations',
      'production.logistics_hostel_buildings',
      'production.logistics_transport_routes',
      'production.logistics_library_items'
    ],
    scriptIds: ['run_migrations'],
    permissions: [
      PERMISSIONS.logisticsConfigurationManage,
      PERMISSIONS.logisticsLibraryManage,
      PERMISSIONS.logisticsHostelManage,
      PERMISSIONS.logisticsTransportManage
    ],
    keywords: ['logistics', 'library', 'e-library', 'books', 'boarding', 'hostel', 'dormitory', 'dining', 'transport', 'bus', 'fleet', 'vehicle tracking'],
    subCapabilities: CAMPUS_LOGISTICS_SUB_CAPABILITIES,
    independentSchoolOwnedData: true,
    description:
      'Unified F15 Campus Logistics domain containing four independently selectable, independently configurable, independently entitled, and independently readiness-evaluable capabilities: digital_library, boarding_hostel, school_transport, and readiness-gated central_vehicle_tracking_integration.'
  },
  {
    code: 'F20',
    featureId: 'school_legacy_data_migration',
    displayName: 'F20 — School Legacy Data Migration & Historical Records Onboarding Engine (SLDM-HROE)',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    owningEngine: 'legacyMigrationService + vertexAiExtractionService',
    templateId: 'school-legacy-data-migration-v1',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'school_legacy_data_migration',
    historicalCanonical17Ids: ['school_legacy_data_migration'],
    legacyAliases: ['sldm_hroe', 'legacy_data_migration', 'f20'],
    mandatoryDependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: ['student_guardian_management', 'cf_hr', 'attendance_punctuality', 'academic_records_reporting', 'school_finance'],
    incompatibleWith: [],
    requiredSharedServices: [],
    optionalSharedServices: ['central_ai_gateway', 'central_storage'],
    migrationVersions: getCanonicalMigrationsForFeature('school_legacy_data_migration'),
    apiPrefixes: ['/api/v1/legacy-migration'],
    databaseTables: [
      'production.legacy_migration_projects',
      'production.legacy_migration_source_documents',
      'production.legacy_migration_extraction_jobs',
      'production.legacy_migration_extracted_records',
      'production.legacy_migration_mapping_profiles',
      'production.legacy_migration_validation_issues',
      'production.legacy_migration_import_batches',
      'production.legacy_migration_batch_items',
      'production.legacy_migration_approvals',
      'production.legacy_migration_record_links',
      'production.legacy_migration_audit_logs'
    ],
    scriptIds: ['run_migrations', 'provision_tenant_db'],
    permissions: [
      PERMISSIONS.legacyMigrationRead,
      PERMISSIONS.legacyMigrationProjectCreate,
      PERMISSIONS.legacyMigrationUpload,
      PERMISSIONS.legacyMigrationExtract,
      PERMISSIONS.legacyMigrationApprove,
      PERMISSIONS.legacyMigrationExecute
    ],
    keywords: ['legacy migration', 'historical records', 'onboarding', 'ocr', 'vertex ai', 'archive', 'broadsheet', 'import', 'f20', 'sldm-hroe'],
    independentSchoolOwnedData: true,
    description:
      'Independently provisionable school-local legacy data migration and historical records onboarding engine (SLDM-HROE) with multiformat ingestion, Vertex AI advisory extraction, field mapping, 7-state validation, Principal/Proprietor approval gates, and idempotent import.'
  },
  {
    code: 'F21',
    featureId: 'staff_payroll_management',
    displayName: 'F21 — Staff Salaries, Allowances & Payments Management',
    classification: 'school_owned_reusable_feature',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    owningEngine: 'staffPayrollService + payrollPspDisbursementService',
    templateId: 'staff-payroll-v1',
    templateVersion: '1.0.0',
    canonicalFeatureId: 'staff_payroll_management',
    historicalCanonical17Ids: ['staff_payroll_management'],
    legacyAliases: ['f21'],
    mandatoryDependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: ['cf_hr', 'school_finance', 'school_communications'],
    incompatibleWith: [],
    requiredSharedServices: [],
    optionalSharedServices: ['central_payment_connectivity'],
    migrationVersions: getCanonicalMigrationsForFeature('staff_payroll_management'),
    apiPrefixes: ['/api/v1/school-payroll'],
    databaseTables: ['school_payroll.payroll_batches', 'school_payroll.payroll_line_items', 'school_payroll.payslips'],
    scriptIds: ['run_migrations'],
    permissions: [PERMISSIONS.payrollView, PERMISSIONS.payrollPrepare, PERMISSIONS.payrollFinalize],
    keywords: ['payroll', 'salary', 'salaries', 'allowances', 'payslip', 'deductions', 'paye', 'pension', 'f21'],
    independentSchoolOwnedData: true,
    description: 'Independently provisionable school staff payroll, salary grades, allowances, deductions, governance modes A/B/C, PSP salary disbursements, F11 accounting integration, and employee self-service payslips.'
  }
];

// ============================================================================
// COMPLETE F1–F17 -> 15-FEATURE CANONICAL REFACTORING MANIFEST (Part 4.3)
// ============================================================================

export const CANONICAL_REFACTORING_MANIFEST: readonly CanonicalRefactoringManifestEntry[] = [
  ...CFIPRE_15_FEATURE_INVENTORY.filter(f => f.featureId !== 'campus_logistics').map(f => ({
    oldFeatureId: f.featureId,
    oldCode: f.code,
    newCanonicalFeatureId: f.featureId,
    newCode: f.code,
    childCapabilityId: null,
    oldTemplateId: f.templateId,
    newTemplateId: f.templateId,
    affectedMigrations: f.migrationVersions,
    affectedApis: f.apiPrefixes,
    affectedEngines: [f.owningEngine],
    affectedPermissions: f.permissions,
    dataOwnershipImpact: 'No schema move; remains strictly school-instance-owned with Forced RLS.',
    backwardCompatibilityPolicy: 'preserved_alias_and_dual_resolution' as const,
    deprecationVersion: 'v2.0.0',
    existingInstanceMigrationPolicy: 'Zero-downtime identity preservation; existing entitlements remain valid.'
  })),
  {
    oldFeatureId: 'digital_library',
    oldCode: 'F15',
    newCanonicalFeatureId: 'campus_logistics',
    newCode: 'F15',
    childCapabilityId: 'digital_library',
    oldTemplateId: 'tpl_digital_library',
    newTemplateId: 'tpl_campus_logistics_digital_library',
    affectedMigrations: getCanonicalMigrationsForChildCapability('digital_library'),
    affectedApis: ['/api/v1/logistics/library', '/api/v1/independent-logistics/library'],
    affectedEngines: ['independentLogisticsService', 'campusLogisticsService'],
    affectedPermissions: [PERMISSIONS.logisticsLibraryRead, PERMISSIONS.logisticsLibraryManage, PERMISSIONS.logisticsLibraryStorageManage],
    dataOwnershipImpact: 'School-owned library tables and storage remain unchanged; scoped under campus_logistics.digital_library.',
    backwardCompatibilityPolicy: 'parent_feature_with_independent_child_capability',
    deprecationVersion: 'v2.0.0',
    existingInstanceMigrationPolicy: 'Existing digital_library entitlements automatically enable campus_logistics with child capability digital_library only.'
  },
  {
    oldFeatureId: 'boarding_hostel',
    oldCode: 'F16',
    newCanonicalFeatureId: 'campus_logistics',
    newCode: 'F15',
    childCapabilityId: 'boarding_hostel',
    oldTemplateId: 'tpl_boarding_hostel',
    newTemplateId: 'tpl_campus_logistics_boarding_hostel',
    affectedMigrations: getCanonicalMigrationsForChildCapability('boarding_hostel'),
    affectedApis: ['/api/v1/logistics/hostel', '/api/v1/logistics/exeat', '/api/v1/logistics/dining'],
    affectedEngines: ['independentLogisticsService', 'campusLogisticsService'],
    affectedPermissions: [PERMISSIONS.logisticsHostelRead, PERMISSIONS.logisticsHostelManage, PERMISSIONS.logisticsExeatApprove],
    dataOwnershipImpact: 'School-owned boarding/hostel/dining tables remain isolated; scoped under campus_logistics.boarding_hostel.',
    backwardCompatibilityPolicy: 'parent_feature_with_independent_child_capability',
    deprecationVersion: 'v2.0.0',
    existingInstanceMigrationPolicy: 'Existing boarding_hostel entitlements automatically enable campus_logistics with child capability boarding_hostel only.'
  },
  {
    oldFeatureId: 'school_transport',
    oldCode: 'F17',
    newCanonicalFeatureId: 'campus_logistics',
    newCode: 'F15',
    childCapabilityId: 'school_transport',
    oldTemplateId: 'tpl_school_transport',
    newTemplateId: 'tpl_campus_logistics_school_transport',
    affectedMigrations: getCanonicalMigrationsForChildCapability('school_transport'),
    affectedApis: ['/api/v1/logistics/transport', '/api/v1/independent-logistics/transport'],
    affectedEngines: ['independentLogisticsService', 'campusLogisticsService'],
    affectedPermissions: [PERMISSIONS.logisticsTransportRead, PERMISSIONS.logisticsTransportManage, PERMISSIONS.logisticsTransportPassengersManage],
    dataOwnershipImpact: 'School-owned transport routes and passenger manifests remain isolated; optional central_vehicle_tracking remains readiness-gated.',
    backwardCompatibilityPolicy: 'parent_feature_with_independent_child_capability',
    deprecationVersion: 'v2.0.0',
    existingInstanceMigrationPolicy: 'Existing school_transport entitlements automatically enable campus_logistics with child capability school_transport only.'
  },
  {
    oldFeatureId: 'feat_gps_telemetry',
    oldCode: 'LEGACY_GPS',
    newCanonicalFeatureId: 'campus_logistics',
    newCode: 'F15',
    childCapabilityId: 'central_vehicle_tracking_integration',
    oldTemplateId: 'tpl_gps_telemetry',
    newTemplateId: 'tpl_campus_logistics_vehicle_tracking',
    affectedMigrations: getCanonicalMigrationsForChildCapability('central_vehicle_tracking_integration'),
    affectedApis: ['/api/v1/logistics/gps'],
    affectedEngines: ['campusLogisticsService', 'centralVehicleTrackingService'],
    affectedPermissions: [PERMISSIONS.logisticsGpsRead, PERMISSIONS.logisticsGpsManage],
    dataOwnershipImpact: 'Readiness-gated until central_vehicle_tracking shared service exits planned_deferred; never blocks sibling logistics capabilities.',
    backwardCompatibilityPolicy: 'parent_feature_with_independent_child_capability',
    deprecationVersion: 'v2.0.0',
    existingInstanceMigrationPolicy: 'Maps to campus_logistics with child capability central_vehicle_tracking_integration (remains disabled/readiness-gated until central_vehicle_tracking is operational).'
  }
];

// ============================================================================
// LOOKUP & IDENTITY RESOLUTION HELPERS
// ============================================================================

const FEATURE_BY_ID = new Map<CfipreCanonicalId, Cfipre15FeatureDefinition>(
  CFIPRE_15_FEATURE_INVENTORY.map(f => [f.featureId, f])
);

const SUB_CAPABILITY_BY_ID = new Map<CampusLogisticsCapabilityId, CfipreSubCapabilityDefinition>(
  CAMPUS_LOGISTICS_SUB_CAPABILITIES.map(c => [c.capabilityId, c])
);

const APPLICATION_BY_ID = new Map<CanonicalApplicationId, CfipreApplicationDefinition>(
  CFIPRE_APPLICATIONS.map(a => [a.applicationId, a])
);

const APPLICATION_SUITE_BY_ID = new Map<CfipreApplicationSuiteId, CfipreApplicationSuiteDefinition>(
  CFIPRE_APPLICATION_SUITES.map(s => [s.suiteId, s])
);

export function getCfipreApplication(applicationId: string): CfipreApplicationDefinition | undefined {
  return APPLICATION_BY_ID.get(applicationId as CanonicalApplicationId);
}

export function getCfipre15Feature(featureId: string): Cfipre15FeatureDefinition | undefined {
  return FEATURE_BY_ID.get(featureId as CfipreCanonicalId);
}

export function getCampusLogisticsSubCapability(
  capabilityId: string
): CfipreSubCapabilityDefinition | undefined {
  return SUB_CAPABILITY_BY_ID.get(capabilityId as CampusLogisticsCapabilityId);
}

export interface ResolvedCfipreIdentity {
  readonly recognized: boolean;
  readonly inputId: string;
  readonly canonicalFeatureId: CfipreCanonicalId | null;
  readonly childCapabilityId: CampusLogisticsCapabilityId | null;
  readonly wasLegacyAlias: boolean;
  /** True when the supplied identifier is retired/legacy and prohibited from independent canonical provisioning. */
  readonly independentProvisioningProhibited: boolean;
  readonly compatibilityWarning?: string;
  readonly reason?: string;
}

export function resolveCfipreFeatureIdentifier(rawId: string): ResolvedCfipreIdentity {
  const normalized = rawId.trim().toLowerCase();
  if (!normalized) {
    return {
      recognized: false,
      inputId: rawId,
      canonicalFeatureId: null,
      childCapabilityId: null,
      wasLegacyAlias: false,
      independentProvisioningProhibited: false,
      reason: 'Empty feature identifier.'
    };
  }

  // Direct match on canonical F0 + F1–F15
  if (FEATURE_BY_ID.has(normalized as CfipreCanonicalId)) {
    return {
      recognized: true,
      inputId: rawId,
      canonicalFeatureId: normalized as CfipreCanonicalId,
      childCapabilityId: null,
      wasLegacyAlias: false,
      independentProvisioningProhibited: false
    };
  }

  // Direct match or legacy alias on Campus Logistics child capability (never independently provisionable as a top-level feature)
  for (const sub of CAMPUS_LOGISTICS_SUB_CAPABILITIES) {
    if (sub.capabilityId === normalized || sub.legacyFeatureIds.includes(normalized)) {
      return {
        recognized: true,
        inputId: rawId,
        canonicalFeatureId: 'campus_logistics',
        childCapabilityId: sub.capabilityId,
        wasLegacyAlias: true,
        independentProvisioningProhibited: true,
        compatibilityWarning:
          `Legacy identifier '${rawId}' is retired from independent provisioning and maps to canonical F15 'campus_logistics' child capability '${sub.capabilityId}'.`
      };
    }
  }

  // Legacy alias match on F0–F15
  for (const feat of CFIPRE_15_FEATURE_INVENTORY) {
    if (feat.legacyAliases.includes(normalized)) {
      return {
        recognized: true,
        inputId: rawId,
        canonicalFeatureId: feat.featureId,
        childCapabilityId: null,
        wasLegacyAlias: true,
        independentProvisioningProhibited: true,
        compatibilityWarning:
          `Legacy alias '${rawId}' is retired from independent provisioning and maps to canonical feature '${feat.featureId}' (${feat.code}).`
      };
    }
  }

  // Delegate to authoritative canonicalSchoolFeatureCatalog resolver so zero legacy aliases are ever dropped
  const legacyRes = resolveToCanonicalIdentity(normalized);
  if (legacyRes.found && legacyRes.canonicalId && FEATURE_BY_ID.has(legacyRes.canonicalId as CfipreCanonicalId)) {
    const childCap = legacyRes.childCapabilityId ?? null;
    return {
      recognized: true,
      inputId: rawId,
      canonicalFeatureId: legacyRes.canonicalId as CfipreCanonicalId,
      childCapabilityId: childCap,
      wasLegacyAlias: legacyRes.wasRetiredAlias || Boolean(childCap),
      independentProvisioningProhibited: legacyRes.independentProvisioningProhibited,
      ...(legacyRes.compatibilityWarning ? { compatibilityWarning: legacyRes.compatibilityWarning } : {})
    };
  }

  return {
    recognized: false,
    inputId: rawId,
    canonicalFeatureId: null,
    childCapabilityId: null,
    wasLegacyAlias: false,
    independentProvisioningProhibited: false,
    reason: `Unregistered feature identifier '${rawId}'.`
  };
}

// ============================================================================
// MODULE 3 — NATURAL LANGUAGE FEATURE DISCOVERY
// ============================================================================

export function discoverFeaturesFromNaturalLanguage(
  request: CfipreNaturalLanguageDiscoveryRequest
): CfipreNaturalLanguageDiscoveryResult {
  const rawQuery = (request.query || '').trim();
  const lowered = rawQuery.toLowerCase();

  const matches: CfipreNaturalLanguageMatch[] = [];
  const matchedTokens = new Set<string>();

  for (const feat of CFIPRE_15_FEATURE_INVENTORY) {
    const hitKeywords = feat.keywords.filter(kw => lowered.includes(kw.toLowerCase()));
    const subCaps: CampusLogisticsCapabilityId[] = [];

    if (feat.featureId === 'campus_logistics') {
      if (/\b(library|e-library|books|reading)\b/.test(lowered)) subCaps.push('digital_library');
      if (/\b(boarding|hostel|dorm|dormitory|exeat|dining)\b/.test(lowered)) subCaps.push('boarding_hostel');
      if (/\b(transport|bus|fleet|route|shuttle)\b/.test(lowered)) subCaps.push('school_transport');
      if (/\b(gps|vehicle tracking|telemetry)\b/.test(lowered)) subCaps.push('central_vehicle_tracking_integration');
    }

    if (hitKeywords.length > 0 || subCaps.length > 0) {
      hitKeywords.forEach(k => matchedTokens.add(k));
      const score = Math.min(0.99, 0.55 + hitKeywords.length * 0.14 + subCaps.length * 0.15);
      matches.push({
        featureId: feat.featureId,
        code: feat.code,
        displayName: feat.displayName,
        subCapabilityIds: subCaps,
        matchedKeywords: hitKeywords,
        confidence: Number(score.toFixed(2)),
        reason:
          subCaps.length > 0
            ? `Matched keywords [${hitKeywords.join(', ')}] and Campus Logistics sub-capabilities [${subCaps.join(', ')}].`
            : `Matched domain keywords [${hitKeywords.join(', ')}].`
      });
    }
  }

  const matchedIds = new Set(matches.map(m => m.featureId));
  const recommendedSuites: CanonicalFeatureSuiteId[] = [];
  if (matchedIds.has('school_administration') && matchedIds.has('student_guardian_management')) {
    recommendedSuites.push('administration');
  }
  if (matchedIds.has('curriculum_intelligence') && matchedIds.has('lesson_planning_delivery')) {
    recommendedSuites.push('teaching');
  }
  if (matchedIds.has('question_bank_assessment') && (matchedIds.has('secure_cbt') || matchedIds.has('academic_records_reporting'))) {
    recommendedSuites.push('assessment');
  }
  if (matchedIds.has('school_finance')) {
    recommendedSuites.push('accounts_billing');
  }
  if (matchedIds.has('campus_logistics') || matchedIds.has('gate_security_pickup') || matchedIds.has('school_communications')) {
    recommendedSuites.push('logistics_support');
  }

  const recommendedApplications: CanonicalApplicationId[] = [];
  if (request.preferredApplicationId) {
    recommendedApplications.push(request.preferredApplicationId);
  } else {
    recommendedApplications.push('app_curriculum_flow');
    if (/\b(sovereign cbt|standalone cbt|dedicated cbt)\b/.test(lowered)) {
      recommendedApplications.push('app_cbt_sovereign');
    }
  }

  const stopWords = new Set(['we', 'need', 'want', 'for', 'our', 'school', 'with', 'and', 'the', 'to', 'a', 'an', 'of', 'in', 'plus', 'also']);
  const queryWords = lowered
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !stopWords.has(w));
  const unresolvedTerms = queryWords.filter(w => ![...matchedTokens].some(kw => kw.includes(w) || w.includes(kw)));

  return {
    query: rawQuery,
    recommendedApplications,
    matchedFeatures: matches.sort((a, b) => b.confidence - a.confidence),
    recommendedSuites,
    unresolvedTerms: [...new Set(unresolvedTerms)].slice(0, 12)
  };
}

// ============================================================================
// MODULES 4, 5 & 6 — COMPOSITION, DEPENDENCIES, COMPATIBILITY & TEMPLATES
// ============================================================================

const TEMPLATE_ARTIFACT_PATHS: Readonly<Record<string, string>> = {
  'sirat-school-auth': 'packages/shared-types/src/schoolInstanceAuthTemplate.ts',
  'curriculum-flow-hr-management': 'src/data/hrManagementFeatureTemplate.ts',
  'tpl_school_administration': 'packages/shared-types/src/schoolAdministrationTemplate.ts',
  'tpl_student_guardian_management': 'src/data/sevenFeatureTemplates.ts',
  'tpl_attendance_punctuality': 'src/data/canonicalSchoolFeatureCatalog.ts',
  'tpl_curriculum_intelligence': 'src/data/canonicalSchoolFeatureCatalog.ts',
  'tpl_lesson_planning_delivery': 'src/data/sevenFeatureTemplates.ts',
  'tpl_question_bank_assessment': 'src/data/canonicalSchoolFeatureCatalog.ts',
  'tpl_secure_cbt': 'src/data/sevenFeatureTemplates.ts',
  'tpl_adaptive_learning_remedial': 'src/data/sevenFeatureTemplates.ts',
  'tpl_academic_records_reporting': 'packages/shared-types/src/academicRecords.ts',
  'school-finance-v1': 'src/data/remediatedFeatureTemplates.ts',
  'tpl_school_finance': 'src/data/remediatedFeatureTemplates.ts',
  'tpl_parent_guardian_engagement': 'src/data/sevenFeatureTemplates.ts',
  'tpl_school_communications': 'src/data/canonicalSchoolFeatureCatalog.ts',
  'tpl_gate_security_pickup': 'src/data/remediatedFeatureTemplates.ts',
  'tpl_campus_logistics': 'src/data/remediatedFeatureTemplates.ts',
  'tpl_campus_logistics_digital_library': 'src/data/remediatedFeatureTemplates.ts',
  'tpl_campus_logistics_boarding_hostel': 'src/data/remediatedFeatureTemplates.ts',
  'tpl_campus_logistics_school_transport': 'src/data/remediatedFeatureTemplates.ts',
  'tpl_campus_logistics_vehicle_tracking': 'src/data/canonicalSchoolFeatureCatalog.ts',
  'school-legacy-data-migration-v1': 'src/data/legacyDataMigrationFeatureTemplate.ts',
  'staff-payroll-v1': 'packages/shared-types/src/staffPayroll.ts'
};

export function resolveCfipreComposition(
  request: CfipreCompositionRequest,
  workspaceRoot = process.cwd()
): CfipreCompositionResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const conflicts: Array<{ left: string; right: string; reason: string }> = [];
  const circularDependencies: string[][] = [];
  const legacyAliasResolutions: Array<{
    inputId: string;
    canonicalFeatureId: CfipreCanonicalId;
    childCapabilityId: CampusLogisticsCapabilityId | null;
    independentProvisioningProhibited: boolean;
    warning: string;
  }> = [];

  // 1. Resolve applications (single app, multi-app, and application suites)
  const appSet = new Set<CanonicalApplicationId>();
  const featureSuiteSet = new Set<CanonicalFeatureSuiteId>(request.featureSuites ?? []);
  const rawFeatureInputs: string[] = [...(request.features ?? [])];
  const explicitSubCaps = new Set<CampusLogisticsCapabilityId>();
  const allowLegacyAliases = request.allowLegacyAliases !== false;

  // Validate explicitly supplied F15 child capabilities up-front
  for (const rawCap of request.campusLogisticsCapabilities ?? []) {
    const normalizedCap = String(rawCap).trim().toLowerCase();
    if (isCampusLogisticsCapabilityId(normalizedCap)) {
      explicitSubCaps.add(normalizedCap);
      continue;
    }
    // Check if a legacy logistics alias was passed inside campusLogisticsCapabilities
    const capRes = resolveCfipreFeatureIdentifier(rawCap);
    if (capRes.recognized && capRes.canonicalFeatureId === 'campus_logistics' && capRes.childCapabilityId) {
      if (!allowLegacyAliases) {
        errors.push(
          `Legacy capability alias '${rawCap}' cannot be independently provisioned; supply canonical child capability '${capRes.childCapabilityId}' under 'campus_logistics'.`
        );
      } else {
        explicitSubCaps.add(capRes.childCapabilityId);
        const warning =
          capRes.compatibilityWarning ??
          `Legacy capability alias '${rawCap}' mapped to F15 child capability '${capRes.childCapabilityId}'.`;
        legacyAliasResolutions.push({
          inputId: rawCap,
          canonicalFeatureId: 'campus_logistics',
          childCapabilityId: capRes.childCapabilityId,
          independentProvisioningProhibited: true,
          warning
        });
        warnings.push(warning);
      }
    } else {
      errors.push(`Unknown Campus Logistics sub-capability '${rawCap}'.`);
    }
  }

  if (request.applicationId) appSet.add(request.applicationId);
  for (const appId of request.applicationIds ?? []) appSet.add(appId);

  for (const appSuiteId of request.applicationSuites ?? []) {
    const appSuite = APPLICATION_SUITE_BY_ID.get(appSuiteId);
    if (!appSuite) {
      errors.push(`Unknown application suite '${appSuiteId}'.`);
      continue;
    }
    appSuite.applicationIds.forEach(a => appSet.add(a));
    appSuite.includedFeatureSuites.forEach(s => featureSuiteSet.add(s));
    appSuite.includedFeatures.forEach(f => rawFeatureInputs.push(f));
  }

  if (request.naturalLanguageRequest?.trim()) {
    const nl = discoverFeaturesFromNaturalLanguage({
      query: request.naturalLanguageRequest,
      preferredApplicationId: request.applicationId
    });
    if (appSet.size === 0) {
      nl.recommendedApplications.forEach(a => appSet.add(a));
    }
    for (const m of nl.matchedFeatures) {
      rawFeatureInputs.push(m.featureId);
      m.subCapabilityIds.forEach(sc => explicitSubCaps.add(sc));
    }
  }

  if (appSet.size === 0) {
    errors.push('At least one applicationId, applicationIds, applicationSuites, or naturalLanguageRequest must be provided.');
  }

  const resolvedApplications = [...appSet];

  // Validate application existence, provisionability, and pairwise compatibility
  for (const appId of resolvedApplications) {
    const def = APPLICATION_BY_ID.get(appId);
    if (!def) {
      errors.push(`Unregistered application '${appId}'.`);
      continue;
    }
    if (!def.provisionable) {
      errors.push(`Application '${appId}' (${def.displayName}) is not provisionable as a customer instance.`);
    }
  }

  for (let i = 0; i < resolvedApplications.length; i++) {
    for (let j = i + 1; j < resolvedApplications.length; j++) {
      const a = APPLICATION_BY_ID.get(resolvedApplications[i]);
      const b = APPLICATION_BY_ID.get(resolvedApplications[j]);
      if (a && b && (a.incompatibleWithApplications.includes(b.applicationId) || b.incompatibleWithApplications.includes(a.applicationId))) {
        const reason = `Applications '${a.applicationId}' and '${b.applicationId}' are incompatible in a single composition.`;
        conflicts.push({ left: a.applicationId, right: b.applicationId, reason });
        errors.push(reason);
      }
    }
  }

  // 2. Expand feature suites (deduplicating overlaps cleanly; never auto-enabling F15 child capabilities)
  const seenInputs = new Map<string, number>();
  const deduplicatedInputs: string[] = [];
  const requestedOptionalSuiteFeatures = new Set<string>([
    ...(request.includeOptionalSuiteFeatures ?? []),
    ...(request.optionalSuiteFeatures ?? [])
  ]);

  for (const suiteId of featureSuiteSet) {
    const suite = CANONICAL_FEATURE_SUITES.find(s => s.suiteId === suiteId);
    if (!suite) {
      errors.push(`Unknown feature suite '${suiteId}'.`);
      continue;
    }
    for (const fid of suite.requiredFeatureIds) {
      rawFeatureInputs.push(fid);
    }
    for (const optId of suite.optionalFeatureIds) {
      if (requestedOptionalSuiteFeatures.has(optId)) {
        rawFeatureInputs.push(optId);
      }
    }
  }

  // 3. Inject F0 mandatory foundation whenever any school application is selected
  const requiresF0 = resolvedApplications.some(appId => APPLICATION_BY_ID.get(appId)?.requiresSchoolInstanceFoundationF0);
  const directCanonicalSet = new Set<CfipreCanonicalId>();
  if (requiresF0) {
    directCanonicalSet.add(CFIPRE_FOUNDATION_ID);
  }
  for (const appId of resolvedApplications) {
    const def = APPLICATION_BY_ID.get(appId);
    if (def && rawFeatureInputs.length === 0 && featureSuiteSet.size === 0 && explicitSubCaps.size === 0) {
      def.defaultFeatureIds.forEach(fid => directCanonicalSet.add(fid));
    }
  }

  // 4. Resolve individual feature inputs + legacy aliases + F15 sub-capabilities
  for (const raw of rawFeatureInputs) {
    const res = resolveCfipreFeatureIdentifier(raw);
    if (!res.recognized || !res.canonicalFeatureId) {
      errors.push(res.reason || `Unregistered feature '${raw}'.`);
      continue;
    }

    if (res.wasLegacyAlias && !allowLegacyAliases) {
      errors.push(
        res.childCapabilityId
          ? `Legacy identifier '${raw}' cannot be provisioned independently; select canonical feature '${res.canonicalFeatureId}' with child capability '${res.childCapabilityId}'.`
          : `Legacy alias '${raw}' cannot be provisioned independently; select canonical feature '${res.canonicalFeatureId}'.`
      );
      continue;
    }

    const dedupeKey = res.childCapabilityId ? `${res.canonicalFeatureId}:${res.childCapabilityId}` : res.canonicalFeatureId;
    const prevCount = seenInputs.get(dedupeKey) ?? 0;
    seenInputs.set(dedupeKey, prevCount + 1);
    if (prevCount >= 1) {
      deduplicatedInputs.push(raw);
    }

    if (res.wasLegacyAlias) {
      const warning =
        res.compatibilityWarning ??
        (res.childCapabilityId
          ? `Legacy identifier '${raw}' mapped to '${res.canonicalFeatureId}' child capability '${res.childCapabilityId}'.`
          : `Legacy alias '${raw}' mapped to canonical feature '${res.canonicalFeatureId}'.`);
      legacyAliasResolutions.push({
        inputId: raw,
        canonicalFeatureId: res.canonicalFeatureId,
        childCapabilityId: res.childCapabilityId,
        independentProvisioningProhibited: res.independentProvisioningProhibited,
        warning
      });
      warnings.push(warning);
    }

    directCanonicalSet.add(res.canonicalFeatureId);
    if (res.childCapabilityId) {
      explicitSubCaps.add(res.childCapabilityId);
    }
  }

  // If Campus Logistics sub-capabilities were selected explicitly, ensure parent F15 is present.
  // CRITICAL CANONICAL RULE: Selecting campus_logistics (or logistics_support suite) without explicit
  // child capabilities MUST NOT automatically activate digital_library, boarding_hostel,
  // school_transport, or central_vehicle_tracking_integration.
  if (explicitSubCaps.size > 0) {
    directCanonicalSet.add('campus_logistics');
  } else if (directCanonicalSet.has('campus_logistics')) {
    warnings.push(
      'campus_logistics (F15) selected with zero explicit child capabilities; no child capabilities (digital_library, boarding_hostel, school_transport, central_vehicle_tracking_integration) were automatically activated.'
    );
  }

  // 4b. Optional entitlement enforcement (parent entitlement never auto-activates child capabilities)
  if (request.entitledFeatures !== undefined || request.entitledCampusLogisticsCapabilities !== undefined) {
    const entitlementEval = evaluateCanonicalFeatureEntitlements({
      entitledFeatures: request.entitledFeatures ?? [],
      entitledChildCapabilities: request.entitledCampusLogisticsCapabilities
        ? { campus_logistics: request.entitledCampusLogisticsCapabilities }
        : undefined,
      requestedFeatures: [...directCanonicalSet],
      requestedCampusLogisticsCapabilities: explicitSubCaps.size > 0 ? [...explicitSubCaps] : undefined
    });
    for (const blockedFeature of entitlementEval.deniedFeatures) {
      errors.push(`Entitlement denied for feature '${blockedFeature.canonicalId ?? blockedFeature.inputId}': ${blockedFeature.reason}`);
    }
    for (const blockedChild of entitlementEval.deniedChildCapabilities) {
      errors.push(
        `Entitlement denied for Campus Logistics child capability '${blockedChild.capabilityId}': ${blockedChild.reason}`
      );
    }
  }

  // 5. Transitive dependency resolution & cycle detection (Module 4)
  const visited = new Set<string>();
  const activeStack: string[] = [];
  const installOrder: CfipreCanonicalId[] = [];
  const autoIncluded = new Set<CfipreCanonicalId>();

  const getDeps = (fid: string): readonly string[] => {
    if (request.customDependencyOverrides && fid in request.customDependencyOverrides) {
      return request.customDependencyOverrides[fid];
    }
    const def = FEATURE_BY_ID.get(fid as CfipreCanonicalId);
    return def?.mandatoryDependencies ?? [];
  };

  const getConflicts = (fid: string): readonly string[] => {
    if (request.customConflictOverrides && fid in request.customConflictOverrides) {
      return request.customConflictOverrides[fid];
    }
    const def = FEATURE_BY_ID.get(fid as CfipreCanonicalId);
    return def?.incompatibleWith ?? [];
  };

  const visit = (fid: string, requestedDirectly: boolean) => {
    const stackIdx = activeStack.indexOf(fid);
    if (stackIdx !== -1) {
      const cycle = [...activeStack.slice(stackIdx), fid];
      circularDependencies.push(cycle);
      errors.push(`Circular dependency detected: ${cycle.join(' -> ')}.`);
      return;
    }
    if (visited.has(fid)) return;

    const isKnown = FEATURE_BY_ID.has(fid as CfipreCanonicalId) || Boolean(request.customDependencyOverrides?.[fid]);
    if (!isKnown) {
      errors.push(`Mandatory dependency '${fid}' is not registered.`);
      return;
    }

    activeStack.push(fid);
    for (const dep of getDeps(fid)) {
      visit(dep, false);
    }
    activeStack.pop();
    visited.add(fid);

    if (FEATURE_BY_ID.has(fid as CfipreCanonicalId)) {
      const cfid = fid as CfipreCanonicalId;
      installOrder.push(cfid);
      if (!requestedDirectly && !directCanonicalSet.has(cfid)) {
        autoIncluded.add(cfid);
      }
    }
  };

  for (const fid of [...directCanonicalSet].sort()) {
    visit(fid, true);
  }

  // Ensure F0 is strictly first in topological order when present
  const orderedWithF0First = installOrder.includes(CFIPRE_FOUNDATION_ID)
    ? [CFIPRE_FOUNDATION_ID, ...installOrder.filter(f => f !== CFIPRE_FOUNDATION_ID)]
    : [...installOrder];

  // 6. Feature compatibility & conflict check (Module 5)
  for (const fid of orderedWithF0First) {
    // Check application support
    const def = FEATURE_BY_ID.get(fid);
    if (def && resolvedApplications.length > 0) {
      const supportedByAny = resolvedApplications.some(appId => def.supportedApplications.includes(appId));
      if (!supportedByAny) {
        const reason = `Feature '${fid}' is not supported by selected application(s): [${resolvedApplications.join(', ')}].`;
        conflicts.push({ left: fid, right: resolvedApplications.join(','), reason });
        errors.push(reason);
      }
    }

    // Check pairwise feature conflicts
    for (const conflictTarget of getConflicts(fid)) {
      if (orderedWithF0First.includes(conflictTarget as CfipreCanonicalId)) {
        const alreadyLogged = conflicts.some(
          c => (c.left === fid && c.right === conflictTarget) || (c.left === conflictTarget && c.right === fid)
        );
        if (!alreadyLogged) {
          const reason = `Features '${fid}' and '${conflictTarget}' are mutually incompatible.`;
          conflicts.push({ left: fid, right: conflictTarget, reason });
          errors.push(reason);
        }
      }
    }
  }

  // 7. Resolve templates, shared services, migrations & scripts (Module 6)
  const resolvedTemplates: CfipreResolvedTemplateBinding[] = [];
  const requiredSharedServices = new Set<CanonicalCentralServiceId>();
  const optionalSharedServices = new Set<CanonicalCentralServiceId>();
  const migrationSet = new Set<number>();
  const scriptSet = new Set<string>();

  const primaryApp: CanonicalApplicationId = resolvedApplications[0] ?? 'app_curriculum_flow';

  for (const fid of orderedWithF0First) {
    const def = FEATURE_BY_ID.get(fid);
    if (!def) continue;

    const appForFeature =
      resolvedApplications.find(a => def.supportedApplications.includes(a)) ?? primaryApp;
    const artifactRelPath = TEMPLATE_ARTIFACT_PATHS[def.templateId];
    const verifiedOnDisk = Boolean(artifactRelPath && existsSync(path.join(workspaceRoot, artifactRelPath)));

    resolvedTemplates.push({
      templateId: def.templateId,
      templateVersion: def.templateVersion,
      featureId: fid,
      applicationId: appForFeature,
      verifiedOnDisk
    });

    def.requiredSharedServices.forEach(s => requiredSharedServices.add(s));
    def.optionalSharedServices.forEach(s => optionalSharedServices.add(s));
    def.migrationVersions.forEach(v => migrationSet.add(v));
    def.scriptIds.forEach(sc => scriptSet.add(sc));

    if (fid === 'campus_logistics') {
      for (const subId of explicitSubCaps) {
        const sub = SUB_CAPABILITY_BY_ID.get(subId);
        if (!sub) continue;
        const subArtifact = TEMPLATE_ARTIFACT_PATHS[sub.templateId];
        resolvedTemplates.push({
          templateId: sub.templateId,
          templateVersion: sub.templateVersion,
          featureId: 'campus_logistics',
          subCapabilityId: subId,
          applicationId: appForFeature,
          verifiedOnDisk: Boolean(subArtifact && existsSync(path.join(workspaceRoot, subArtifact)))
        });
        sub.requiredSharedServices.forEach(s => requiredSharedServices.add(s));
        sub.optionalSharedServices.forEach(s => optionalSharedServices.add(s));
        sub.migrationVersions.forEach(v => migrationSet.add(v));
        sub.scriptIds.forEach(sc => scriptSet.add(sc));
      }
    }
  }

  return {
    valid: errors.length === 0,
    resolvedApplications,
    mandatoryFoundation: requiresF0 ? CFIPRE_FOUNDATION_ID : null,
    resolvedFeatures: orderedWithF0First,
    resolvedCampusLogisticsCapabilities: [...explicitSubCaps],
    installOrder: orderedWithF0First,
    autoIncludedDependencies: [...autoIncluded],
    deduplicatedInputs: [...new Set(deduplicatedInputs)],
    legacyAliasResolutions,
    resolvedTemplates,
    requiredSharedServices: [...requiredSharedServices],
    optionalSharedServices: [...optionalSharedServices].filter(s => !requiredSharedServices.has(s)),
    requiredMigrations: [...migrationSet].sort((a, b) => a - b),
    requiredScripts: [...scriptSet],
    circularDependencies,
    conflicts,
    errors,
    warnings
  };
}

export function getFeatureDependenciesSummary(featureId: string) {
  const res = resolveCfipreFeatureIdentifier(featureId);
  if (!res.recognized || !res.canonicalFeatureId) return null;
  const def = FEATURE_BY_ID.get(res.canonicalFeatureId);
  if (!def) return null;
  return {
    featureId: def.featureId,
    code: def.code,
    displayName: def.displayName,
    resolvedFromInput: featureId,
    childCapabilityId: res.childCapabilityId,
    mandatoryDependencies: def.mandatoryDependencies,
    optionalDependencies: def.optionalDependencies,
    requiredSharedServices: def.requiredSharedServices,
    optionalSharedServices: def.optionalSharedServices,
    migrationVersions: def.migrationVersions,
    scriptIds: def.scriptIds
  };
}

export function getFeatureCompatibilitySummary(featureId: string) {
  const res = resolveCfipreFeatureIdentifier(featureId);
  if (!res.recognized || !res.canonicalFeatureId) return null;
  const def = FEATURE_BY_ID.get(res.canonicalFeatureId);
  if (!def) return null;
  const canonicalDef = getCanonicalFeatureDefinition(def.canonicalFeatureId);

  return {
    featureId: def.featureId,
    code: def.code,
    supportedApplications: def.supportedApplications,
    incompatibleWith: def.incompatibleWith,
    canonicalCatalogLink: canonicalDef
      ? { canonicalId: canonicalDef.canonicalId, code: canonicalDef.code, name: canonicalDef.name }
      : null,
    historicalCanonical17Ids: def.historicalCanonical17Ids,
    childCapabilityId: res.childCapabilityId,
    registeredCatalogApplications: CFIPRE_APPLICATIONS.map(a => a.applicationId),
    catalogOwnershipEntries: CANONICAL_APPLICATION_OWNERSHIP_MAP.length
  };
}

export function listAllCfipreTemplates(workspaceRoot = process.cwd()): CfipreResolvedTemplateBinding[] {
  const templates: CfipreResolvedTemplateBinding[] = [];
  for (const feat of CFIPRE_15_FEATURE_INVENTORY) {
    const rel = TEMPLATE_ARTIFACT_PATHS[feat.templateId];
    templates.push({
      templateId: feat.templateId,
      templateVersion: feat.templateVersion,
      featureId: feat.featureId,
      applicationId: feat.owningApplicationId,
      verifiedOnDisk: Boolean(rel && existsSync(path.join(workspaceRoot, rel)))
    });
    if (feat.subCapabilities) {
      for (const sub of feat.subCapabilities) {
        const subRel = TEMPLATE_ARTIFACT_PATHS[sub.templateId];
        templates.push({
          templateId: sub.templateId,
          templateVersion: sub.templateVersion,
          featureId: feat.featureId,
          subCapabilityId: sub.capabilityId,
          applicationId: feat.owningApplicationId,
          verifiedOnDisk: Boolean(subRel && existsSync(path.join(workspaceRoot, subRel)))
        });
      }
    }
  }
  return templates;
}

export function validateCfipreTemplateBinding(
  templateId: string,
  workspaceRoot = process.cwd()
): { valid: boolean; templateId: string; artifactPath: string | null; existsOnDisk: boolean; errors: string[] } {
  const rel = TEMPLATE_ARTIFACT_PATHS[templateId] ?? null;
  if (!rel) {
    return {
      valid: false,
      templateId,
      artifactPath: null,
      existsOnDisk: false,
      errors: [`Template '${templateId}' is not registered in CFIPRE Template Intelligence.`]
    };
  }
  const full = path.join(workspaceRoot, rel);
  const exists = existsSync(full);
  return {
    valid: exists,
    templateId,
    artifactPath: rel,
    existsOnDisk: exists,
    errors: exists ? [] : [`Template artifact '${rel}' for '${templateId}' is missing on disk.`]
  };
}
