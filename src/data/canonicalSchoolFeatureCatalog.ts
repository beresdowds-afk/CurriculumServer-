/**
 * Authoritative Canonical School Feature Architecture Registry (F0–F15)
 *
 * Single source of truth for:
 *  - Mandatory Foundation F0: school_instance_iam
 *  - 15 Canonical Reusable School Features: F1 – F15 (F15 = campus_logistics with 4 independent child capabilities)
 *  - 5 Standardised Feature Suites expanding strictly to canonical IDs
 *  - 10 Platform-Owned Central Shared Services
 *  - 4 Registered Applications & Ownership Contracts
 *  - Complete Auditable Retired/Legacy Feature Consolidation Map
 *  - Evidence-Based Lifecycle & Readiness Evaluator (flags cannot bypass evidence)
 *  - Parent + Child Feature Entitlement Evaluator
 */

import {
  CAMPUS_LOGISTICS_CAPABILITY_IDS,
  CANONICAL_APPLICATION_IDS,
  CANONICAL_CENTRAL_SERVICE_IDS,
  CANONICAL_FEATURE_SUITE_IDS,
  CANONICAL_FOUNDATION_ID,
  CANONICAL_SCHOOL_FEATURE_IDS,
  isCampusLogisticsCapabilityId,
  type CampusLogisticsCapabilityId,
  type CanonicalApplicationId,
  type CanonicalApplicationOwnershipDefinition,
  type CanonicalCentralServiceDefinition,
  type CanonicalCentralServiceId,
  type CanonicalChildCapabilityDefinition,
  type CanonicalFeatureConfigValidationResult,
  type CanonicalFeatureDefinition,
  type CanonicalFeatureLifecycleStage,
  type CanonicalFeatureOrFoundationId,
  type CanonicalFeatureSuiteDefinition,
  type CanonicalFeatureSuiteId,
  type CanonicalIdResolution,
  type ChildCapabilityEntitlementStatus,
  type DerivedCanonicalReadiness,
  type DerivedChildCapabilityReadiness,
  type EvidenceCheckItem,
  type FeatureEntitlementEvaluationRequest,
  type FeatureEntitlementEvaluationResult,
  type FeatureReadinessEvidence,
  type RetiredFeatureConsolidationEntry
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import {
  DEFAULT_HR_MANAGEMENT_SETTINGS,
  validateHrManagementSettings
} from './hrManagementFeatureTemplate';
import {
  DEFAULT_SCHOOL_LEGACY_MIGRATION_SETTINGS,
  validateSchoolLegacyMigrationSettings
} from './legacyDataMigrationFeatureTemplate';
import {
  STUDENT_REGISTRATION_FEATURE_TEMPLATE,
  validateStudentRegistrationSettings
} from './sevenFeatureTemplates';
import { SIRAT_AUTHENTICATION_TEMPLATE } from '../../packages/shared-types/src/schoolInstanceAuthTemplate';
import {
  getCanonicalMigrationsForChildCapability,
  getCanonicalMigrationsForFeature
} from '../../packages/shared-types/src/canonicalMigrationRegistry';

const FORBIDDEN_SECRET_KEYS = new Set([
  'secret',
  'secretKey',
  'apiKey',
  'geminiApiKey',
  'password',
  'privateKey',
  'refreshToken',
  'accessToken',
  'credentials',
  'serviceAccountJson',
  'smtpPassword',
  'webhookSecret'
]);

const EMBEDDED_SECRET_VALUE_PATTERN =
  /(?:sk_live_|pk_live_|re_[A-Za-z0-9_]{12,}|BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY|AIza[0-9A-Za-z_-]{10,})/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function containsEmbeddedSecrets(input: unknown): boolean {
  if (typeof input === 'string') return EMBEDDED_SECRET_VALUE_PATTERN.test(input);
  if (Array.isArray(input)) return input.some(item => containsEmbeddedSecrets(item));
  if (isPlainObject(input)) {
    for (const [key, val] of Object.entries(input)) {
      if (FORBIDDEN_SECRET_KEYS.has(key)) return true;
      if (containsEmbeddedSecrets(val)) return true;
    }
  }
  return false;
}

function makeStandardValidator(
  featureName: string,
  requiredChecks?: (obj: Record<string, unknown>, errors: string[]) => void
): (input: unknown) => CanonicalFeatureConfigValidationResult {
  return (input: unknown) => {
    if (!isPlainObject(input)) {
      return { valid: false, errors: [`${featureName} configuration must be a plain object.`] };
    }
    if (containsEmbeddedSecrets(input)) {
      return {
        valid: false,
        errors: [`${featureName} configuration must never embed raw secrets, credentials, or API keys.`]
      };
    }
    const errors: string[] = [];
    if (requiredChecks) requiredChecks(input, errors);
    if (errors.length > 0) return { valid: false, errors };
    return { valid: true, errors: [], sanitizedSettings: { ...input } };
  };
}

function evidence(verified: boolean, artifacts: readonly string[], notes: string): EvidenceCheckItem {
  return { verified, artifacts, notes };
}

// ============================================================================
// F0 — MANDATORY FOUNDATION: SCHOOL INSTANCE IAM & AUTHENTICATION
// ============================================================================

export const CANONICAL_FOUNDATION_DEFINITION: CanonicalFeatureDefinition = {
  code: 'F0',
  canonicalId: CANONICAL_FOUNDATION_ID,
  kind: 'mandatory_foundation',
  name: 'School Instance IAM & Authentication',
  owner: 'Identity & Access Architecture Team (School Instance Security)',
  owningApplicationId: 'app_curriculum_flow',
  supportedApplications: ['app_curriculum_flow', 'app_cbt_sovereign'],
  responsibility:
    'Mandatory school-instance-local authentication, membership management, school-scoped RBAC, Google SSO/OIDC, CMAG OTP/MFA, session & refresh-token rotation, parent-ward access isolation, student/staff/proprietor/principal/ICT access controls, and authentication audit trails. Strictly separated from Curriculum Server Central IAM.',
  capabilities: [
    'school_instance_user_accounts',
    'local_authentication_and_authorization',
    'google_sso_oidc_integration',
    'cmag_otp_mfa_integration',
    'school_membership_management',
    'school_scoped_rbac',
    'permission_and_role_management',
    'session_management_and_refresh_token_rotation',
    'parent_guardian_access_isolation',
    'student_authentication_and_access_controls',
    'staff_teacher_authentication',
    'proprietor_principal_access_controls',
    'ict_support_staff_permissions',
    'auth_and_authz_audit_records',
    'account_lifecycle_management',
    'secure_logout_and_session_revocation'
  ],
  optionalCapabilities: [
    {
      capabilityId: 'google_oidc_sso',
      name: 'Google Workspace / OIDC SSO',
      description: 'School-scoped OIDC authentication using verified school redirect URIs.',
      defaultEnabled: true,
      requiresExternalCredentials: true,
      requiredCentralServices: ['central_iam'],
      honestReadinessNote: 'OIDC verification fails closed when Google OAuth client credentials are absent.'
    },
    {
      capabilityId: 'cmag_otp_mfa',
      name: 'CMAG OTP / MFA Verification',
      description: 'Step-up MFA challenges delivered through CMAG for privileged school roles.',
      defaultEnabled: true,
      requiresExternalCredentials: true,
      requiredCentralServices: ['central_messaging'],
      honestReadinessNote: 'Live SMS/WhatsApp OTP dispatch requires CMAG provider credentials.'
    }
  ],
  version: SIRAT_AUTHENTICATION_TEMPLATE.templateVersion,
  declaredLifecycleStage: 'provisionable',
  publishedFlag: true,
  provisionableFlag: true,
  dependencies: [],
  optionalDependencies: [],
  incompatibleWith: [],
  centralServiceDependencies: [
    {
      serviceId: 'central_iam',
      mode: 'mandatory',
      degradedBehaviorWhenUnavailable:
        'Central IAM ownership verification is required for school activation; existing local sessions remain independently verified by School Instance IAM.'
    },
    {
      serviceId: 'central_messaging',
      mode: 'optional',
      condition: 'Required when CMAG OTP/MFA is enabled for login challenges.',
      degradedBehaviorWhenUnavailable:
        'Password and local TOTP/session authentication remain operational while SMS/WhatsApp OTP fails closed.'
    }
  ],
  dataBoundary: {
    dataOwnership: 'school_local',
    crossTenantIsolation: 'forced_rls_tenant_scoped',
    sharedCrossSchoolPoolProhibited: true,
    databaseTables: [
      'production.tenant_users',
      'production.school_memberships',
      'production.school_roles',
      'production.school_role_permissions',
      'production.school_auth_sessions',
      'production.school_auth_refresh_tokens',
      'production.school_mfa_challenges',
      'production.school_auth_audit_logs',
      'production.school_invitations'
    ],
    requiredMigrations: getCanonicalMigrationsForFeature('school_instance_iam'),
    storageInfrastructure: 'none',
    storageQuotaEnforced: false,
    documentIsolationRules: [
      'Local IAM credentials, refresh token hashes, and membership rows are strictly scoped to tenant_id and application_instance_id.',
      'Central IAM verification never automatically establishes a school-instance session.'
    ]
  },
  iamRequirements: {
    consumesSchoolInstanceIam: true,
    independentAuthProhibited: true,
    jobTitlesNeverGrantPermissions: true,
    requiredRoles: ['proprietor', 'principal', 'ict_administrator', 'teacher', 'staff', 'parent', 'student'],
    requiredPermissions: [
      'iam.users.manage',
      'iam.roles.manage',
      'iam.sessions.revoke',
      'iam.audit.read',
      'iam.invitations.manage'
    ],
    accessControlBoundaries: [
      'Central IAM is strictly platform-level and never auto-establishes a school session.',
      'Every user authenticates independently into the specific school instance.',
      'Roles and permissions are bound to (tenant_id, application_instance_id).',
      'Parent/guardian access is strictly restricted to verified authorized wards.',
      'Zero central staff identity pool or shared staff DB dependency.'
    ],
    administrativeOperations: [
      'membership_activation',
      'role_assignment',
      'session_revocation',
      'mfa_policy_update',
      'account_suspension'
    ],
    readWritePermissions: {
      read: ['iam.users.read', 'iam.roles.read', 'iam.audit.read'],
      write: ['iam.users.manage', 'iam.roles.manage', 'iam.sessions.revoke', 'iam.invitations.manage']
    },
    sensitiveDataAccess: ['auth_audit_logs', 'mfa_recovery_state', 'session_metadata'],
    auditRequirements: [
      'Log every login, failed login, refresh token rotation/reuse detection, role change, invitation acceptance, and session revocation.'
    ]
  },
  provisioningRequirements: {
    templateId: 'school_instance_authentication_template',
    templateVersion: SIRAT_AUTHENTICATION_TEMPLATE.templateVersion,
    legacyCompatibilityIds: ['school_instance_authentication_template'],
    requiresHumanApproval: false,
    apiEndpoints: [
      '/api/v1/school-auth/login',
      '/api/v1/school-auth/refresh',
      '/api/v1/school-auth/logout',
      '/api/v1/school-auth/mfa/verify',
      '/api/v1/school-auth/memberships',
      '/api/v1/school-auth/roles',
      '/api/v1/school-auth/sessions'
    ]
  },
  acceptanceTests: [
    'server/authorization/siratAuthTemplate.test.ts',
    'server/authorization/iamLifecycle.test.ts',
    'server/authorization/centralOwnership.test.ts',
    'server/authorization/authorizationRepository.test.ts',
    'server/authorization/middleware.test.ts'
  ],
  readinessEvidence: {
    functionalImplementation: evidence(true, ['server/authorization/siratAuthService.ts', 'server/authorization/siratRoutes.ts'], 'Full local school IAM service and routes implemented.'),
    configurationSchema: evidence(true, ['packages/shared-types/src/schoolInstanceAuthTemplate.ts'], 'Strict template validator enforcing mandatory foundation and fail-closed policies.'),
    databaseMigration: evidence(true, ['src/db/migrations/008_identity_authorization_foundation.sql', 'src/db/migrations/052_school_instance_reusable_auth_template.sql', 'src/db/migrations/056_central_iam_school_ownership_authority.sql'], 'RLS-enforced IAM migrations verified.'),
    tenantIsolationTests: evidence(true, ['server/authorization/siratAuthTemplate.test.ts', 'server/authorization/centralOwnership.test.ts'], 'Cross-school session and ownership isolation verified.'),
    iamIntegration: evidence(true, ['server/authorization/siratAuthService.ts'], 'Authoritative school-local IAM foundation.'),
    centralServiceIntegration: evidence(true, ['server/authorization/centralOwnershipService.ts'], 'Central IAM ownership verification boundary enforced.'),
    provisioningTests: evidence(true, ['server/authorization/siratAuthTemplate.test.ts'], 'Mandatory provisioning verified.'),
    failureHandlingTests: evidence(true, ['server/authorization/siratAuthTemplate.test.ts', 'server/authorization/centralOwnership.test.ts'], 'Token reuse revocation and fail-closed checks tested.'),
    securityTests: evidence(true, ['server/authorization/middleware.test.ts', 'server/authorization/centralOwnership.test.ts'], 'Refresh-token rotation, RBAC, and anti-spoofing verified.'),
    acceptanceTests: evidence(true, ['server/authorization/siratAuthTemplate.test.ts', 'server/authorization/iamLifecycle.test.ts'], 'All IAM acceptance tests passing.'),
    operationalReadiness: evidence(true, ['server/authorization/siratRoutes.ts'], 'Production-ready mandatory foundation.')
  },
  defaultConfiguration: {
    enabledMethods: ['email_password', 'google_sso', 'phone_otp', 'email_otp'],
    registrationPolicy: 'invitation_only',
    loginPolicy: 'mfa_privileged',
    enforceRefreshTokenRotation: true,
    sessionTtlMinutes: 30,
    refreshTokenTtlDays: 14
  },
  validateConfiguration: makeStandardValidator('School Instance IAM', (obj, errors) => {
    const methods = Array.isArray(obj.enabledMethods) ? obj.enabledMethods : [];
    if (methods.length === 0) errors.push('enabledMethods must contain at least one authentication method.');
    const regPolicy = obj.registrationPolicy;
    if (regPolicy && !['invitation_only', 'approved_self_registration', 'admin_created_only'].includes(String(regPolicy))) {
      errors.push('registrationPolicy must be invitation_only, approved_self_registration, or admin_created_only.');
    }
    const loginPolicy = obj.loginPolicy;
    if (loginPolicy && !['standard', 'mfa_privileged', 'mfa_all'].includes(String(loginPolicy))) {
      errors.push('loginPolicy must be standard, mfa_privileged, or mfa_all.');
    }
    if (obj.enforceRefreshTokenRotation === false) {
      errors.push('enforceRefreshTokenRotation must remain enabled.');
    }
  }),
  honestLimitations: [
    'Live Google OIDC SSO requires configured OAuth client credentials per deployment.',
    'Live SMS/WhatsApp OTP delivery requires configured CMAG provider credentials.'
  ]
};

// ============================================================================
// F15 CAMPUS LOGISTICS — 4 INDEPENDENT CHILD CAPABILITIES
// ============================================================================

export const CAMPUS_LOGISTICS_CHILD_CAPABILITIES: readonly CanonicalChildCapabilityDefinition[] = [
  {
    capabilityId: 'digital_library',
    parentFeatureId: 'campus_logistics',
    name: 'Digital Library & Learning Resources',
    description:
      'School-owned digital library, resource catalogue, digital books, content organization, access management, and borrowing workflows. Consumes school-isolated Central Storage and optional Central Textbook Repository.',
    defaultEnabled: false,
    independentlySelectable: true,
    independentlyConfigurable: true,
    independentlyEntitleable: true,
    independentlyReadinessEvaluable: true,
    operationalStatus: 'provisionable',
    templateId: 'tpl_campus_logistics_digital_library',
    templateVersion: '2.0.0',
    legacyTemplateId: 'logistics-elibrary',
    legacyCompatibilityIds: ['digital_library', 'feat_logistics_elibrary', 'feat_library_management'],
    dependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: ['student_guardian_management'],
    centralServiceDependencies: [
      {
        serviceId: 'central_storage',
        mode: 'mandatory',
        degradedBehaviorWhenUnavailable: 'Binary resource uploads/downloads fail closed while catalogue metadata remains readable.'
      },
      {
        serviceId: 'central_textbooks',
        mode: 'optional',
        condition: 'Exposing approved national textbooks inside the school library catalogue.',
        degradedBehaviorWhenUnavailable: 'School-owned digital books and resource repository remain fully operational.'
      }
    ],
    databaseTables: [
      'production.library_resources',
      'production.library_categories',
      'production.library_borrowing_records',
      'production.library_access_logs'
    ],
    requiredMigrations: getCanonicalMigrationsForChildCapability('digital_library'),
    storageInfrastructure: 'central_storage_school_isolated',
    storageNamespacePattern: 'tenants/{tenantId}/digital-library/*',
    storageQuotaEnforced: true,
    requiredRoles: ['librarian', 'teacher', 'student', 'school_administrator'],
    requiredPermissions: [
      'library.catalogue.read',
      'library.resources.manage',
      'library.borrowing.manage',
      'library.access.download'
    ],
    apiEndpoints: [
      '/api/v1/logistics/library/resources',
      '/api/v1/logistics/library/borrowings',
      '/api/v1/logistics/library/download'
    ],
    acceptanceTests: [
      'server/logistics/logisticsLibraryStorageService.test.ts',
      'server/logistics/googleLogisticsStorageAdapters.test.ts',
      'server/logistics/independentLogistics.test.ts',
      'server/features/provisioningReadiness.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/logistics/logisticsLibraryStorageService.test.ts', 'server/logistics/independentLogistics.test.ts'], 'Digital library catalogue, storage adapter, and borrowing implemented.'),
      configurationSchema: evidence(true, ['src/data/remediatedFeatureTemplates.ts'], 'Library configuration template validated.'),
      databaseMigration: evidence(true, ['src/db/migrations/028_logistics_verified_providers.sql', 'src/db/migrations/038_logistics_complete_workflows.sql'], 'Migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/logistics/logisticsLibraryStorageService.test.ts'], 'Per-school storage namespace isolation verified.'),
      iamIntegration: evidence(true, ['server/logistics/logisticsRoutes.test.ts'], 'School Instance IAM permissions enforced.'),
      centralServiceIntegration: evidence(true, ['server/storage/centralStorage.test.ts', 'server/textbooks/centralTextbook.test.ts'], 'Consumes Central Storage & optional Central Textbooks.'),
      provisioningTests: evidence(true, ['server/features/provisioningReadiness.test.ts'], 'Independently provisionable child capability verified.'),
      failureHandlingTests: evidence(true, ['server/logistics/googleLogisticsStorageAdapters.test.ts'], 'Storage provider errors fail closed.'),
      securityTests: evidence(true, ['server/logistics/logisticsLibraryStorageService.test.ts'], 'Checksum and path traversal protection verified.'),
      acceptanceTests: evidence(true, ['server/logistics/logisticsLibraryStorageService.test.ts'], 'Acceptance suite passing.'),
      operationalReadiness: evidence(true, ['src/data/remediatedFeatureTemplates.ts'], 'Production ready.')
    },
    defaultConfiguration: {
      maxBorrowingDays: 14,
      maxActiveLoansPerStudent: 5,
      includeCentralApprovedTextbooks: true
    },
    validateConfiguration: makeStandardValidator('Campus Logistics — Digital Library', (obj, errors) => {
      const days = Number(obj.maxBorrowingDays);
      if (!Number.isInteger(days) || days < 1 || days > 180) {
        errors.push('maxBorrowingDays must be an integer between 1 and 180.');
      }
    }),
    honestLimitations: [
      'Live cloud object uploads require configured Central Storage (GCS/Firebase Storage) credentials.'
    ]
  },
  {
    capabilityId: 'boarding_hostel',
    parentFeatureId: 'campus_logistics',
    name: 'Boarding & Hostel Management',
    description:
      'School-local boarding-house management, hostel records, room & bed allocation with strict capacity guards, boarding student assignments, hostel roll-call attendance, and exeat authorizations.',
    defaultEnabled: false,
    independentlySelectable: true,
    independentlyConfigurable: true,
    independentlyEntitleable: true,
    independentlyReadinessEvaluable: true,
    operationalStatus: 'provisionable',
    templateId: 'tpl_campus_logistics_boarding_hostel',
    templateVersion: '2.0.0',
    legacyTemplateId: 'logistics-boarding-house',
    legacyCompatibilityIds: ['boarding_hostel', 'feat_logistics_boarding_house', 'feat_hostel_boarding'],
    dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['school_communications'],
    centralServiceDependencies: [],
    databaseTables: [
      'production.hostels',
      'production.hostel_rooms',
      'production.hostel_beds',
      'production.hostel_allocations',
      'production.hostel_roll_calls'
    ],
    requiredMigrations: getCanonicalMigrationsForChildCapability('boarding_hostel'),
    storageInfrastructure: 'none',
    storageQuotaEnforced: false,
    requiredRoles: ['housemaster', 'matron', 'principal', 'school_administrator'],
    requiredPermissions: [
      'boarding.hostels.read',
      'boarding.hostels.manage',
      'boarding.allocations.manage',
      'boarding.rollcall.record'
    ],
    apiEndpoints: [
      '/api/v1/logistics/boarding/hostels',
      '/api/v1/logistics/boarding/allocations',
      '/api/v1/logistics/boarding/roll-calls'
    ],
    acceptanceTests: [
      'server/logistics/independentLogistics.test.ts',
      'server/logistics/logisticsRepository.test.ts',
      'server/features/provisioningReadiness.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/logistics/independentLogistics.test.ts', 'server/logistics/logisticsRepository.test.ts'], 'Hostel, room, bed capacity, and roll-call workflows implemented.'),
      configurationSchema: evidence(true, ['src/data/remediatedFeatureTemplates.ts'], 'Boarding template validated.'),
      databaseMigration: evidence(true, ['src/db/migrations/012_logistics_capacity_and_gate_idempotency.sql', 'src/db/migrations/026_boarding_transport_workflows.sql', 'src/db/migrations/038_logistics_complete_workflows.sql'], 'Migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/logistics/independentLogistics.test.ts'], 'Tenant isolation verified.'),
      iamIntegration: evidence(true, ['server/logistics/logisticsRoutes.test.ts'], 'Consumes School Instance IAM.'),
      centralServiceIntegration: evidence(true, ['server/logistics/independentLogistics.test.ts'], 'No mandatory central service dependency.'),
      provisioningTests: evidence(true, ['server/features/provisioningReadiness.test.ts'], 'Independently provisionable child capability verified.'),
      failureHandlingTests: evidence(true, ['server/logistics/logisticsRepository.test.ts'], 'Over-capacity allocation rejected cleanly.'),
      securityTests: evidence(true, ['server/logistics/logisticsRoutes.test.ts'], 'Role guards enforced.'),
      acceptanceTests: evidence(true, ['server/logistics/independentLogistics.test.ts'], 'Acceptance suite passing.'),
      operationalReadiness: evidence(true, ['src/data/remediatedFeatureTemplates.ts'], 'Production ready.')
    },
    defaultConfiguration: {
      enforceStrictBedCapacity: true,
      requireGuardianApprovalForExeat: true
    },
    validateConfiguration: makeStandardValidator('Campus Logistics — Boarding & Hostel', (obj, errors) => {
      if (obj.enforceStrictBedCapacity === false) {
        errors.push('enforceStrictBedCapacity must remain true.');
      }
    }),
    honestLimitations: [
      'Optional exeat notifications consume F13 (school_communications) when configured.'
    ]
  },
  {
    capabilityId: 'school_transport',
    parentFeatureId: 'campus_logistics',
    name: 'School Transport & Fleet Management',
    description:
      'School bus fleet management, vehicle assignments, routes, bus stops, student transport rosters, and transport incident records. Operates independently of deferred live GPS telemetry.',
    defaultEnabled: false,
    independentlySelectable: true,
    independentlyConfigurable: true,
    independentlyEntitleable: true,
    independentlyReadinessEvaluable: true,
    operationalStatus: 'provisionable',
    templateId: 'tpl_campus_logistics_school_transport',
    templateVersion: '2.0.0',
    legacyTemplateId: 'logistics-transportation',
    legacyCompatibilityIds: ['school_transport', 'feat_logistics_transportation', 'feat_school_transport'],
    dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['school_communications'],
    centralServiceDependencies: [],
    databaseTables: [
      'production.transport_vehicles',
      'production.transport_routes',
      'production.transport_stops',
      'production.student_transport_assignments',
      'production.transport_trips',
      'production.transport_incidents'
    ],
    requiredMigrations: getCanonicalMigrationsForChildCapability('school_transport'),
    storageInfrastructure: 'none',
    storageQuotaEnforced: false,
    requiredRoles: ['transport_manager', 'driver_attendant', 'principal', 'school_administrator'],
    requiredPermissions: [
      'transport.fleet.read',
      'transport.fleet.manage',
      'transport.routes.manage',
      'transport.assignments.manage',
      'transport.incidents.manage'
    ],
    apiEndpoints: [
      '/api/v1/logistics/transport/vehicles',
      '/api/v1/logistics/transport/routes',
      '/api/v1/logistics/transport/assignments',
      '/api/v1/logistics/transport/incidents'
    ],
    acceptanceTests: [
      'server/logistics/independentLogistics.test.ts',
      'server/logistics/traccarGpsAdapter.test.ts',
      'server/logistics/logisticsRepository.test.ts',
      'server/features/provisioningReadiness.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/logistics/independentLogistics.test.ts', 'server/logistics/traccarGpsAdapter.test.ts'], 'Route, vehicle, stop, and assignment operations implemented.'),
      configurationSchema: evidence(true, ['src/data/remediatedFeatureTemplates.ts'], 'Transport template validator enforcing honest telemetry mode.'),
      databaseMigration: evidence(true, ['src/db/migrations/026_boarding_transport_workflows.sql', 'src/db/migrations/038_logistics_complete_workflows.sql', 'src/db/migrations/050_logistics_geofencing_and_qa_execution_engine.sql'], 'Migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/logistics/independentLogistics.test.ts'], 'Tenant isolation verified.'),
      iamIntegration: evidence(true, ['server/logistics/logisticsRoutes.test.ts'], 'Consumes School Instance IAM.'),
      centralServiceIntegration: evidence(true, ['server/sharedServices/registry.test.ts'], 'Operates cleanly without deferred live GPS telemetry.'),
      provisioningTests: evidence(true, ['server/features/provisioningReadiness.test.ts'], 'Provisioning without live GPS verified.'),
      failureHandlingTests: evidence(true, ['server/logistics/traccarGpsAdapter.test.ts'], 'Unavailable GPS telemetry fails closed.'),
      securityTests: evidence(true, ['server/logistics/logisticsRoutes.test.ts'], 'Tenant scoping verified.'),
      acceptanceTests: evidence(true, ['server/logistics/independentLogistics.test.ts'], 'Core route & fleet tests passing.'),
      operationalReadiness: evidence(true, ['src/data/remediatedFeatureTemplates.ts'], 'Route/fleet operations production-ready; live GPS telemetry is isolated under central_vehicle_tracking_integration.')
    },
    defaultConfiguration: {
      telemetryMode: 'degraded_route_management_only',
      enableLiveGpsTelemetry: false,
      enforceVehicleSeatCapacity: true
    },
    validateConfiguration: makeStandardValidator('Campus Logistics — School Transport', (obj, errors) => {
      if (obj.telemetryMode && !['degraded_route_management_only', 'central_vehicle_tracking'].includes(String(obj.telemetryMode))) {
        errors.push('telemetryMode must be degraded_route_management_only or central_vehicle_tracking.');
      }
      if (obj.enforceVehicleSeatCapacity === false) {
        errors.push('enforceVehicleSeatCapacity must remain true.');
      }
    }),
    honestLimitations: [
      'Live GPS telemetry is isolated in child capability central_vehicle_tracking_integration and remains readiness-gated while central_vehicle_tracking is planned/deferred.'
    ]
  },
  {
    capabilityId: 'central_vehicle_tracking_integration',
    parentFeatureId: 'campus_logistics',
    name: 'Central Vehicle Tracking & Live GPS Telemetry Integration',
    description:
      'Optional live GPS ingestion and real-time fleet telemetry integration consuming platform-owned central_vehicle_tracking. Disabled by default and strictly readiness-gated while central_vehicle_tracking is planned_deferred.',
    defaultEnabled: false,
    independentlySelectable: true,
    independentlyConfigurable: true,
    independentlyEntitleable: true,
    independentlyReadinessEvaluable: true,
    operationalStatus: 'readiness_gated_deferred',
    templateId: 'tpl_campus_logistics_vehicle_tracking',
    templateVersion: '1.0.0',
    legacyCompatibilityIds: ['feat_gps_telemetry', 'central_gps_telemetry_tracking'],
    dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['school_communications'],
    centralServiceDependencies: [
      {
        serviceId: 'central_vehicle_tracking',
        mode: 'mandatory',
        condition: 'Explicitly required whenever central_vehicle_tracking_integration is selected.',
        degradedBehaviorWhenUnavailable:
          'BLOCKED/DEFERRED: fails closed until central_vehicle_tracking transitions out of planned_deferred. Does not block digital_library, boarding_hostel, or school_transport route management.'
      }
    ],
    databaseTables: [
      'production.transport_vehicles',
      'production.transport_trips'
    ],
    requiredMigrations: getCanonicalMigrationsForChildCapability('central_vehicle_tracking_integration'),
    storageInfrastructure: 'none',
    storageQuotaEnforced: false,
    requiredRoles: ['transport_manager', 'principal', 'school_administrator'],
    requiredPermissions: [
      'transport.fleet.read',
      'transport.telemetry.read'
    ],
    apiEndpoints: [
      '/api/v1/logistics/transport/telemetry'
    ],
    acceptanceTests: [
      'server/logistics/traccarGpsAdapter.test.ts',
      'server/sharedServices/registry.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/logistics/traccarGpsAdapter.test.ts'], 'Vehicle tracking adapter contract implemented; awaiting central_vehicle_tracking backend service.'),
      configurationSchema: evidence(true, ['src/data/canonicalSchoolFeatureCatalog.ts'], 'Strict validator enforcing explicit opt-in and secret-free telemetry configuration.'),
      databaseMigration: evidence(true, ['src/db/migrations/050_logistics_geofencing_and_qa_execution_engine.sql'], 'School-local transport geofencing tables present.'),
      tenantIsolationTests: evidence(true, ['server/logistics/traccarGpsAdapter.test.ts'], 'Tenant scoping verified on adapter contract.'),
      iamIntegration: evidence(true, ['server/logistics/logisticsRoutes.test.ts'], 'Consumes School Instance IAM.'),
      centralServiceIntegration: evidence(false, [], 'BLOCKED: central_vehicle_tracking is currently planned_deferred and not operational.'),
      provisioningTests: evidence(true, ['server/features/canonicalFeatureArchitecture.test.ts'], 'Readiness gate rejection verified when central_vehicle_tracking is planned_deferred.'),
      failureHandlingTests: evidence(true, ['server/logistics/traccarGpsAdapter.test.ts'], 'Fails closed cleanly when central telemetry service is unavailable.'),
      securityTests: evidence(true, ['server/logistics/traccarGpsAdapter.test.ts'], 'Telemetry signature validation tested.'),
      acceptanceTests: evidence(true, ['server/logistics/traccarGpsAdapter.test.ts'], 'Adapter tests pass; live central telemetry deferred.'),
      operationalReadiness: evidence(false, [], 'BLOCKED: central_vehicle_tracking is planned_deferred.')
    },
    defaultConfiguration: {
      enabled: false,
      telemetryProvider: 'central_vehicle_tracking',
      pollIntervalSeconds: 30
    },
    validateConfiguration: makeStandardValidator('Campus Logistics — Central Vehicle Tracking Integration', (obj, errors) => {
      const poll = Number(obj.pollIntervalSeconds ?? 30);
      if (!Number.isInteger(poll) || poll < 5 || poll > 3600) {
        errors.push('pollIntervalSeconds must be an integer between 5 and 3600.');
      }
    }),
    honestLimitations: [
      'DISABLED BY DEFAULT & READINESS-GATED: Requires central_vehicle_tracking, which is currently planned_deferred. Selecting this capability blocks live activation of telemetry without blocking digital_library, boarding_hostel, or school_transport.'
    ]
  }
];

// ============================================================================
// F1 - F15: AUTHORITATIVE CANONICAL REUSABLE SCHOOL FEATURES
// ============================================================================

export const CANONICAL_SCHOOL_FEATURES: readonly CanonicalFeatureDefinition[] = [
  // F1 — School Administration & Academic Structure
  {
    code: 'F1',
    canonicalId: 'school_administration',
    kind: 'school_feature',
    name: 'School Administration & Academic Structure',
    owner: 'School Operations & Administration Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    responsibility:
      'Owns school profile, operational configuration, academic sessions, terms, classes, educational levels, departments, subjects, and academic structure. Consumes F0 (School Instance IAM) and does NOT own general authentication or identity management.',
    capabilities: [
      'school_profile_and_configuration',
      'academic_sessions_and_terms',
      'classes_and_levels',
      'departments',
      'subjects',
      'academic_structure',
      'school_operational_configuration'
    ],
    optionalCapabilities: [],
    version: '2.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam'],
    optionalDependencies: [],
    incompatibleWith: [],
    centralServiceDependencies: [
      {
        serviceId: 'central_curriculum',
        mode: 'optional',
        condition: 'Synchronizing national curriculum subject taxonomies.',
        degradedBehaviorWhenUnavailable: 'School-local subjects and classes remain fully editable.'
      }
    ],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'production.schools',
        'production.academic_sessions',
        'production.academic_terms',
        'production.school_departments',
        'production.school_classes',
        'production.school_subjects'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('school_administration'),
      storageInfrastructure: 'central_storage_school_isolated',
      storageNamespacePattern: 'tenants/{tenantId}/school-admin/*',
      storageQuotaEnforced: true,
      documentIsolationRules: ['School branding assets and administrative policies are isolated per tenantId.']
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['proprietor', 'principal', 'school_administrator', 'ict_administrator'],
      requiredPermissions: [
        'school.settings.read',
        'school.settings.manage',
        'academic.sessions.manage',
        'academic.classes.manage',
        'academic.departments.manage',
        'academic.subjects.manage'
      ],
      accessControlBoundaries: [
        'Consumes School Instance IAM; general authentication/session management removed from F1.',
        'All mutations enforced by tenant_id + School Instance IAM permission checks.'
      ],
      administrativeOperations: ['configure_school_profile', 'create_session_term', 'manage_classes_departments_subjects'],
      readWritePermissions: {
        read: ['school.settings.read', 'academic.structure.read'],
        write: ['school.settings.manage', 'academic.sessions.manage', 'academic.classes.manage', 'academic.departments.manage', 'academic.subjects.manage']
      },
      sensitiveDataAccess: ['school_operational_configuration'],
      auditRequirements: ['Audit academic calendar changes, session rollovers, and structural mutations.']
    },
    provisioningRequirements: {
      templateId: 'school-administration-structure',
      templateVersion: '2.0.0',
      legacyCompatibilityIds: ['feat_school_administration_identity'],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/school/profile',
        '/api/v1/school/sessions',
        '/api/v1/school/terms',
        '/api/v1/school/departments',
        '/api/v1/school/classes',
        '/api/v1/school/subjects'
      ]
    },
    acceptanceTests: [
      'server/db/schoolAdministrationTemplate.test.ts',
      'server/db/prompt1Administration.test.ts',
      'server/authorization/schoolAdministrationGuards.test.ts',
      'server/authorization/schoolAdministrationRepository.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/authorization/schoolAdministrationGuards.ts'], 'Academic structure & administration implemented.'),
      configurationSchema: evidence(true, ['src/data/schoolAdministrationTemplate.ts'], 'Validated configuration schema.'),
      databaseMigration: evidence(true, ['src/db/migrations/009_school_administration_domain.sql', 'src/db/migrations/034_prompt1_school_admin_iam_provisioning.sql'], 'Migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/authorization/schoolAdministrationRepository.test.ts'], 'Tenant scoping verified.'),
      iamIntegration: evidence(true, ['server/authorization/schoolAdministrationGuards.test.ts'], 'Consumes School Instance IAM.'),
      centralServiceIntegration: evidence(true, ['server/sharedServices/registry.ts'], 'Optional central curriculum alignment.'),
      provisioningTests: evidence(true, ['server/db/schoolAdministrationTemplate.test.ts'], 'Provisioning validated.'),
      failureHandlingTests: evidence(true, ['server/db/prompt1Administration.test.ts'], 'Validation and failure paths tested.'),
      securityTests: evidence(true, ['server/authorization/schoolAdministrationGuards.test.ts'], 'Permission guards enforced.'),
      acceptanceTests: evidence(true, ['server/db/prompt1Administration.test.ts'], 'Acceptance suite passing.'),
      operationalReadiness: evidence(true, ['src/data/schoolAdministrationTemplate.ts'], 'Production ready.')
    },
    defaultConfiguration: {
      termStructure: ['First Term', 'Second Term', 'Third Term'],
      educationLevels: ['Primary', 'Junior Secondary', 'Senior Secondary'],
      allowCustomSubjects: true
    },
    validateConfiguration: makeStandardValidator('School Administration', (obj, errors) => {
      if (!Array.isArray(obj.termStructure) || obj.termStructure.length === 0) {
        errors.push('termStructure must be a non-empty array of academic terms.');
      }
      if (!Array.isArray(obj.educationLevels) || obj.educationLevels.length === 0) {
        errors.push('educationLevels must be a non-empty array.');
      }
    }),
    honestLimitations: [
      'General user authentication and session lifecycle belong exclusively to F0 (school_instance_iam).'
    ]
  },

  // F2 — Student & Guardian Management
  {
    code: 'F2',
    canonicalId: 'student_guardian_management',
    kind: 'school_feature',
    name: 'Student & Guardian Management',
    owner: 'Student Information & Safeguarding Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    responsibility:
      'Consolidates student registration, guardian registration, student & guardian records, enrolment, guardian-student relationships, student lifecycle, parent-ward access associations (integrating Parent-Ward Security Hub), student documents, and profiles. Access enforcement remains strictly under F0 (School Instance IAM).',
    capabilities: [
      'student_registration',
      'guardian_registration',
      'student_records',
      'guardian_records',
      'student_enrolment',
      'guardian_student_relationships',
      'student_lifecycle',
      'parent_guardian_access_associations',
      'parent_ward_security_hub_governance',
      'student_document_records',
      'student_profile_management'
    ],
    optionalCapabilities: [
      {
        capabilityId: 'parent_ward_security_passes',
        name: 'Parent-Ward Security Passes & Revocable Consent',
        description: 'Cryptographic ward linkage verification, revocable consent, and pickup pass authorization records.',
        defaultEnabled: true,
        requiresExternalCredentials: false,
        requiredCentralServices: [],
        honestReadinessNote: 'Fully operational; external alert notifications consume F13/CMAG when configured.'
      }
    ],
    version: '2.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: ['school_communications'],
    incompatibleWith: [],
    centralServiceDependencies: [
      {
        serviceId: 'central_storage',
        mode: 'optional',
        condition: 'Storing student documents, birth certificates, and ID photos.',
        degradedBehaviorWhenUnavailable: 'Core student/guardian registration operates without binary document uploads.'
      }
    ],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'production.students',
        'production.guardians',
        'production.student_guardians',
        'production.student_enrolments',
        'production.student_documents',
        'production.student_lifecycle_events',
        'production.guardian_ward_authorizations'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('student_guardian_management'),
      storageInfrastructure: 'central_storage_school_isolated',
      storageNamespacePattern: 'tenants/{tenantId}/students/{studentId}/*',
      storageQuotaEnforced: true,
      documentIsolationRules: [
        'Student documents and medical profiles are strictly isolated per school tenant.',
        'Guardians can only view records for explicitly authorized, non-revoked wards.'
      ]
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['principal', 'registrar', 'school_administrator', 'teacher', 'parent'],
      requiredPermissions: [
        'students.read',
        'students.register',
        'students.update',
        'students.lifecycle.manage',
        'guardians.manage',
        'guardians.ward_links.manage'
      ],
      accessControlBoundaries: [
        'No second authentication or authorization system inside F2; all checks delegate to F0.',
        'Guardian reads enforced against active guardian_ward_authorizations bound to tenant_id.'
      ],
      administrativeOperations: ['admit_student', 'bulk_import_students', 'link_or_revoke_guardian', 'transition_student_lifecycle'],
      readWritePermissions: {
        read: ['students.read', 'guardians.read'],
        write: ['students.register', 'students.update', 'students.lifecycle.manage', 'guardians.manage', 'guardians.ward_links.manage']
      },
      sensitiveDataAccess: ['student_medical_profiles', 'guardian_contact_records', 'student_identity_documents'],
      auditRequirements: ['Audit every admission, lifecycle status change, bulk import, and guardian linkage/revocation.']
    },
    provisioningRequirements: {
      templateId: STUDENT_REGISTRATION_FEATURE_TEMPLATE.templateId,
      templateVersion: '2.0.0',
      legacyCompatibilityIds: ['feat_student_registration', 'parent_ward_security_hub', 'feat_admin_student_record', 'student_registers'],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/students',
        '/api/v1/students/bulk-import',
        '/api/v1/guardians',
        '/api/v1/parent-ward-security/wards',
        '/api/v1/parent-ward-security/consents'
      ]
    },
    acceptanceTests: [
      'server/features/sevenFeaturesProvisioningAndIsolation.test.ts',
      'server/parentWard/parentWardSecurity.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['src/data/sevenFeatureTemplates.ts', 'server/parentWard/parentWardSecurity.test.ts'], 'Student registration and Parent-Ward Security Hub implemented.'),
      configurationSchema: evidence(true, ['src/data/sevenFeatureTemplates.ts'], 'Strict validator enforcing revocable guardian consent.'),
      databaseMigration: evidence(true, ['src/db/migrations/046_parent_ward_security_hub.sql', 'src/db/migrations/051_seven_feature_provisioning_readiness.sql'], 'Migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/features/sevenFeaturesProvisioningAndIsolation.test.ts', 'server/parentWard/parentWardSecurity.test.ts'], 'Tenant and ward isolation verified.'),
      iamIntegration: evidence(true, ['server/authorization/siratAuthService.ts'], 'Delegated strictly to F0 School Instance IAM.'),
      centralServiceIntegration: evidence(true, ['server/storage/centralStorage.test.ts'], 'Optional school-isolated storage contract.'),
      provisioningTests: evidence(true, ['server/features/sevenFeaturesProvisioningAndIsolation.test.ts'], 'Provisioning verified.'),
      failureHandlingTests: evidence(true, ['server/parentWard/parentWardSecurity.test.ts'], 'Revocation and fail-closed tests verified.'),
      securityTests: evidence(true, ['server/parentWard/parentWardSecurity.test.ts'], 'Cross-ward access denial verified.'),
      acceptanceTests: evidence(true, ['server/features/sevenFeaturesProvisioningAndIsolation.test.ts', 'server/parentWard/parentWardSecurity.test.ts'], 'All acceptance tests passing.'),
      operationalReadiness: evidence(true, ['src/data/sevenFeatureTemplates.ts'], 'Production ready.')
    },
    defaultConfiguration: { ...STUDENT_REGISTRATION_FEATURE_TEMPLATE.defaultSettings },
    validateConfiguration: (input: unknown) => {
      const result = validateStudentRegistrationSettings(input);
      return {
        valid: result.valid,
        errors: result.errors,
        sanitizedSettings: result.settings as unknown as Record<string, unknown> | undefined
      };
    },
    honestLimitations: [
      'Access control and login enforcement remain exclusively under F0 (school_instance_iam).'
    ]
  },

  // F3 — CF-HR: Human Resources Management
  {
    code: 'F3',
    canonicalId: 'cf_hr',
    kind: 'school_feature',
    name: 'CF-HR: Human Resources Management',
    owner: 'School Human Resources Domain (CF-HR)',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    responsibility:
      'Authoritative owner of all school-local staff and human-resources management: staff records, recruitment, vacancies, applicant registration & evaluation, employment records, personnel documents, employment history, departmental placement, staff assignments, employee lifecycle, staff attendance & punctuality, leave/absence, HR reporting, and HR audit logs. Strictly school-local with zero central staff pool, zero shared employee DB, and zero cross-school transfers.',
    capabilities: [
      'staff_records',
      'recruitment_and_vacancies',
      'applicant_registration_and_evaluation',
      'employment_records_and_contracts',
      'personnel_documents_school_local',
      'immutable_employment_history',
      'departmental_placement_and_staff_assignments',
      'employee_lifecycle_management',
      'staff_attendance_and_punctuality',
      'asam_tdaa_staff_attendance',
      'asam_twin_device_assurance',
      'asam_qr_workstation_commissioning',
      'leave_and_absence_management',
      'hr_reporting_and_audit_logs'
    ],
    optionalCapabilities: [
      {
        capabilityId: 'public_recruitment_portal',
        name: 'School-Branded Public Recruitment Portal',
        description: 'Per-school vacancy portal isolated to the school instance.',
        defaultEnabled: true,
        requiresExternalCredentials: false,
        requiredCentralServices: [],
        honestReadinessNote: 'Fully school-local; applicant email/SMS alerts consume provisioned school messaging channels.'
      },
      {
        capabilityId: 'staff_biometric_timekeeping_routing',
        name: 'Optional Staff Biometric/RFID Hardware & Fingerprint Corroboration',
        description: 'Optional hardware biometric/RFID clock-in routing and Enhanced/Conditional biometric corroboration digests into school-local CF-HR ASAM tables.',
        defaultEnabled: false,
        requiresExternalCredentials: true,
        requiredCentralServices: [],
        honestReadinessNote: 'Strictly optional; core ASAM/TDAA twin-device attendance works without any biometric or RFID hardware. Never shares employee records with student attendance (F4).'
      }
    ],
    version: '1.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: ['school_communications'],
    incompatibleWith: [],
    centralServiceDependencies: [
      {
        serviceId: 'central_storage',
        mode: 'mandatory',
        degradedBehaviorWhenUnavailable: 'Personnel document upload/download fails closed when school-isolated storage bucket is unavailable.'
      }
    ],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'production.staff',
        'production.hr_school_configurations',
        'production.hr_job_positions',
        'production.hr_recruitment_campaigns',
        'production.hr_vacancies',
        'production.hr_applicants',
        'production.hr_applications',
        'production.hr_application_documents',
        'production.hr_interviews',
        'production.hr_interview_assessments',
        'production.hr_employment_offers',
        'production.hr_onboarding_records',
        'production.hr_employee_documents',
        'production.hr_employment_contracts',
        'production.hr_employment_history',
        'production.hr_staff_assignments',
        'production.hr_probation_records',
        'production.hr_leave_records',
        'production.hr_training_records',
        'production.hr_performance_appraisals',
        'production.hr_disciplinary_records',
        'production.hr_separation_records',
        'production.hr_communication_channels',
        'production.hr_communication_templates',
        'production.hr_communication_logs',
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
      requiredMigrations: getCanonicalMigrationsForFeature('cf_hr'),
      storageInfrastructure: 'central_storage_school_isolated',
      storageNamespacePattern: 'tenants/{tenantId}/hr-documents/*',
      storageQuotaEnforced: true,
      documentIsolationRules: [
        'CF-HR personnel documents, CVs, contracts, disciplinary records, and ASAM/TDAA attendance records are strictly school-local and isolated per tenantId.',
        'Prohibits any central staff pool, cross-school employee linking, or cross-school record transfer.',
        'A staff member departing School A and joining School B must be registered independently in School B.'
      ]
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['proprietor', 'principal', 'hr_administrator', 'hr_officer', 'department_head', 'hr_auditor'],
      requiredPermissions: [
        'hr.config.read',
        'hr.config.manage',
        'hr.recruitment.read',
        'hr.recruitment.manage',
        'hr.applicants.read',
        'hr.applicants.manage',
        'hr.interviews.manage',
        'hr.interviews.assess',
        'hr.appointments.approve',
        'hr.employees.read',
        'hr.employees.manage',
        'hr.directory.read',
        'hr.documents.read',
        'hr.documents.manage',
        'hr.lifecycle.manage',
        'hr.confidential.manage',
        'hr.assignments.approve',
        'hr.communications.manage',
        'hr.reports.read',
        'hr.audit.read'
      ],
      accessControlBoundaries: [
        'Strictly consumes School Instance IAM; zero Central IAM or shared staff identity dependency.',
        'Employment designations (e.g. Head of Mathematics) NEVER auto-grant application security permissions.',
        'Cross-school HR and ASAM/TDAA access is strictly forbidden by tenant_id + school_instance_id Forced RLS.'
      ],
      administrativeOperations: ['approve_appointment', 'onboard_employee', 'record_separation', 'manage_confidential_records', 'approve_staff_assignment', 'commission_asam_attendance'],
      readWritePermissions: {
        read: ['hr.config.read', 'hr.recruitment.read', 'hr.applicants.read', 'hr.employees.read', 'hr.directory.read', 'hr.documents.read', 'hr.reports.read', 'hr.audit.read'],
        write: ['hr.config.manage', 'hr.recruitment.manage', 'hr.applicants.manage', 'hr.interviews.manage', 'hr.appointments.approve', 'hr.employees.manage', 'hr.documents.manage', 'hr.lifecycle.manage', 'hr.confidential.manage', 'hr.assignments.approve', 'hr.communications.manage']
      },
      sensitiveDataAccess: ['hr_employee_documents', 'hr_employment_contracts', 'hr_disciplinary_records', 'hr_separation_records', 'asam_device_events', 'asam_daily_records'],
      auditRequirements: ['Immutable school-local production.hr_audit_logs and attendance.asam_audit_logs capturing all recruitment, document access, assignment, lifecycle, device, and attendance transitions.']
    },
    provisioningRequirements: {
      templateId: 'curriculum-flow-hr-management',
      templateVersion: '1.0.0',
      legacyCompatibilityIds: ['feat_hr_management', 'feat_admin_staff_record', 'staff_records'],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/hr/public/:applicationInstanceId/portal',
        '/api/v1/hr/public/:applicationInstanceId/applications',
        '/api/v1/hr/config',
        '/api/v1/hr/vacancies',
        '/api/v1/hr/applications',
        '/api/v1/hr/interviews',
        '/api/v1/hr/offers',
        '/api/v1/hr/employees',
        '/api/v1/hr/directory',
        '/api/v1/hr/documents',
        '/api/v1/hr/lifecycle/transitions',
        '/api/v1/hr/lifecycle/separations',
        '/api/v1/hr/assignments',
        '/api/v1/hr/communications/channels',
        '/api/v1/hr/communications/send',
        '/api/v1/hr/reports',
        '/api/v1/hr/audit',
        '/api/v1/asam/persistence-status',
        '/api/v1/asam/readiness',
        '/api/v1/asam/policy',
        '/api/v1/asam/campuses',
        '/api/v1/asam/staff',
        '/api/v1/asam/devices',
        '/api/v1/asam/pairings',
        '/api/v1/asam/onboarding/otp/request',
        '/api/v1/asam/onboarding/otp/verify',
        '/api/v1/asam/onboarding/mobile-device',
        '/api/v1/asam/onboarding/location-consent',
        '/api/v1/asam/onboarding/qr-commissioning',
        '/api/v1/asam/events/mobile',
        '/api/v1/asam/events/workstation',
        '/api/v1/asam/records',
        '/api/v1/asam/commissioning'
      ]
    },
    acceptanceTests: [
      'server/hr/hrManagement.test.ts',
      'server/features/provisioningReadiness.test.ts',
      'server/asam/asamAttendance.test.ts',
      'server/asam/asamOnboardingAndDurability.test.ts',
      'server/asam/asamProvisioningRemediation.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/hr/hrManagementService.ts', 'server/hr/routes.ts', 'server/hr/hrCommunicationService.ts', 'server/asam/asamAttendanceService.ts', 'server/asam/asamOnboardingService.ts', 'server/asam/asamRoutes.ts'], 'Complete school-local CF-HR and ASAM/TDAA implementation.'),
      configurationSchema: evidence(true, ['src/data/hrManagementFeatureTemplate.ts', 'server/asam/asamProvisioningReadiness.ts'], 'Strict validator blocking secrets and automated rejections, plus 9-dimension ASAM readiness evaluator.'),
      databaseMigration: evidence(true, ['src/db/migrations/053_curriculum_flow_hr_management_template.sql', 'src/db/migrations/102_asam_tdaa_staff_attendance.sql', 'src/db/migrations/108_asam_tdaa_device_onboarding_qr_commissioning_and_reconciliation.sql', 'src/db/migrations/114_asam_standalone_school_durable_persistence.sql'], 'School-local HR and ASAM/TDAA tables with Forced RLS (standalone Cloud SQL + shared Supabase compatible).'),
      tenantIsolationTests: evidence(true, ['server/hr/hrManagement.test.ts', 'server/asam/asamAttendance.test.ts', 'server/asam/asamProvisioningRemediation.test.ts'], 'Zero cross-school leakage, verified tenant auth binding, and independent school registration verified.'),
      iamIntegration: evidence(true, ['server/hr/routes.ts', 'server/hr/hrManagement.test.ts', 'server/asam/asamRoutes.ts'], 'Consumes School Instance IAM; designations decoupled from RBAC; spoofed tenant headers rejected in production.'),
      centralServiceIntegration: evidence(true, ['server/hr/hrCommunicationService.ts', 'server/storage/centralStorage.test.ts', 'server/asam/attendanceOutboxAndPubSub.ts'], 'Uses school-isolated central storage, provisioned school messaging channels, and durable ASAM outbox Pub/Sub publishing.'),
      provisioningTests: evidence(true, ['server/features/provisioningReadiness.test.ts', 'server/asam/asamProvisioningRemediation.test.ts'], 'Template, shared/standalone migration closure, and 9-dimension readiness tests passing.'),
      failureHandlingTests: evidence(true, ['server/hr/hrManagement.test.ts', 'server/asam/asamOnboardingAndDurability.test.ts', 'server/asam/asamProvisioningRemediation.test.ts'], 'Malware scan, credential failure, DB transaction rollback, and fail-closed production persistence tested.'),
      securityTests: evidence(true, ['server/hr/hrManagement.test.ts', 'server/hr/documentScanner.ts', 'server/asam/asamAttendance.test.ts', 'server/asam/asamProvisioningRemediation.test.ts'], 'Document scanning, confidential access controls, cryptographic device signing, replay nonces, and verified auth enforcement tested.'),
      acceptanceTests: evidence(true, ['server/hr/hrManagement.test.ts', 'server/asam/asamAttendance.test.ts', 'server/asam/asamOnboardingAndDurability.test.ts', 'server/asam/asamProvisioningRemediation.test.ts'], 'Full CF-HR and ASAM/TDAA acceptance suites passing.'),
      operationalReadiness: evidence(true, ['src/data/hrManagementFeatureTemplate.ts', 'server/asam/asamProvisioningReadiness.ts'], 'Provisionable with explicit separation between provisioned, commissioned, and operational states.')
    },
    defaultConfiguration: { ...DEFAULT_HR_MANAGEMENT_SETTINGS },
    validateConfiguration: (input: unknown) => {
      const result = validateHrManagementSettings(input);
      return {
        valid: result.valid,
        errors: result.errors,
        sanitizedSettings: result.settings as unknown as Record<string, unknown> | undefined
      };
    },
    honestLimitations: [
      'Applicant email/SMS dispatch requires school-provisioned messaging channel credentials (consumes school messaging, never creates a second central gateway).',
      'Not automatically included in Administration Suite unless explicitly selected.',
      'Provisioning CF-HR installs ASAM/TDAA schema, production runtime routes, and durable PostgreSQL persistence, but live attendance operation requires per-school commissioning (campus geofences, policy, teacher onboarding/pairing, and explicit production activation).',
      'Biometric/RFID hardware and fingerprint corroboration are strictly optional and disabled by default.'
    ]
  },

  // F4 — Attendance & Punctuality Management (Students Only)
  {
    code: 'F4',
    canonicalId: 'attendance_punctuality',
    kind: 'school_feature',
    name: 'Attendance & Punctuality Management',
    owner: 'Student Attendance & Operations Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    responsibility:
      'Owns student attendance, student punctuality, student absence management, daily attendance registers, attendance reporting & history, and optional biometric/RFID device integration. Staff attendance belongs strictly to F3 (cf_hr). Shared biometric hardware routes student punches to F4 and employee punches to F3.',
    capabilities: [
      'student_attendance',
      'student_punctuality',
      'student_absence_management',
      'attendance_registers',
      'attendance_reporting',
      'attendance_history'
    ],
    optionalCapabilities: [
      {
        capabilityId: 'biometric_rfid_integration',
        name: 'Biometric / RFID Attendance Hardware Integration',
        description: 'Optional hardware device adapter ingesting student check-in/out events (routing staff events to F3 CF-HR).',
        defaultEnabled: false,
        requiresExternalCredentials: true,
        requiredCentralServices: [],
        honestReadinessNote: 'Device ingestion pipelines and adapters are implemented and tested; physical biometric/RFID terminals must be registered and provisioned per school.'
      }
    ],
    version: '1.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['school_communications'],
    incompatibleWith: [],
    centralServiceDependencies: [],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'production.student_attendance_records',
        'production.attendance_registers',
        'production.attendance_devices',
        'production.attendance_device_events',
        'production.attendance_candidate_profiles'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('attendance_punctuality'),
      storageInfrastructure: 'none',
      storageQuotaEnforced: false,
      documentIsolationRules: [
        'Student attendance registers and biometric templates/hashes are strictly school-local.',
        'Employee timekeeping events from shared devices are routed exclusively to F3 (cf_hr) data boundaries.'
      ]
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['principal', 'school_administrator', 'teacher', 'attendance_officer'],
      requiredPermissions: [
        'attendance.students.read',
        'attendance.students.mark',
        'attendance.reports.read',
        'attendance.devices.manage'
      ],
      accessControlBoundaries: [
        'Strictly student attendance; employee attendance permissions live in F3 (cf_hr).',
        'Teachers may mark registers only for assigned classes/terms.'
      ],
      administrativeOperations: ['configure_punctuality_thresholds', 'register_biometric_device', 'override_student_attendance'],
      readWritePermissions: {
        read: ['attendance.students.read', 'attendance.reports.read'],
        write: ['attendance.students.mark', 'attendance.devices.manage']
      },
      sensitiveDataAccess: ['biometric_device_tokens', 'student_absence_reasons'],
      auditRequirements: ['Log manual overrides, device ingestion anomalies, and attendance exports.']
    },
    provisioningRequirements: {
      templateId: 'student-attendance-punctuality',
      templateVersion: '1.0.0',
      legacyCompatibilityIds: ['feat_biometric_attendance', 'feat_admin_attendance', 'feat_admin_punctuality', 'biometric_attendance'],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/attendance/registers',
        '/api/v1/attendance/students',
        '/api/v1/attendance/devices',
        '/api/v1/attendance/ingest'
      ]
    },
    acceptanceTests: [
      'server/attendance/deviceAdapter.test.ts',
      'server/attendance/deviceIngestion.test.ts',
      'server/attendance/deviceManagement.test.ts',
      'server/attendance/provisioningAndCatalogue.test.ts',
      'server/attendance/provisioningWorkflow.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/attendance/deviceAdapter.test.ts', 'server/attendance/deviceIngestion.test.ts'], 'Student attendance registers and optional biometric ingestion implemented.'),
      configurationSchema: evidence(true, ['src/data/canonicalSchoolFeatureCatalog.ts'], 'Punctuality threshold and optional biometric routing validator.'),
      databaseMigration: evidence(true, ['src/db/migrations/031_attendance_device_ingestion.sql', 'src/db/migrations/032_attendance_device_provisioning.sql', 'src/db/migrations/033_attendance_candidate_models.sql', 'src/db/migrations/039_attendance_complete_infrastructure.sql'], 'Attendance migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/attendance/provisioningWorkflow.test.ts'], 'School-local attendance scoping verified.'),
      iamIntegration: evidence(true, ['server/authorization/siratAuthService.ts'], 'Consumes School Instance IAM.'),
      centralServiceIntegration: evidence(true, ['server/attendance/deviceManagement.test.ts'], 'No mandatory central service dependency.'),
      provisioningTests: evidence(true, ['server/attendance/provisioningAndCatalogue.test.ts', 'server/attendance/provisioningWorkflow.test.ts'], 'Provisioning workflow verified.'),
      failureHandlingTests: evidence(true, ['server/attendance/deviceIngestion.test.ts'], 'Duplicate punch and invalid device token handling tested.'),
      securityTests: evidence(true, ['server/attendance/deviceManagement.test.ts'], 'Device HMAC/token authentication tested.'),
      acceptanceTests: evidence(true, ['server/attendance/provisioningWorkflow.test.ts'], 'All unit acceptance tests passing.'),
      operationalReadiness: evidence(true, ['src/db/migrations/039_attendance_complete_infrastructure.sql'], 'Core student attendance operational; biometric hardware optional.')
    },
    defaultConfiguration: {
      lateThresholdMinutes: 15,
      enableBiometricRfidIntegration: false,
      routeStaffDeviceEventsToCfHr: true,
      notifyGuardiansOnAbsence: false
    },
    validateConfiguration: makeStandardValidator('Attendance & Punctuality', (obj, errors) => {
      const late = Number(obj.lateThresholdMinutes);
      if (!Number.isInteger(late) || late < 1 || late > 180) {
        errors.push('lateThresholdMinutes must be an integer between 1 and 180.');
      }
      if (obj.routeStaffDeviceEventsToCfHr === false) {
        errors.push('Staff biometric events must always route to F3 (cf_hr), never to student attendance tables.');
      }
    }),
    honestLimitations: [
      'Staff attendance and employee timekeeping belong strictly to F3 (cf_hr).',
      'Optional biometric/RFID hardware requires physical terminal provisioning per school.'
    ]
  },

  // F5 — Curriculum Intelligence & AI Advisory
  {
    code: 'F5',
    canonicalId: 'curriculum_intelligence',
    kind: 'school_feature',
    name: 'Curriculum Intelligence & AI Advisory',
    owner: 'Curriculum & Teaching Intelligence Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    responsibility:
      'Consolidates AI Curriculum Advisor capabilities: curriculum interpretation, curriculum coverage analysis, learning objective analysis, teacher guidance, curriculum recommendations, and central textbook/curriculum retrieval. Strictly consumes Central AI Gateway, Central Curriculum Retrieval, and Central Textbook Repository without duplicating Gemini infrastructure.',
    capabilities: [
      'curriculum_interpretation',
      'curriculum_coverage_analysis',
      'learning_objective_analysis',
      'teacher_guidance',
      'curriculum_recommendations',
      'central_textbook_and_curriculum_retrieval',
      'ai_assisted_teaching_recommendations'
    ],
    optionalCapabilities: [],
    version: '2.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: ['lesson_planning_delivery'],
    incompatibleWith: [],
    centralServiceDependencies: [
      {
        serviceId: 'central_ai_gateway',
        mode: 'mandatory',
        degradedBehaviorWhenUnavailable: 'AI advisory generation fails closed while curriculum browsing remains available.'
      },
      {
        serviceId: 'central_curriculum',
        mode: 'mandatory',
        degradedBehaviorWhenUnavailable: 'Curriculum lookup fails closed; never fabricates ungrounded national standards.'
      },
      {
        serviceId: 'central_textbooks',
        mode: 'mandatory',
        degradedBehaviorWhenUnavailable: 'Textbook grounded guidance degrades to curriculum outline only.'
      }
    ],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'production.ai_advisor_sessions',
        'production.ai_advisor_recommendations',
        'production.ai_advisor_usage_logs'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('curriculum_intelligence'),
      storageInfrastructure: 'none',
      storageQuotaEnforced: false,
      documentIsolationRules: [
        'Teacher prompts, school curriculum coverage snapshots, and advisory sessions remain strictly tenant-scoped.',
        'Central curriculum & textbooks are read-only shared references; schools never mutate central curriculum data.'
      ]
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['principal', 'head_of_department', 'teacher', 'curriculum_coordinator'],
      requiredPermissions: [
        'curriculum.advisor.read',
        'curriculum.advisor.query',
        'curriculum.coverage.read',
        'ai.advisor.quota.manage'
      ],
      accessControlBoundaries: [
        'All AI requests metered and authorized per tenant entitlement via Central AI Gateway.',
        'No direct school-side Gemini API keys permitted.'
      ],
      administrativeOperations: ['configure_school_ai_quota_limits', 'review_advisory_audit_logs'],
      readWritePermissions: {
        read: ['curriculum.advisor.read', 'curriculum.coverage.read'],
        write: ['curriculum.advisor.query', 'ai.advisor.quota.manage']
      },
      sensitiveDataAccess: ['school_advisory_prompt_audit'],
      auditRequirements: ['Log every AI advisory request with tenantId, userId, token count, and curriculum grounding IDs.']
    },
    provisioningRequirements: {
      templateId: 'ai-curriculum-advisor',
      templateVersion: '2.0.0',
      legacyCompatibilityIds: ['ai_curriculum_advisor', 'feat_ai_curriculum_advisor'],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/ai-advisor/recommendations',
        '/api/v1/ai-advisor/coverage',
        '/api/v1/ai-advisor/sessions'
      ]
    },
    acceptanceTests: [
      'server/ai/aiAdvisorAndAdmin.test.ts',
      'server/ai/aiGateway.test.ts',
      'server/features/sevenFeaturesProvisioningAndIsolation.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/ai/aiAdvisorAndAdmin.test.ts'], 'Curriculum advisor and coverage workflows implemented.'),
      configurationSchema: evidence(true, ['src/data/sevenFeatureTemplates.ts'], 'Template configuration validator verified.'),
      databaseMigration: evidence(true, ['src/db/migrations/043_ai_curriculum_advisor_governance.sql', 'src/db/migrations/051_seven_feature_provisioning_readiness.sql'], 'Migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/features/sevenFeaturesProvisioningAndIsolation.test.ts'], 'Tenant isolation verified.'),
      iamIntegration: evidence(true, ['server/ai/aiAdvisorAndAdmin.test.ts'], 'School Instance IAM permissions enforced.'),
      centralServiceIntegration: evidence(true, ['server/sharedServices/centralAiGatewaySharedService.test.ts', 'server/curriculum/centralCurriculum.test.ts', 'server/textbooks/centralTextbook.test.ts'], 'Consumes Central AI Gateway, Curriculum, and Textbooks.'),
      provisioningTests: evidence(true, ['server/features/sevenFeaturesProvisioningAndIsolation.test.ts'], 'Provisioning verified.'),
      failureHandlingTests: evidence(true, ['server/ai/aiGateway.test.ts'], 'Circuit-breaker & missing Gemini key fail-closed verified.'),
      securityTests: evidence(true, ['server/ai/aiAdvisorAndAdmin.test.ts'], 'Entitlement and prompt isolation verified.'),
      acceptanceTests: evidence(true, ['server/ai/aiAdvisorAndAdmin.test.ts'], 'Acceptance suite passing.'),
      operationalReadiness: evidence(true, ['server/sharedServices/centralAiGatewaySharedService.test.ts'], 'Production ready with Central AI Gateway credentials.')
    },
    defaultConfiguration: {
      maxMonthlyAdvisoryQueries: 1000,
      requireCurriculumGrounding: true,
      allowTextbookReferenceCitations: true
    },
    validateConfiguration: makeStandardValidator('Curriculum Intelligence', (obj, errors) => {
      const q = Number(obj.maxMonthlyAdvisoryQueries);
      if (!Number.isInteger(q) || q < 10 || q > 100000) {
        errors.push('maxMonthlyAdvisoryQueries must be an integer between 10 and 100000.');
      }
      if (obj.requireCurriculumGrounding !== true) {
        errors.push('requireCurriculumGrounding must be true.');
      }
    }),
    honestLimitations: [
      'Live Gemini AI advisory responses execute through the Central AI Gateway using server-side Vertex AI service-account impersonation in production; fails closed when unconfigured.'
    ]
  },

  // F6 — Lesson Planning & Teaching Delivery
  {
    code: 'F6',
    canonicalId: 'lesson_planning_delivery',
    kind: 'school_feature',
    name: 'Lesson Planning & Teaching Delivery',
    owner: 'Teaching Operations Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    responsibility:
      'Consolidates lesson planning, HOD/Principal lesson approval workflows, teaching schedules, lesson delivery tracking, teaching monitoring, teacher feedback, lesson completion, and curriculum coverage evidence.',
    capabilities: [
      'lesson_planning',
      'lesson_approval_workflow',
      'teaching_schedules',
      'lesson_delivery_tracking',
      'teaching_monitoring',
      'teacher_feedback',
      'lesson_completion_logging',
      'curriculum_coverage_evidence'
    ],
    optionalCapabilities: [],
    version: '2.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: ['curriculum_intelligence'],
    incompatibleWith: [],
    centralServiceDependencies: [
      {
        serviceId: 'central_curriculum',
        mode: 'optional',
        condition: 'Mapping lesson plans to authoritative curriculum topics & objectives.',
        degradedBehaviorWhenUnavailable: 'Teachers can author school-local lesson plans without central topic lookup.'
      },
      {
        serviceId: 'central_ai_gateway',
        mode: 'optional',
        condition: 'Optional AI lesson-note drafting assistance.',
        degradedBehaviorWhenUnavailable: 'Manual lesson authoring and approval workflows remain fully operational.'
      }
    ],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'production.lesson_plans',
        'production.lesson_plan_revisions',
        'production.lesson_approvals',
        'production.teaching_delivery_logs',
        'production.teaching_monitoring_feedback',
        'production.curriculum_coverage_evidence'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('lesson_planning_delivery'),
      storageInfrastructure: 'central_storage_school_isolated',
      storageNamespacePattern: 'tenants/{tenantId}/lesson-materials/*',
      storageQuotaEnforced: true,
      documentIsolationRules: ['Lesson notes, attachments, and supervisor feedback remain strictly school-local.']
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['principal', 'vice_principal', 'head_of_department', 'teacher', 'qa_reviewer'],
      requiredPermissions: [
        'lesson_plans.read',
        'lesson_plans.create',
        'lesson_plans.submit',
        'lesson_plans.approve',
        'teaching_delivery.log',
        'teaching_delivery.monitor',
        'teaching_delivery.feedback'
      ],
      accessControlBoundaries: [
        'Explicit lesson_plans.approve permission required via School Instance IAM; HOD job title in CF-HR alone never grants approval rights.'
      ],
      administrativeOperations: ['approve_or_reject_lesson_plan', 'audit_curriculum_coverage', 'record_monitoring_feedback'],
      readWritePermissions: {
        read: ['lesson_plans.read', 'teaching_delivery.monitor'],
        write: ['lesson_plans.create', 'lesson_plans.submit', 'lesson_plans.approve', 'teaching_delivery.log', 'teaching_delivery.feedback']
      },
      sensitiveDataAccess: ['teacher_observation_feedback'],
      auditRequirements: ['Log all lesson approvals, rejections, delivery timestamps, and supervisory feedback.']
    },
    provisioningRequirements: {
      templateId: 'lesson-planning-delivery',
      templateVersion: '2.0.0',
      legacyCompatibilityIds: [
        'feat_lesson_planning_approval',
        'feat_teacher_delivery_tracking',
        'feat_teach_lesson_notes',
        'feat_teach_delivery',
        'feat_teach_monitoring',
        'feat_teach_feedback',
        'feat_quality_assurance'
      ],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/lesson-plans',
        '/api/v1/lesson-plans/:id/approve',
        '/api/v1/teaching-delivery/logs',
        '/api/v1/teaching-delivery/coverage',
        '/api/v1/teaching-delivery/feedback'
      ]
    },
    acceptanceTests: [
      'server/lessonPlanning/lessonPlanning.test.ts',
      'server/teachingEvidence/teachingEvidence.test.ts',
      'server/qa/qaExecutionEngine.test.ts',
      'server/features/sevenFeaturesProvisioningAndIsolation.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/lessonPlanning/lessonPlanning.test.ts', 'server/teachingEvidence/teachingEvidence.test.ts'], 'Unified lesson planning, approval, delivery, and QA monitoring implemented.'),
      configurationSchema: evidence(true, ['src/data/sevenFeatureTemplates.ts'], 'Lesson planning & delivery schemas validated.'),
      databaseMigration: evidence(true, ['src/db/migrations/025_teacher_academic_progress_authority.sql', 'src/db/migrations/050_logistics_geofencing_and_qa_execution_engine.sql', 'src/db/migrations/051_seven_feature_provisioning_readiness.sql'], 'Migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/features/sevenFeaturesProvisioningAndIsolation.test.ts'], 'Tenant isolation verified.'),
      iamIntegration: evidence(true, ['server/lessonPlanning/lessonPlanning.test.ts'], 'Explicit approval permissions verified.'),
      centralServiceIntegration: evidence(true, ['server/curriculum/centralCurriculum.test.ts'], 'Optional central curriculum & AI Gateway bindings.'),
      provisioningTests: evidence(true, ['server/features/sevenFeaturesProvisioningAndIsolation.test.ts'], 'Provisioning verified.'),
      failureHandlingTests: evidence(true, ['server/lessonPlanning/lessonPlanning.test.ts'], 'Invalid state transitions rejected.'),
      securityTests: evidence(true, ['server/teachingEvidence/teachingEvidence.test.ts'], 'Authority checks verified.'),
      acceptanceTests: evidence(true, ['server/lessonPlanning/lessonPlanning.test.ts', 'server/teachingEvidence/teachingEvidence.test.ts'], 'All acceptance tests passing.'),
      operationalReadiness: evidence(true, ['src/data/sevenFeatureTemplates.ts'], 'Production ready.')
    },
    defaultConfiguration: {
      requireApprovalBeforeDelivery: true,
      enablePeerAndHodFeedback: true,
      trackCurriculumCoverageEvidence: true
    },
    validateConfiguration: makeStandardValidator('Lesson Planning & Delivery', (obj, errors) => {
      if (typeof obj.requireApprovalBeforeDelivery !== 'boolean') {
        errors.push('requireApprovalBeforeDelivery must be a boolean.');
      }
    }),
    honestLimitations: [
      'Optional AI lesson drafting requires Central AI Gateway credentials; manual planning and delivery are fully operational.'
    ]
  },

  // F7 — Question Bank & Assessment Management (Strictly Separate from F8)
  {
    code: 'F7',
    canonicalId: 'question_bank_assessment',
    kind: 'school_feature',
    name: 'Question Bank & Assessment Management',
    owner: 'School Assessment Content Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow', 'app_cbt_sovereign'],
    responsibility:
      'Consolidates school-owned question bank, AI-assisted question generation, question categorization & metadata, classroom test creation, continuous assessments, examination paper configuration, marking schemes, and assessment scheduling/administration. Strictly separate from F8 (Secure CBT). AI-generated questions consume Central AI Gateway + Central Curriculum/Textbooks while preserving strict per-school ownership and uniqueness.',
    capabilities: [
      'school_question_bank',
      'ai_question_generation_school_owned',
      'question_categorization_and_metadata',
      'test_creation_and_continuous_assessments',
      'examination_paper_configuration',
      'assessment_scheduling',
      'assessment_marking_and_rubrics',
      'assessment_administration',
      'school_uniqueness_and_provenance_controls'
    ],
    optionalCapabilities: [
      {
        capabilityId: 'school_question_bank_content_provisioning',
        name: 'Question Bank & Content Provisioning',
        description:
          'Optional, proprietor-selectable school question-bank content provisioning supporting mutually exclusive Mode A (school-owned textbooks & materials with starter questions, bulk imports, blueprints, and review) or Mode B (approved central AI textbook bank via Gemini).',
        defaultEnabled: false,
        requiresExternalCredentials: false,
        requiredCentralServices: [],
        honestReadinessNote:
          'Disabled by default. Mode A operates without Gemini AI or central textbooks and requires Central Storage only if additional managed storage is explicitly approved. Mode B requires Central AI Gateway, Central Textbooks, and AI entitlement limits.'
      },
      {
        capabilityId: 'ai_grounded_assessment_generation',
        name: 'School-Specific Gemini AI Question & Exam Generation',
        description: 'Generates school-unique questions and exams grounded in authoritative central textbooks via Central AI Gateway.',
        defaultEnabled: true,
        requiresExternalCredentials: true,
        requiredCentralServices: ['central_ai_gateway', 'central_curriculum', 'central_textbooks'],
        honestReadinessNote: 'Live generation requires Central AI Gateway credentials; manual authoring and school question bank remain operational offline.'
      }
    ],
    version: '2.1.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: ['curriculum_intelligence'],
    incompatibleWith: [],
    centralServiceDependencies: [
      {
        serviceId: 'central_curriculum',
        mode: 'mandatory',
        degradedBehaviorWhenUnavailable: 'Assessment authoring fails closed for curriculum-aligned tagging until central curriculum is reachable.'
      },
      {
        serviceId: 'central_textbooks',
        mode: 'conditional',
        condition: 'When Mode B (central_ai_textbook_bank) or textbook-grounded AI question generation is enabled.',
        degradedBehaviorWhenUnavailable: 'Mode A (school-owned textbooks), starter questions, bulk imports, blueprints, and manual authoring continue normally.'
      },
      {
        serviceId: 'central_ai_gateway',
        mode: 'conditional',
        condition: 'When Mode B (central_ai_textbook_bank) or AI-assisted question/exam generation is triggered.',
        degradedBehaviorWhenUnavailable: 'AI generation endpoints fail closed cleanly without impacting Mode A or manual question bank operations.'
      },
      {
        serviceId: 'central_storage',
        mode: 'conditional',
        condition: 'When Mode A (school_owned_textbooks) explicitly enables additional_managed_storage with proprietor cost approval.',
        degradedBehaviorWhenUnavailable: 'Mode A textbook metadata, starter questions, bulk imports, blueprints, and review workflows continue using PostgreSQL.'
      }
    ],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'production.instance_question_categories',
        'production.instance_question_bank_items',
        'production.instance_assessment_blueprints',
        'production.instance_exam_configurations',
        'production.instance_question_import_batches',
        'production.instance_seed_dataset_installations',
        'production.instance_qb_provisioning_configs',
        'production.instance_school_textbooks',
        'production.instance_school_textbook_versions',
        'production.instance_qb_initialization_jobs',
        'production.instance_assessment_generation_jobs',
        'production.school_ai_usage_ledger'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('question_bank_assessment'),
      storageInfrastructure: 'central_storage_school_isolated',
      storageNamespacePattern: 'tenants/{tenantId}/question-bank/*',
      storageQuotaEnforced: true,
      documentIsolationRules: [
        'Generated questions, school-owned textbooks, examination papers, and marking schemes are strictly school-owned and tenant-isolated.',
        'Two schools studying the same topic receive distinct school-seeded question sets with provenance metadata.'
      ]
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['principal', 'exam_officer', 'head_of_department', 'teacher'],
      requiredPermissions: [
        'question_bank.read',
        'question_bank.write',
        'question_bank.generate',
        'assessments.configure',
        'assessments.approve',
        'assessments.mark'
      ],
      accessControlBoundaries: [
        'Question bank authoring is cleanly decoupled from F8 (Secure CBT) candidate session delivery.',
        'F8 consumes published assessment packages from F7 via explicit read-only contract.'
      ],
      administrativeOperations: ['approve_exam_paper', 'publish_assessment_package', 'audit_generation_provenance'],
      readWritePermissions: {
        read: ['question_bank.read'],
        write: ['question_bank.write', 'question_bank.generate', 'assessments.configure', 'assessments.approve', 'assessments.mark']
      },
      sensitiveDataAccess: ['unpublished_exam_papers', 'marking_schemes'],
      auditRequirements: ['Record generation provenance, textbook citation IDs, school seed, approval actor, and exam access logs.']
    },
    provisioningRequirements: {
      templateId: 'question-bank',
      templateVersion: '2.0.0',
      legacyCompatibilityIds: [
        'feat_question_bank',
        'feat_exam_management',
        'feat_assess_question_bank',
        'feat_assess_tests',
        'feat_assess_exams',
        'feat_cbt_item_bank',
        'question_bank'
      ],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/question-bank',
        '/api/v1/question-bank/categories',
        '/api/v1/question-bank/items',
        '/api/v1/question-bank/blueprints',
        '/api/v1/question-bank/generate-objective',
        '/api/v1/question-bank/generate-practical',
        '/api/v1/assessments/exams'
      ]
    },
    acceptanceTests: [
      'server/questionBank/instanceQuestionBank.test.ts',
      'server/assessments/schoolAssessmentGeneration.test.ts',
      'server/features/sevenFeaturesProvisioningAndIsolation.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/assessments/schoolAssessmentGeneration.test.ts', 'server/questionBank/instanceQuestionBank.test.ts'], 'School question bank and multi-tenant Gemini assessment generator implemented.'),
      configurationSchema: evidence(true, ['src/data/sevenFeatureTemplates.ts'], 'Question bank template validator verified.'),
      databaseMigration: evidence(true, ['src/db/migrations/035_question_bank_scoped_writes_hardening.sql', 'src/db/migrations/051_seven_feature_provisioning_readiness.sql', 'src/db/migrations/054_school_gemini_assessment_generation_engine.sql'], 'Migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/assessments/schoolAssessmentGeneration.test.ts', 'server/questionBank/instanceQuestionBank.test.ts'], 'Per-school uniqueness and tenant isolation verified.'),
      iamIntegration: evidence(true, ['server/questionBank/instanceQuestionBank.test.ts'], 'Scoped write permissions verified.'),
      centralServiceIntegration: evidence(true, ['server/assessments/schoolAssessmentGeneration.test.ts'], 'Consumes Central AI Gateway, Curriculum, and Textbooks.'),
      provisioningTests: evidence(true, ['server/features/sevenFeaturesProvisioningAndIsolation.test.ts'], 'Provisioning verified.'),
      failureHandlingTests: evidence(true, ['server/assessments/schoolAssessmentGeneration.test.ts'], 'Unapproved textbook & missing AI credential fail-closed verified.'),
      securityTests: evidence(true, ['server/assessments/schoolAssessmentGeneration.test.ts'], 'Cross-school question isolation verified.'),
      acceptanceTests: evidence(true, ['server/questionBank/instanceQuestionBank.test.ts', 'server/assessments/schoolAssessmentGeneration.test.ts'], 'All acceptance tests passing.'),
      operationalReadiness: evidence(true, ['src/data/sevenFeatureTemplates.ts'], 'Production ready.')
    },
    defaultConfiguration: {
      enforceSchoolUniqueQuestionSeeding: true,
      requireEditorialReviewBeforeExamPublish: true,
      enableAiGroundedGeneration: true,
      questionBankContentProvisioning: {
        enabled: false,
        sourceMode: 'school_owned_textbooks',
        storageArrangement: 'none'
      }
    },
    validateConfiguration: makeStandardValidator('Question Bank & Assessment', (obj, errors) => {
      if (obj.enforceSchoolUniqueQuestionSeeding === false) {
        errors.push('enforceSchoolUniqueQuestionSeeding must remain enabled so schools never receive identical exams.');
      }
      if (obj.questionBankContentProvisioning !== undefined) {
        const qbRes = validateQuestionBankContentProvisioningConfig(obj.questionBankContentProvisioning);
        if (!qbRes.valid) {
          errors.push(...qbRes.errors);
        }
      }
    }),
    honestLimitations: [
      'Question Bank & Content Provisioning is optional and disabled by default until explicitly enabled by the school proprietor or authorised administrator.',
      'Mode A (school-owned textbooks) operates without central AI or central textbooks; managed textbook storage requires explicit proprietor cost/entitlement approval.',
      'Mode B (central AI textbook bank) requires Central AI Gateway credentials, approved published central textbooks, and explicit AI usage limits.'
    ]
  },

  // F8 — Secure CBT & Examination Delivery (Strictly Separate from F7)
  {
    code: 'F8',
    canonicalId: 'secure_cbt',
    kind: 'school_feature',
    name: 'Secure CBT & Examination Delivery',
    owner: 'Examination Delivery & Integrity Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow', 'app_cbt_sovereign'],
    responsibility:
      'Owns secure CBT lockdown, examination session management, candidate exam access, integrity telemetry, concurrency controls, and secure exam delivery/monitoring. Kept strictly separate from F7 (Question Bank & Assessment) and consumes published assessment packages from F7 via defined contracts without duplicating question-bank management.',
    capabilities: [
      'secure_cbt_lockdown',
      'examination_session_management',
      'candidate_examination_access',
      'examination_integrity_controls',
      'concurrency_management',
      'secure_examination_delivery',
      'examination_monitoring'
    ],
    optionalCapabilities: [
      {
        capabilityId: 'managed_os_kiosk_enforcement',
        name: 'Managed OS Kiosk Profile Integration',
        description: 'Integration hook for Safe Exam Browser / ChromeOS Kiosk / MDM enforcement.',
        defaultEnabled: false,
        requiresExternalCredentials: false,
        requiredCentralServices: [],
        honestReadinessNote: 'Browser telemetry enforces focus/fullscreen/clipboard events; OS-level process blocking requires a managed kiosk deployment.'
      }
    ],
    version: '2.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'question_bank_assessment'],
    optionalDependencies: ['academic_records_reporting'],
    incompatibleWith: [],
    centralServiceDependencies: [],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'production.cbt_exam_sessions',
        'production.cbt_candidate_attempts',
        'production.cbt_integrity_events',
        'production.cbt_submission_receipts'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('secure_cbt'),
      storageInfrastructure: 'none',
      storageQuotaEnforced: false,
      documentIsolationRules: [
        'Candidate attempts, signed session tokens, and proctoring integrity telemetry are strictly school-local.'
      ]
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['exam_officer', 'invigilator', 'student', 'principal'],
      requiredPermissions: [
        'cbt.sessions.manage',
        'cbt.sessions.monitor',
        'cbt.sessions.terminate',
        'cbt.candidate.attempt'
      ],
      accessControlBoundaries: [
        'Candidates authenticate through F0 + short-lived signed CBT attempt tokens scoped to a single session.',
        'Does NOT duplicate question-bank authoring; reads frozen exam snapshots from F7.'
      ],
      administrativeOperations: ['open_exam_window', 'lock_or_terminate_candidate_attempt', 'audit_integrity_violations'],
      readWritePermissions: {
        read: ['cbt.sessions.monitor'],
        write: ['cbt.sessions.manage', 'cbt.sessions.terminate', 'cbt.candidate.attempt']
      },
      sensitiveDataAccess: ['candidate_attempt_responses', 'integrity_violation_logs'],
      auditRequirements: ['Tamper-evident recording of session start, tab switches, focus loss, submission hash, and invigilator overrides.']
    },
    provisioningRequirements: {
      templateId: 'secure-cbt-lockdown',
      templateVersion: '2.0.0',
      legacyCompatibilityIds: ['secure_cbt_lockdown', 'feat_cbt_concurrency_lockdown', 'cbt_examination'],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/cbt/sessions',
        '/api/v1/cbt/attempts',
        '/api/v1/cbt/telemetry',
        '/api/v1/cbt/submit'
      ]
    },
    acceptanceTests: [
      'server/cbt/cbtLockdown.test.ts',
      'server/db/adaptiveRemedialCbtTemplate.test.ts',
      'server/features/featureLifecycle.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/cbt/cbtLockdown.test.ts'], 'Signed session lockdown, violation thresholds, and submission receipts implemented.'),
      configurationSchema: evidence(true, ['src/data/reusableFeatureCatalog.ts'], 'CBT lockdown configuration validated.'),
      databaseMigration: evidence(true, ['src/db/migrations/044_secure_cbt_lockdown.sql'], 'CBT migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/cbt/cbtLockdown.test.ts'], 'Tenant-scoped exam sessions verified.'),
      iamIntegration: evidence(true, ['server/cbt/cbtLockdown.test.ts'], 'Consumes School Instance IAM + signed session bindings.'),
      centralServiceIntegration: evidence(true, ['server/cbt/cbtLockdown.test.ts'], 'Self-contained school exam delivery.'),
      provisioningTests: evidence(true, ['server/db/adaptiveRemedialCbtTemplate.test.ts'], 'Template and provisioning verified.'),
      failureHandlingTests: evidence(true, ['server/cbt/cbtLockdown.test.ts'], 'Session expiry and violation auto-lock tested.'),
      securityTests: evidence(true, ['server/cbt/cbtLockdown.test.ts'], 'HMAC signature and replay prevention verified.'),
      acceptanceTests: evidence(true, ['server/cbt/cbtLockdown.test.ts'], 'Acceptance tests passing.'),
      operationalReadiness: evidence(true, ['src/data/reusableFeatureCatalog.ts'], 'Production ready with browser telemetry.')
    },
    defaultConfiguration: {
      maxIntegrityViolationsBeforeLock: 3,
      requireFullscreen: true,
      blockClipboard: true,
      maxConcurrentCandidates: 500
    },
    validateConfiguration: makeStandardValidator('Secure CBT', (obj, errors) => {
      const maxViolations = Number(obj.maxIntegrityViolationsBeforeLock);
      if (!Number.isInteger(maxViolations) || maxViolations < 1 || maxViolations > 20) {
        errors.push('maxIntegrityViolationsBeforeLock must be an integer between 1 and 20.');
      }
      const maxConc = Number(obj.maxConcurrentCandidates);
      if (!Number.isInteger(maxConc) || maxConc < 10 || maxConc > 50000) {
        errors.push('maxConcurrentCandidates must be an integer between 10 and 50000.');
      }
    }),
    honestLimitations: [
      'Browser-level lockdown enforces focus/fullscreen/clipboard telemetry; OS-level process blocking requires managed kiosk profiles (SEB/ChromeOS Kiosk/MDM).',
      'Optional in Assessment Suite; must be explicitly selected.'
    ]
  },

  // F9 — Adaptive Learning & Remedial Management
  {
    code: 'F9',
    canonicalId: 'adaptive_learning_remedial',
    kind: 'school_feature',
    name: 'Adaptive Learning & Remedial Management',
    owner: 'Personalized Learning Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    responsibility:
      'Consolidates adaptive remedial engine, learning-gap identification, student performance diagnostics, personalized remedial activities, adaptive learning pathways, and remedial progress tracking. Consumes authorized assessment (F7) and academic records (F10) without duplicating either engine.',
    capabilities: [
      'adaptive_remedial_engine',
      'learning_gap_identification',
      'student_performance_analysis',
      'personalized_remedial_activities',
      'adaptive_learning_pathways',
      'remedial_progress_tracking'
    ],
    optionalCapabilities: [],
    version: '2.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['question_bank_assessment', 'academic_records_reporting', 'curriculum_intelligence'],
    incompatibleWith: [],
    centralServiceDependencies: [
      {
        serviceId: 'central_ai_gateway',
        mode: 'optional',
        condition: 'Generating adaptive remedial practice explanations.',
        degradedBehaviorWhenUnavailable: 'Deterministic mastery diagnostics and teacher-assigned remedial plans remain operational.'
      },
      {
        serviceId: 'central_curriculum',
        mode: 'optional',
        condition: 'Mapping learning gaps to prerequisite curriculum objectives.',
        degradedBehaviorWhenUnavailable: 'Uses school-local topic proficiency records.'
      }
    ],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'production.remedial_learning_gaps',
        'production.remedial_pathways',
        'production.remedial_activities',
        'production.remedial_progress_logs'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('adaptive_learning_remedial'),
      storageInfrastructure: 'none',
      storageQuotaEnforced: false,
      documentIsolationRules: ['Student remedial diagnostics and personalized pathways remain strictly school-local.']
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['teacher', 'head_of_department', 'student', 'parent'],
      requiredPermissions: [
        'remedial.gaps.read',
        'remedial.pathways.manage',
        'remedial.activities.complete'
      ],
      accessControlBoundaries: [
        'Students access only their own pathways; guardians view only authorized wards; teachers view assigned classes.',
        'Does not duplicate F7 assessment authoring or F10 official transcript records.'
      ],
      administrativeOperations: ['configure_mastery_threshold', 'assign_remedial_pathway'],
      readWritePermissions: {
        read: ['remedial.gaps.read'],
        write: ['remedial.pathways.manage', 'remedial.activities.complete']
      },
      sensitiveDataAccess: ['student_learning_gap_profiles'],
      auditRequirements: ['Audit teacher remedial assignments and mastery progression updates.']
    },
    provisioningRequirements: {
      templateId: 'adaptive-remedial-engine',
      templateVersion: '2.0.0',
      legacyCompatibilityIds: ['adaptive_remedial_engine'],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/remedial/gaps',
        '/api/v1/remedial/pathways',
        '/api/v1/remedial/progress'
      ]
    },
    acceptanceTests: ['server/remedial/remedial.test.ts', 'server/features/featureLifecycle.test.ts'],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/remedial/remedial.test.ts'], 'Gap detection and remedial pathways implemented.'),
      configurationSchema: evidence(true, ['src/data/reusableFeatureCatalog.ts'], 'Mastery threshold configuration validated.'),
      databaseMigration: evidence(true, ['src/db/migrations/042_adaptive_remedial_engine.sql'], 'Migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/remedial/remedial.test.ts'], 'School-scoped remedial records verified.'),
      iamIntegration: evidence(true, ['server/remedial/remedial.test.ts'], 'School Instance IAM permissions enforced.'),
      centralServiceIntegration: evidence(true, ['server/ai/aiGateway.test.ts'], 'Optional Central AI Gateway integration.'),
      provisioningTests: evidence(true, ['server/features/featureLifecycle.test.ts'], 'Lifecycle provisioning verified.'),
      failureHandlingTests: evidence(true, ['server/remedial/remedial.test.ts'], 'Degraded deterministic fallback tested.'),
      securityTests: evidence(true, ['server/remedial/remedial.test.ts'], 'Student/ward access checks verified.'),
      acceptanceTests: evidence(true, ['server/remedial/remedial.test.ts'], 'Acceptance suite passing.'),
      operationalReadiness: evidence(true, ['src/data/reusableFeatureCatalog.ts'], 'Production ready.')
    },
    defaultConfiguration: {
      masteryThresholdPercent: 60,
      enableAiRemedialExplanations: true,
      notifyTeachersOnCriticalGap: true
    },
    validateConfiguration: makeStandardValidator('Adaptive Learning & Remedial', (obj, errors) => {
      const m = Number(obj.masteryThresholdPercent);
      if (!Number.isFinite(m) || m < 20 || m > 95) {
        errors.push('masteryThresholdPercent must be between 20 and 95.');
      }
    }),
    honestLimitations: [
      'AI-generated remedial practice explanations require Central AI Gateway credentials; deterministic mastery diagnostics work without AI.'
    ]
  },

  // F10 — Academic Records & Reporting (Single Authoritative Owner)
  {
    code: 'F10',
    canonicalId: 'academic_records_reporting',
    kind: 'school_feature',
    name: 'Academic Records & Reporting',
    owner: 'Academic Records & Registrar Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow', 'app_cbt_sovereign', 'app_research_analytics'],
    responsibility:
      'Single authoritative owner of results processing, academic records, weighted score calculation, promotion recommendations, report cards, academic transcripts, broadsheets, student performance history, academic analytics, and authorized academic reporting/exports.',
    capabilities: [
      'results_processing',
      'weighted_score_and_grading',
      'academic_records',
      'report_cards',
      'academic_transcripts',
      'broadsheets',
      'student_performance_history',
      'academic_analytics',
      'academic_reporting_and_exports'
    ],
    optionalCapabilities: [],
    version: '2.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['question_bank_assessment', 'lesson_planning_delivery'],
    incompatibleWith: [],
    centralServiceDependencies: [],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'production.academic_results',
        'production.term_broadsheets',
        'production.student_report_cards',
        'production.academic_transcripts',
        'production.academic_analytics_snapshots',
        'production.academic_analytics_exports'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('academic_records_reporting'),
      storageInfrastructure: 'central_storage_school_isolated',
      storageNamespacePattern: 'tenants/{tenantId}/academic-reports/*',
      storageQuotaEnforced: true,
      documentIsolationRules: [
        'Official results, transcripts, broadsheets, and analytics exports are strictly school-local and immutable once published.'
      ]
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['principal', 'registrar', 'exam_officer', 'teacher', 'parent', 'student'],
      requiredPermissions: [
        'results.read',
        'results.compute',
        'results.approve_publish',
        'transcripts.issue',
        'analytics.read',
        'analytics.export',
        'analytics.refresh'
      ],
      accessControlBoundaries: [
        'Single authoritative academic records & analytics implementation (eliminates conflict between feat_results_processing and feat_academic_analytics).',
        'Students/guardians can only view published report cards for authorized wards.'
      ],
      administrativeOperations: ['approve_term_results', 'publish_broadsheet', 'issue_official_transcript', 'export_analytics'],
      readWritePermissions: {
        read: ['results.read', 'analytics.read'],
        write: ['results.compute', 'results.approve_publish', 'transcripts.issue', 'analytics.refresh', 'analytics.export']
      },
      sensitiveDataAccess: ['official_transcripts', 'unpublished_broadsheets', 'promotion_decisions'],
      auditRequirements: ['Log score modifications, result publication sign-offs, transcript issuances, and analytics exports.']
    },
    provisioningRequirements: {
      templateId: 'academic-records-reporting',
      templateVersion: '2.0.0',
      legacyCompatibilityIds: [
        'feat_academic_analytics',
        'feat_results_processing',
        'feat_assess_results',
        'feat_cbt_instant_broadsheet',
        'broadsheet_analytics'
      ],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/academic-records/results',
        '/api/v1/academic-records/broadsheets',
        '/api/v1/academic-records/report-cards',
        '/api/v1/academic-records/transcripts',
        '/api/v1/analytics/overview',
        '/api/v1/analytics/coverage',
        '/api/v1/analytics/subjects',
        '/api/v1/analytics/classes',
        '/api/v1/analytics/teachers',
        '/api/v1/analytics/terms',
        '/api/v1/analytics/refresh',
        '/api/v1/analytics/export'
      ]
    },
    acceptanceTests: [
      'server/academicRecords/weightedScore.test.ts',
      'server/academicRecords/promotionRecommendation.test.ts',
      'server/analytics/academicAnalytics.test.ts',
      'server/db/academicRecordsTemplate.test.ts',
      'server/features/sevenFeaturesProvisioningAndIsolation.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/academicRecords/weightedScore.test.ts', 'server/analytics/academicAnalytics.test.ts'], 'Weighted grading, promotion recommendations, and real PostgreSQL analytics implemented.'),
      configurationSchema: evidence(true, ['src/data/sevenFeatureTemplates.ts', 'server/db/academicRecordsTemplate.test.ts'], 'Validated grading & analytics schema.'),
      databaseMigration: evidence(true, ['src/db/migrations/051_seven_feature_provisioning_readiness.sql'], 'Migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/analytics/academicAnalytics.test.ts', 'server/features/sevenFeaturesProvisioningAndIsolation.test.ts'], 'Tenant isolation verified.'),
      iamIntegration: evidence(true, ['server/analytics/academicAnalytics.test.ts'], 'School Instance IAM permissions enforced.'),
      centralServiceIntegration: evidence(true, ['server/features/sevenFeaturesProvisioningAndIsolation.test.ts'], 'Self-contained school analytics & reporting.'),
      provisioningTests: evidence(true, ['server/db/academicRecordsTemplate.test.ts', 'server/features/sevenFeaturesProvisioningAndIsolation.test.ts'], 'Provisioning verified.'),
      failureHandlingTests: evidence(true, ['server/analytics/academicAnalytics.test.ts'], 'Unavailable optional slices disclosed honestly.'),
      securityTests: evidence(true, ['server/analytics/academicAnalytics.test.ts'], 'Export authorization verified.'),
      acceptanceTests: evidence(true, ['server/academicRecords/weightedScore.test.ts', 'server/analytics/academicAnalytics.test.ts'], 'All acceptance suites passing.'),
      operationalReadiness: evidence(true, ['src/data/sevenFeatureTemplates.ts'], 'Production ready.')
    },
    defaultConfiguration: {
      caWeightPercent: 40,
      examWeightPercent: 60,
      requirePrincipalSignOffBeforePublish: true,
      enableDependencyAwareAnalytics: true
    },
    validateConfiguration: makeStandardValidator('Academic Records & Reporting', (obj, errors) => {
      const ca = Number(obj.caWeightPercent);
      const exam = Number(obj.examWeightPercent);
      if (!Number.isFinite(ca) || !Number.isFinite(exam) || ca < 0 || exam < 0 || Math.abs(ca + exam - 100) > 0.001) {
        errors.push('caWeightPercent + examWeightPercent must equal 100.');
      }
    }),
    honestLimitations: [
      'Analytics slices depending on optional features (e.g., lesson delivery or CBT) explicitly disclose unavailability when those features are not provisioned.'
    ]
  },

  // F11 — School Finance, Bursary and Accounting (canonical finance code; retires obsolete F20 finance label & legacy feat_bursary_billing)
  {
    code: 'F11',
    canonicalId: 'school_finance',
    kind: 'school_feature',
    name: 'F11 — School Finance, Bursary and Accounting',
    owner: 'School Finance & Bursary Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    responsibility:
      'Authoritative canonical F11 School Finance, Bursary and Accounting feature (retires obsolete F20 finance label and legacy feat_bursary_billing alias): fee policies, fee schedules, student invoicing, payment collection, bursary subledger consolidated into the authoritative double-entry general ledger, expenses, payroll financial integration (via CF-HR/F21 contract), disbursements, Trial Balance / Income Statement / Balance Sheet reporting, payment reconciliation, SCME-governed school PSP credential management, and School Admin / Management / Student / Guardian suite integration.',
    capabilities: [
      'fee_schedules',
      'student_billing',
      'payment_collection_records',
      'bursary_management',
      'scholarship_records',
      'financial_ledger',
      'expenses_management',
      'payroll_financial_integration_with_cf_hr',
      'financial_reporting_and_analytics',
      'payment_reconciliation',
      'school_payment_provider_management',
      'student_self_finance_portal',
      'guardian_ward_finance_portal',
      'management_financial_oversight'
    ],
    optionalCapabilities: [
      {
        capabilityId: 'school_payment_provider_management',
        name: 'School Payment Provider Management (SCME-Governed)',
        description:
          'School-instance-owned PSP credential installation, validation, activation, rotation, rollback, suspension, revocation, and audit review within canonical F11 School Finance. Governed by SCME as policy/ownership/audit authority with Google Secret Manager protected credential storage and dedicated per-school runtime workload identity provisioned via SchoolInstancePaymentProvisioningService.',
        defaultEnabled: true,
        requiresExternalCredentials: true,
        requiredCentralServices: ['central_payment_connectivity'],
        honestReadinessNote:
          'Feature installation is automated for entitled school instances without blanket human approval. Live checkout and provider verification require the school administrator to install valid provider API credentials in SCME/Secret Manager and complete per-school payment runtime provisioning; settlement bank accounts and payout destination changes require separate proprietor approval. Unimplemented catalogue adapters (Monnify, Remita, Stripe, PayPal) remain explicitly disabled.'
      },
      {
        capabilityId: 'bursary_psp_multi_split',
        name: 'Bursary PSP Multi-Split Collection',
        description: 'Automated fee-split routing across school subaccounts via Paystack, Flutterwave, or OPay.',
        defaultEnabled: false,
        requiresExternalCredentials: true,
        requiredCentralServices: ['central_payment_connectivity'],
        honestReadinessNote: 'Live split settlements require school settlement account approval and configured SCME PSP provider credentials.'
      }
    ],
    version: '2.1.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['cf_hr', 'school_communications'],
    incompatibleWith: [],
    centralServiceDependencies: [
      {
        serviceId: 'central_payment_connectivity',
        mode: 'conditional',
        condition: 'Required for online fee checkout, webhooks, and optional bursary_psp_multi_split capability.',
        degradedBehaviorWhenUnavailable: 'Manual fee billing, offline receipt recording, consolidated general ledger, expenses, payroll, and financial statements remain operational while online PSP checkout fails closed.'
      },
      {
        serviceId: 'central_storage',
        mode: 'optional',
        condition: 'Storing financial receipts, expense vouchers, and settlement verification documents.',
        degradedBehaviorWhenUnavailable: 'Core billing and ledger records operate without voucher uploads.'
      }
    ],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'school_finance.fee_policies',
        'school_finance.fee_schedules',
        'school_finance.installment_plans',
        'school_finance.fee_adjustments',
        'school_finance.student_invoices',
        'school_finance.invoice_line_items',
        'school_finance.allocation_rules',
        'school_finance.allocation_rule_approvals',
        'school_finance.psp_transactions',
        'school_finance.psp_split_distributions',
        'school_finance.webhook_events',
        'school_finance.webhook_dead_letters',
        'school_finance.ledger_journals',
        'school_finance.ledger_entries',
        'school_finance.settlement_reconciliations',
        'school_finance.refunds_and_reversals',
        'school_finance.official_receipts',
        'school_finance.settlement_account_requests',
        'school_finance.chart_of_accounts',
        'school_finance.journal_entries',
        'school_finance.journal_lines',
        'school_finance.expenses',
        'school_finance.payroll_runs',
        'school_finance.disbursements',
        'school_finance.payment_runtime_provisioning',
        'school_finance.payment_runtime_idempotency',
        'school_finance.payment_runtime_locks',
        'school_finance.payment_runtime_transactions',
        'school_finance.payment_runtime_checkpoints',
        'school_finance.payment_runtime_audit_events'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('school_finance'),
      storageInfrastructure: 'central_storage_school_isolated',
      storageNamespacePattern: 'tenants/{tenantId}/finance/*',
      storageQuotaEnforced: true,
      documentIsolationRules: [
        'Strict school-instance-scoped financial isolation (tenantIsolation: school_instance_scoped via forced_rls_tenant_scoped); no payment credentials or bank numbers stored in template configs.',
        'School PSP credential material is governed by SCME and stored in Google Secret Manager (or Cloud KMS envelope in dedicated SCME Cloud SQL), bound to immutable tenant_id/school_id/school_instance_id.',
        'Application-level student fee billing (school_finance.*) is strictly separated from Curriculum Server platform billing (billing.*) and Google Cloud platform billing.'
      ]
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['tenant_admin', 'school_admin', 'proprietor', 'principal', 'bursar', 'accountant', 'finance_auditor', 'student', 'parent', 'guardian'],
      requiredPermissions: [
        'school_finance.policies.read',
        'school_finance.policies.create',
        'school_finance.policies.approve',
        'school_finance.settlement.read',
        'school_finance.settlement.manage',
        'school_finance.settlement.approve',
        'school_finance.accounting.read',
        'school_finance.accounting.post',
        'school_finance.expenses.manage',
        'school_finance.expenses.approve',
        'school_finance.payroll.manage',
        'school_finance.payroll.approve',
        'school_finance.statements.read',
        'school_finance.management.overview.read',
        'school_finance.student.self.read',
        'school_finance.guardian.ward.read',
        'school_finance.guardian.ward.pay',
        'bursary.fees.read',
        'bursary.fees.manage',
        'bursary.invoices.manage',
        'bursary.payments.initiate',
        'bursary.ledger.read',
        'bursary.reconcile.manage',
        'bursary.refunds.manage'
      ],
      accessControlBoundaries: [
        'School-instance PSP credential management is authorized strictly for authenticated school-instance administrators within their own school tenant and enforced by SCME policy checks — never platform-admin-only and never bypassing SCME.',
        'Feature installation proceeds via governed automation once commercial entitlement is satisfied; separate human/proprietor approval applies strictly to settlement account activation, payout destination changes, expenses, payroll, disbursements, and PSP multi-split rules (maker-checker segregation of duties).',
        'Student finance endpoints strictly restrict reads to the authenticated student identity; Guardian finance endpoints strictly enforce verified active guardian-to-ward bindings preventing IDOR.',
        'Payroll disbursement integration reads approved employment compensation summaries via CF-HR boundary without exposing confidential HR files.'
      ],
      administrativeOperations: ['publish_fee_schedule', 'manage_school_payment_providers', 'approve_settlement_account', 'configure_split_rules', 'reconcile_ledger', 'approve_expenses_payroll_disbursements'],
      readWritePermissions: {
        read: [
          'school_finance.policies.read',
          'school_finance.settlement.read',
          'school_finance.accounting.read',
          'school_finance.statements.read',
          'school_finance.management.overview.read',
          'school_finance.student.self.read',
          'school_finance.guardian.ward.read',
          'bursary.ledger.read'
        ],
        write: [
          'school_finance.policies.create',
          'school_finance.policies.approve',
          'school_finance.settlement.manage',
          'school_finance.settlement.approve',
          'school_finance.accounting.post',
          'school_finance.expenses.manage',
          'school_finance.expenses.approve',
          'school_finance.payroll.manage',
          'school_finance.payroll.approve',
          'school_finance.guardian.ward.pay',
          'bursary.invoices.manage',
          'bursary.payments.initiate',
          'bursary.reconcile.manage',
          'bursary.refunds.manage'
        ]
      },
      sensitiveDataAccess: ['settlement_bank_references', 'scme_masked_payment_provider_metadata', 'payroll_financial_summaries', 'audit_reconciliations'],
      auditRequirements: ['Immutable consolidated double-entry ledger trail, SCME append-only credential lifecycle and runtime access audit trail, webhook verification logs, maker-checker approval logs, and settlement approval audit trail.']
    },
    provisioningRequirements: {
      templateId: 'school-finance-v1',
      templateVersion: '2.1.0',
      legacyCompatibilityIds: [
        'F20_FINANCE_LEGACY',
        'feat_bursary_billing',
        'bursary_psp_multi_split',
        'tpl_school_finance',
        'school-finance',
        'school_payment_provider_management',
        'feat_acct_fee_schedules',
        'feat_acct_payments_psp',
        'feat_acct_bursary_ledger',
        'feat_acct_payroll_expenses',
        'feat_acct_financial_analytics',
        'bursary_finance'
      ],
      requiresHumanApproval: false,
      humanApprovalReason: 'Feature installation is governed and automated once entitlement is satisfied; separate proprietor approval is enforced on financial settlement accounts, payout destination changes, expenses, payroll, disbursements, and live PSP multi-split disbursement rules.',
      apiEndpoints: [
        '/api/v1/school-finance/schools/:schoolId/fee-policies',
        '/api/v1/school-finance/schools/:schoolId/settlement-accounts',
        '/api/v1/school-finance/schools/:schoolId/payment-providers',
        '/api/v1/school-finance/schools/:schoolId/payment-providers/readiness',
        '/api/v1/school-finance-accounting/accounts',
        '/api/v1/school-finance-accounting/journals',
        '/api/v1/school-finance-accounting/expenses',
        '/api/v1/school-finance-accounting/payroll-runs',
        '/api/v1/school-finance-accounting/disbursements',
        '/api/v1/school-finance-accounting/statements',
        '/api/v1/school-finance-accounting/reconciliation/subledger',
        '/api/v1/school-finance/management/dashboard',
        '/api/v1/school-finance/student/me/summary',
        '/api/v1/school-finance/guardian/me/wards/finance',
        '/api/v1/bursary/invoices',
        '/api/v1/bursary/payments/initialize',
        '/api/v1/bursary/webhooks'
      ]
    },
    acceptanceTests: [
      'server/db/schoolFinancePolicies.test.ts',
      'server/db/schoolFinanceRoutes.test.ts',
      'server/db/schoolFinanceTemplate.test.ts',
      'server/db/schoolSettlementAccounts.test.ts',
      'server/schoolFinance/schoolFinanceAccounting.test.ts',
      'server/schoolFinance/f20ConsolidationAndSuites.test.ts',
      'server/bursary/bursaryMultiSplit.test.ts',
      'server/bursary/bursaryPaymentIntegrity.test.ts',
      'server/scme/schoolPaymentCredentialGovernance.test.ts',
      'server/schoolPaymentProvisioning/schoolInstancePaymentProvisioning.test.ts',
      'server/schoolPaymentRuntime/schoolPaymentRemediation.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/schoolFinance/schoolFinanceAccounting.test.ts', 'server/schoolFinance/f20ConsolidationAndSuites.test.ts', 'server/bursary/bursaryMultiSplit.test.ts'], 'Consolidated canonical F11 fee policies, unified GL accounting, bursary invoicing/splits, and 4-suite APIs implemented.'),
      configurationSchema: evidence(true, ['src/data/remediatedFeatureTemplates.ts'], 'Strict F11 school-finance-v1@2.1.0 validator rejecting raw bank/PSP secrets and retired alias activation.'),
      databaseMigration: evidence(true, ['src/db/migrations/020_school_finance_schema.sql', 'src/db/migrations/029_school_finance_fee_policies.sql', 'src/db/migrations/045_bursary_psp_multi_split.sql', 'src/db/migrations/049_payment_connectivity_and_school_finance_accounting.sql', 'src/db/migrations/109_school_payment_provider_runtime_and_feature_governance.sql', 'src/db/migrations/113_f20_school_finance_consolidation_and_suite_rbac.sql', 'src/db/migrations/121_f20_school_legacy_data_migration_and_f11_finance_reconciliation.sql'], 'All canonical F11 school finance migrations reconciled.'),
      tenantIsolationTests: evidence(true, ['server/schoolFinance/schoolFinanceAccounting.test.ts', 'server/schoolFinance/f20ConsolidationAndSuites.test.ts', 'server/bursary/bursaryMultiSplit.test.ts'], 'Financial tenant, student-self, and verified guardian-ward isolation verified.'),
      iamIntegration: evidence(true, ['server/db/schoolFinanceRoutes.test.ts', 'server/schoolFinance/f20ConsolidationAndSuites.test.ts'], 'School Instance IAM finance roles and maker-checker SoD enforced.'),
      centralServiceIntegration: evidence(true, ['server/paymentConnectivity/paymentConnectivity.test.ts', 'server/schoolPaymentProvisioning/schoolInstancePaymentProvisioning.test.ts'], 'Integrated with SCME and SchoolInstancePaymentProvisioningService.'),
      provisioningTests: evidence(true, ['server/db/schoolFinanceTemplate.test.ts', 'server/features/provisioningReadiness.test.ts', 'server/schoolFinance/f20ConsolidationAndSuites.test.ts'], 'Provisioning, legacy alias migration, and governance gates verified.'),
      failureHandlingTests: evidence(true, ['server/bursary/bursaryMultiSplit.test.ts', 'server/schoolFinance/f20ConsolidationAndSuites.test.ts'], 'Missing PSP credentials and unverified runtime fail closed cleanly.'),
      securityTests: evidence(true, ['server/db/schoolSettlementAccounts.test.ts', 'server/schoolFinance/f20ConsolidationAndSuites.test.ts'], 'Webhook signature, IDOR prevention, SoD, and settlement controls verified.'),
      acceptanceTests: evidence(true, ['server/schoolFinance/schoolFinanceAccounting.test.ts', 'server/schoolFinance/f20ConsolidationAndSuites.test.ts', 'server/bursary/bursaryMultiSplit.test.ts'], 'All F11 finance acceptance suites passing.'),
      operationalReadiness: evidence(true, ['src/data/remediatedFeatureTemplates.ts'], 'Provisionable in controlled environments; live production approval requires formal human sign-off and live Cloud SQL/SCME verification.')
    },
    defaultConfiguration: {
      currency: 'NGN',
      enableDoubleEntryLedger: true,
      enableBursaryPspMultiSplit: false,
      requireDualApprovalForSettlementAccounts: true
    },
    validateConfiguration: makeStandardValidator('F11 — School Finance, Bursary and Accounting', (obj, errors) => {
      if (typeof obj.currency !== 'string' || !/^[A-Z]{3}$/.test(obj.currency)) {
        errors.push('currency must be a 3-letter ISO currency code (e.g. NGN, USD).');
      }
      if (obj.enableDoubleEntryLedger === false) {
        errors.push('enableDoubleEntryLedger must remain enabled.');
      }
    }),
    honestLimitations: [
      'Live online fee collection and bursary_psp_multi_split require school-provisioned SCME credentials and verified per-school payment runtime via SchoolInstancePaymentProvisioningService.',
      'Formal human production_approved governance sign-off and live Cloud SQL / Cloud Run verification remain required before live school production activation.',
      'Curriculum Server platform billing (billing.*) and Google Cloud billing remain strictly separate from school finance operations.'
    ]
  },

  // F12 — Parent & Guardian Engagement
  {
    code: 'F12',
    canonicalId: 'parent_guardian_engagement',
    kind: 'school_feature',
    name: 'Parent & Guardian Engagement',
    owner: 'Family & Guardian Experience Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    responsibility:
      'Owns parent portal, ward monitoring, academic progress visibility, school notices, parent-teacher interaction, and parent communication preferences. Consumes F2 (Student & Guardian Management), F0 (School Instance IAM), and F13 (School Communications) without duplicating student records or parent authentication.',
    capabilities: [
      'parent_portal',
      'ward_monitoring',
      'academic_progress_visibility',
      'school_notices',
      'parent_teacher_interaction',
      'parent_communication_preferences'
    ],
    optionalCapabilities: [],
    version: '1.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'student_guardian_management', 'school_communications'],
    optionalDependencies: ['academic_records_reporting', 'attendance_punctuality', 'school_finance'],
    incompatibleWith: [],
    centralServiceDependencies: [],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'production.parent_portal_preferences',
        'production.parent_teacher_messages',
        'production.guardian_notice_receipts'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('parent_guardian_engagement'),
      storageInfrastructure: 'none',
      storageQuotaEnforced: false,
      documentIsolationRules: [
        'Parent portal reads authorized ward summaries via F2 & F10 contracts; never duplicates student master records.'
      ]
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['parent', 'guardian', 'teacher', 'school_administrator'],
      requiredPermissions: [
        'parent_portal.wards.read',
        'parent_portal.progress.read',
        'parent_portal.notices.read',
        'parent_portal.messages.send',
        'parent_portal.preferences.manage'
      ],
      accessControlBoundaries: [
        'Parent/guardian access strictly restricted to active authorized wards verified via F0 + F2.',
        'Zero duplicate parent authentication implementation.'
      ],
      administrativeOperations: ['configure_parent_portal_visibility', 'moderate_parent_teacher_threads'],
      readWritePermissions: {
        read: ['parent_portal.wards.read', 'parent_portal.progress.read', 'parent_portal.notices.read'],
        write: ['parent_portal.messages.send', 'parent_portal.preferences.manage']
      },
      sensitiveDataAccess: ['ward_academic_progress', 'ward_attendance_alerts'],
      auditRequirements: ['Audit ward portal views and parent-teacher communications.']
    },
    provisioningRequirements: {
      templateId: 'parent-guardian-engagement',
      templateVersion: '1.0.0',
      legacyCompatibilityIds: ['parent_portal_engagement'],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/parent-portal/wards',
        '/api/v1/parent-portal/progress',
        '/api/v1/parent-portal/notices',
        '/api/v1/parent-portal/preferences'
      ]
    },
    acceptanceTests: [
      'server/parentWard/parentWardSecurity.test.ts',
      'server/messaging/communicationEngine.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/parentWard/parentWardSecurity.test.ts', 'server/messaging/communicationEngine.test.ts'], 'Guardian ward portal and communication preferences implemented.'),
      configurationSchema: evidence(true, ['src/data/canonicalSchoolFeatureCatalog.ts'], 'Parent portal visibility validator.'),
      databaseMigration: evidence(true, ['src/db/migrations/040_central_messaging_and_auth_gateway.sql', 'src/db/migrations/046_parent_ward_security_hub.sql'], 'Migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/parentWard/parentWardSecurity.test.ts'], 'Ward and tenant isolation verified.'),
      iamIntegration: evidence(true, ['server/parentWard/parentWardSecurity.test.ts'], 'Consumes School Instance IAM strictly.'),
      centralServiceIntegration: evidence(true, ['server/messaging/cmagRoutesAndSecurity.test.ts'], 'Consumes F13 -> CMAG.'),
      provisioningTests: evidence(true, ['server/features/featureLifecycle.test.ts'], 'Provisioning lifecycle verified.'),
      failureHandlingTests: evidence(true, ['server/parentWard/parentWardSecurity.test.ts'], 'Revoked guardian access denied immediately.'),
      securityTests: evidence(true, ['server/parentWard/parentWardSecurity.test.ts'], 'Cross-ward read attempts blocked.'),
      acceptanceTests: evidence(true, ['server/parentWard/parentWardSecurity.test.ts'], 'Acceptance tests passing.'),
      operationalReadiness: evidence(true, ['server/parentWard/parentWardSecurity.test.ts'], 'Production ready.')
    },
    defaultConfiguration: {
      allowParentTeacherMessaging: true,
      showPublishedReportCards: true,
      showAttendanceSummaries: true
    },
    validateConfiguration: makeStandardValidator('Parent & Guardian Engagement', (obj, errors) => {
      if (typeof obj.allowParentTeacherMessaging !== 'boolean') {
        errors.push('allowParentTeacherMessaging must be a boolean.');
      }
    }),
    honestLimitations: [
      'Outbound SMS/WhatsApp notices rely on F13 (school_communications) and configured CMAG provider credentials.'
    ]
  },

  // F13 — School Communications & Notifications
  {
    code: 'F13',
    canonicalId: 'school_communications',
    kind: 'school_feature',
    name: 'School Communications & Notifications',
    owner: 'School Communications Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    responsibility:
      'Owns school-facing SMS, WhatsApp, and Email notifications, school announcements, notification templates, delivery tracking, communication preferences, and school-configured messaging workflows. Strictly consumes CMAG (central_messaging) and never creates a duplicate messaging gateway.',
    capabilities: [
      'sms_notifications',
      'whatsapp_notifications',
      'email_notifications',
      'school_announcements',
      'notification_templates',
      'delivery_tracking',
      'communication_preferences',
      'school_messaging_workflows'
    ],
    optionalCapabilities: [],
    version: '2.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: ['student_guardian_management'],
    incompatibleWith: [],
    centralServiceDependencies: [
      {
        serviceId: 'central_messaging',
        mode: 'mandatory',
        degradedBehaviorWhenUnavailable: 'Outbound external SMS/WhatsApp/Email dispatch queues or fails closed while in-app school announcements remain accessible.'
      }
    ],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'production.school_announcements',
        'production.school_notification_templates',
        'production.school_notification_preferences',
        'production.notification_deliveries'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('school_communications'),
      storageInfrastructure: 'none',
      storageQuotaEnforced: false,
      documentIsolationRules: ['Announcements, recipient lists, templates, and delivery receipts are strictly tenant-scoped.']
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['principal', 'school_administrator', 'communications_officer', 'teacher'],
      requiredPermissions: [
        'communications.announcements.manage',
        'communications.broadcast.send',
        'communications.templates.manage',
        'communications.deliveries.read'
      ],
      accessControlBoundaries: [
        'All external dispatches invoke CMAG with verified tenant entitlement; no direct provider keys in school feature config.'
      ],
      administrativeOperations: ['send_school_broadcast', 'manage_templates', 'review_delivery_reports'],
      readWritePermissions: {
        read: ['communications.deliveries.read'],
        write: ['communications.announcements.manage', 'communications.broadcast.send', 'communications.templates.manage']
      },
      sensitiveDataAccess: ['guardian_phone_and_email_lists'],
      auditRequirements: ['Log broadcast initiator, recipient counts, channel, template version, and CMAG delivery receipts.']
    },
    provisioningRequirements: {
      templateId: 'school-communications-notifications',
      templateVersion: '2.0.0',
      legacyCompatibilityIds: ['whatsapp_sms_broadcast'],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/communications/announcements',
        '/api/v1/communications/broadcast',
        '/api/v1/communications/templates',
        '/api/v1/communications/deliveries'
      ]
    },
    acceptanceTests: [
      'server/messaging/communicationEngine.test.ts',
      'server/messaging/deliveryEngine.test.ts',
      'server/messaging/cmagRoutesAndSecurity.test.ts',
      'server/notifications/notificationService.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/messaging/communicationEngine.test.ts', 'server/notifications/notificationService.test.ts'], 'School announcements, templates, and CMAG dispatch implemented.'),
      configurationSchema: evidence(true, ['src/data/canonicalSchoolFeatureCatalog.ts'], 'Channel & sender policy validator.'),
      databaseMigration: evidence(true, ['src/db/migrations/027_notification_delivery.sql', 'src/db/migrations/040_central_messaging_and_auth_gateway.sql'], 'Migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/messaging/cmagRoutesAndSecurity.test.ts'], 'Tenant-scoped templates and receipts verified.'),
      iamIntegration: evidence(true, ['server/messaging/cmagRoutesAndSecurity.test.ts'], 'School Instance IAM permissions enforced.'),
      centralServiceIntegration: evidence(true, ['server/messaging/deliveryEngine.test.ts', 'server/messaging/providers.test.ts'], 'Strictly consumes CMAG (central_messaging).'),
      provisioningTests: evidence(true, ['server/messaging/communicationEngine.test.ts'], 'Provisioning validated.'),
      failureHandlingTests: evidence(true, ['server/messaging/deliveryEngine.test.ts'], 'Outbox retries and fail-closed provider handling tested.'),
      securityTests: evidence(true, ['server/messaging/cmagRoutesAndSecurity.test.ts'], 'Webhook & tenant isolation verified.'),
      acceptanceTests: evidence(true, ['server/messaging/communicationEngine.test.ts', 'server/messaging/cmagRoutesAndSecurity.test.ts'], 'All messaging suites passing.'),
      operationalReadiness: evidence(true, ['server/messaging/providers.test.ts'], 'Production ready; live external SMS/WhatsApp/Email requires CMAG provider credentials.')
    },
    defaultConfiguration: {
      enabledChannels: ['in_app', 'email', 'sms', 'whatsapp'],
      requireApprovalForSchoolWideBroadcast: true,
      maxDailyBroadcasts: 50
    },
    validateConfiguration: makeStandardValidator('School Communications', (obj, errors) => {
      const channels = Array.isArray(obj.enabledChannels) ? obj.enabledChannels : [];
      if (channels.length === 0) errors.push('enabledChannels must contain at least one channel.');
    }),
    honestLimitations: [
      'Live external SMS, WhatsApp, and Email delivery requires configured CMAG provider credentials (e.g. Termii/Meta/Resend/SMTP).'
    ]
  },

  // F14 — Gate Security & Guardian Pickup
  {
    code: 'F14',
    canonicalId: 'gate_security_pickup',
    kind: 'school_feature',
    name: 'Gate Security & Guardian Pickup',
    owner: 'Campus Security & Safeguarding Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    responsibility:
      'Consolidates gate security, visitor registration, guardian pickup authorization, pickup QR/pass scanner, authorized collection verification, and security incident records. Consumes F2 (Student & Guardian Management) and F0 (School Instance IAM) through authorized contracts.',
    capabilities: [
      'gate_security_checkpoint',
      'visitor_registration',
      'guardian_pickup_verification',
      'pickup_scanner',
      'authorized_collection_verification',
      'security_incident_records'
    ],
    optionalCapabilities: [],
    version: '1.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['school_communications'],
    incompatibleWith: [],
    centralServiceDependencies: [],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'production.campus_gate_logs',
        'production.campus_visitors',
        'production.guardian_pickup_passes',
        'production.campus_security_incidents'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('gate_security_pickup'),
      storageInfrastructure: 'central_storage_school_isolated',
      storageNamespacePattern: 'tenants/{tenantId}/gate-security/*',
      storageQuotaEnforced: true,
      documentIsolationRules: ['Visitor logs, pickup verification receipts, and incident reports are strictly school-local.']
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['security_officer', 'principal', 'school_administrator'],
      requiredPermissions: [
        'logistics.gate.read',
        'logistics.gate.checkin',
        'logistics.pickup.verify',
        'logistics.incidents.manage'
      ],
      accessControlBoundaries: [
        'Pickup verification validates against F2 guardian_ward_authorizations and F0 active session; idempotent pass consumption prevents replay.'
      ],
      administrativeOperations: ['issue_emergency_pickup_override', 'close_security_incident'],
      readWritePermissions: {
        read: ['logistics.gate.read'],
        write: ['logistics.gate.checkin', 'logistics.pickup.verify', 'logistics.incidents.manage']
      },
      sensitiveDataAccess: ['guardian_pickup_tokens', 'security_incident_reports'],
      auditRequirements: ['Idempotent audit log of every visitor entry/exit, pickup scan, denial, and security incident.']
    },
    provisioningRequirements: {
      templateId: 'logistics-gate-security',
      templateVersion: '1.0.0',
      legacyCompatibilityIds: ['feat_logistics_gate_security'],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/logistics/gate/visitors',
        '/api/v1/logistics/gate/pickup-verify',
        '/api/v1/logistics/gate/incidents'
      ]
    },
    acceptanceTests: [
      'server/logistics/independentLogistics.test.ts',
      'server/logistics/logisticsRepository.test.ts',
      'server/logistics/logisticsRoutes.test.ts',
      'server/features/provisioningReadiness.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/logistics/independentLogistics.test.ts', 'server/logistics/logisticsRoutes.test.ts'], 'Independent gate security & pickup verification implemented.'),
      configurationSchema: evidence(true, ['src/data/remediatedFeatureTemplates.ts'], 'Gate security template validated.'),
      databaseMigration: evidence(true, ['src/db/migrations/011_campus_logistics_foundation.sql', 'src/db/migrations/012_logistics_capacity_and_gate_idempotency.sql', 'src/db/migrations/038_logistics_complete_workflows.sql'], 'Migrations verified.'),
      tenantIsolationTests: evidence(true, ['server/logistics/independentLogistics.test.ts', 'server/logistics/logisticsRepository.test.ts'], 'Tenant isolation verified.'),
      iamIntegration: evidence(true, ['server/logistics/logisticsRoutes.test.ts'], 'Consumes School Instance IAM.'),
      centralServiceIntegration: evidence(true, ['server/logistics/independentLogistics.test.ts'], 'No mandatory central service dependency.'),
      provisioningTests: evidence(true, ['server/features/provisioningReadiness.test.ts'], 'Independently provisionable verified.'),
      failureHandlingTests: evidence(true, ['server/logistics/logisticsRepository.test.ts'], 'Gate idempotency and revoked pass rejection verified.'),
      securityTests: evidence(true, ['server/logistics/logisticsRoutes.test.ts'], 'Unauthorized pickup denied.'),
      acceptanceTests: evidence(true, ['server/logistics/independentLogistics.test.ts'], 'Acceptance suite passing.'),
      operationalReadiness: evidence(true, ['src/data/remediatedFeatureTemplates.ts'], 'Production ready.')
    },
    defaultConfiguration: {
      requireQrOrOtpForGuardianPickup: true,
      enforceIdempotentGateScans: true,
      notifyGuardianOnPickup: false
    },
    validateConfiguration: makeStandardValidator('Gate Security & Guardian Pickup', (obj, errors) => {
      if (obj.enforceIdempotentGateScans === false) {
        errors.push('enforceIdempotentGateScans must remain true.');
      }
    }),
    honestLimitations: [
      'Optional SMS/WhatsApp pickup alerts depend on F13 (school_communications) and CMAG credentials.'
    ]
  },

  // F15 — Campus Logistics (Unified Canonical Parent Feature with 4 Independent Child Capabilities)
  {
    code: 'F15',
    canonicalId: 'campus_logistics',
    kind: 'school_feature',
    name: 'Campus Logistics',
    owner: 'Campus Logistics & Residential Operations Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    responsibility:
      'Single canonical F15 parent feature governing independently selectable, independently configurable, independently entitled, and independently readiness-evaluable campus logistics child capabilities: Digital Library (digital_library), Boarding & Hostel (boarding_hostel), School Transport (school_transport), and readiness-gated Central Vehicle Tracking Integration (central_vehicle_tracking_integration). Selecting F15 alone NEVER auto-activates unselected child capabilities.',
    capabilities: [
      'campus_logistics_capability_orchestration',
      'digital_library_capability_host',
      'boarding_hostel_capability_host',
      'school_transport_capability_host',
      'central_vehicle_tracking_readiness_gate'
    ],
    optionalCapabilities: [
      {
        capabilityId: 'digital_library',
        name: 'Digital Library & Learning Resources',
        description: 'School resource catalogue, digital books, borrowing workflows, and tenant-isolated storage.',
        defaultEnabled: false,
        requiresExternalCredentials: false,
        requiredCentralServices: ['central_storage'],
        honestReadinessNote: 'Provisionable independently; requires central_storage entitlement when selected.'
      },
      {
        capabilityId: 'boarding_hostel',
        name: 'Boarding & Hostel Management',
        description: 'Hostel buildings, rooms, bed capacity guards, roll calls, and exeat authorizations.',
        defaultEnabled: false,
        requiresExternalCredentials: false,
        requiredCentralServices: [],
        honestReadinessNote: 'Provisionable independently with zero mandatory central storage or vehicle tracking dependencies.'
      },
      {
        capabilityId: 'school_transport',
        name: 'School Transport & Fleet Management',
        description: 'School buses, routes, stops, student transport rosters, and transport incident records.',
        defaultEnabled: false,
        requiresExternalCredentials: false,
        requiredCentralServices: [],
        honestReadinessNote: 'Route/fleet operations are provisionable independently in degraded_route_management_only mode while live GPS remains deferred.'
      },
      {
        capabilityId: 'central_vehicle_tracking_integration',
        name: 'Central Vehicle Tracking & Live GPS Telemetry Integration',
        description: 'Live GPS ingestion and real-time fleet tracking via central_vehicle_tracking.',
        defaultEnabled: false,
        requiresExternalCredentials: true,
        requiredCentralServices: ['central_vehicle_tracking'],
        honestReadinessNote:
          'BLOCKED/DEFERRED: central_vehicle_tracking is planned_deferred. Disabled by default and fails closed if selected until central telemetry reaches operational readiness.'
      }
    ],
    childCapabilities: CAMPUS_LOGISTICS_CHILD_CAPABILITIES,
    version: '2.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    optionalDependencies: ['school_communications'],
    incompatibleWith: [],
    centralServiceDependencies: [],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'production.library_resources',
        'production.library_categories',
        'production.library_borrowing_records',
        'production.library_access_logs',
        'production.hostels',
        'production.hostel_rooms',
        'production.hostel_beds',
        'production.hostel_allocations',
        'production.hostel_roll_calls',
        'production.transport_vehicles',
        'production.transport_routes',
        'production.transport_stops',
        'production.student_transport_assignments',
        'production.transport_trips',
        'production.transport_incidents'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('campus_logistics'),
      storageInfrastructure: 'none',
      storageQuotaEnforced: false,
      documentIsolationRules: [
        'Every Campus Logistics child capability keeps school operational records strictly tenant-isolated under Forced RLS.',
        'Central Storage (tenants/{tenantId}/digital-library/*) is required ONLY when the digital_library child capability is explicitly enabled.',
        'Central Vehicle Tracking telemetry remains platform-owned and readiness-gated under central_vehicle_tracking_integration.'
      ]
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['librarian', 'housemaster', 'matron', 'transport_manager', 'driver_attendant', 'principal', 'school_administrator'],
      requiredPermissions: [
        'logistics.config.read',
        'logistics.config.manage',
        'library.catalogue.read',
        'library.resources.manage',
        'library.borrowing.manage',
        'library.access.download',
        'boarding.hostels.read',
        'boarding.hostels.manage',
        'boarding.allocations.manage',
        'boarding.rollcall.record',
        'transport.fleet.read',
        'transport.fleet.manage',
        'transport.routes.manage',
        'transport.assignments.manage',
        'transport.incidents.manage'
      ],
      accessControlBoundaries: [
        'All F15 child capabilities delegate authentication and RBAC strictly to F0 (school_instance_iam).',
        'Parent entitlement for campus_logistics does NOT automatically activate any child capability; each child capability is authorized independently.'
      ],
      administrativeOperations: [
        'configure_campus_logistics_capabilities',
        'publish_library_resource',
        'allocate_or_transfer_bed',
        'manage_vehicles_and_routes'
      ],
      readWritePermissions: {
        read: ['logistics.config.read', 'library.catalogue.read', 'boarding.hostels.read', 'transport.fleet.read'],
        write: [
          'logistics.config.manage',
          'library.resources.manage',
          'library.borrowing.manage',
          'boarding.hostels.manage',
          'boarding.allocations.manage',
          'transport.fleet.manage',
          'transport.routes.manage',
          'transport.assignments.manage'
        ]
      },
      sensitiveDataAccess: ['licensed_school_ebooks', 'student_boarding_welfare_notes', 'student_pickup_stop_addresses'],
      auditRequirements: ['Audit child capability enablement, library loans, bed allocations, exeat approvals, and transport incidents per tenant.']
    },
    provisioningRequirements: {
      templateId: 'tpl_campus_logistics',
      templateVersion: '2.0.0',
      legacyCompatibilityIds: [
        'feat_campus_logistics',
        'digital_library',
        'boarding_hostel',
        'school_transport',
        'feat_logistics_elibrary',
        'feat_logistics_boarding_house',
        'feat_logistics_transportation',
        'feat_gps_telemetry'
      ],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/logistics/config',
        '/api/v1/logistics/library/resources',
        '/api/v1/logistics/library/borrowings',
        '/api/v1/logistics/library/download',
        '/api/v1/logistics/boarding/hostels',
        '/api/v1/logistics/boarding/allocations',
        '/api/v1/logistics/boarding/roll-calls',
        '/api/v1/logistics/transport/vehicles',
        '/api/v1/logistics/transport/routes',
        '/api/v1/logistics/transport/assignments',
        '/api/v1/logistics/transport/incidents'
      ]
    },
    acceptanceTests: [
      'server/logistics/independentLogistics.test.ts',
      'server/logistics/logisticsLibraryStorageService.test.ts',
      'server/logistics/logisticsRepository.test.ts',
      'server/logistics/traccarGpsAdapter.test.ts',
      'server/features/provisioningReadiness.test.ts'
    ],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/logistics/independentLogistics.test.ts', 'server/logistics/logisticsLibraryStorageService.test.ts', 'server/logistics/traccarGpsAdapter.test.ts'], 'Unified F15 Campus Logistics parent and independently configurable child capabilities implemented.'),
      configurationSchema: evidence(true, ['src/data/canonicalSchoolFeatureCatalog.ts', 'src/data/remediatedFeatureTemplates.ts'], 'Parent and per-child validators enforce secret-free, independent configuration.'),
      databaseMigration: evidence(true, ['src/db/migrations/011_campus_logistics_foundation.sql', 'src/db/migrations/038_logistics_complete_workflows.sql'], 'Base logistics migrations verified on disk; child migrations applied per selected capability.'),
      tenantIsolationTests: evidence(true, ['server/logistics/independentLogistics.test.ts', 'server/logistics/logisticsLibraryStorageService.test.ts'], 'Tenant isolation verified across all logistics child domains.'),
      iamIntegration: evidence(true, ['server/logistics/logisticsRoutes.test.ts'], 'Consumes F0 School Instance IAM.'),
      centralServiceIntegration: evidence(true, ['server/storage/centralStorage.test.ts', 'server/sharedServices/registry.test.ts'], 'Child capabilities consume central_storage (digital_library) and gate deferred central_vehicle_tracking cleanly.'),
      provisioningTests: evidence(true, ['server/features/provisioningReadiness.test.ts', 'server/cfipre/cfipreAcceptance.test.ts'], 'Independent child capability provisioning verified.'),
      failureHandlingTests: evidence(true, ['server/logistics/logisticsRepository.test.ts', 'server/logistics/traccarGpsAdapter.test.ts'], 'Capacity, storage, and deferred telemetry fail-closed paths tested.'),
      securityTests: evidence(true, ['server/logistics/logisticsRoutes.test.ts', 'server/logistics/logisticsLibraryStorageService.test.ts'], 'Role guards, checksum, and tenant scoping verified.'),
      acceptanceTests: evidence(true, ['server/logistics/independentLogistics.test.ts'], 'Campus Logistics acceptance tests passing.'),
      operationalReadiness: evidence(true, ['src/data/remediatedFeatureTemplates.ts'], 'Parent F15 and digital_library, boarding_hostel, school_transport child capabilities production-ready; central_vehicle_tracking_integration honestly readiness-gated.')
    },
    defaultConfiguration: {
      enabledChildCapabilities: [],
      requireExplicitChildActivation: true
    },
    validateConfiguration: makeStandardValidator('Campus Logistics (F15)', (obj, errors) => {
      if (obj.enabledChildCapabilities !== undefined) {
        if (!Array.isArray(obj.enabledChildCapabilities)) {
          errors.push('enabledChildCapabilities must be an array of Campus Logistics child capability IDs.');
        } else {
          for (const cap of obj.enabledChildCapabilities) {
            if (!isCampusLogisticsCapabilityId(String(cap))) {
              errors.push(`Unsupported Campus Logistics child capability '${String(cap)}'.`);
            }
          }
        }
      }
    }),
    honestLimitations: [
      'Selecting F15 (campus_logistics) alone does NOT automatically enable digital_library, boarding_hostel, school_transport, or central_vehicle_tracking_integration.',
      'central_vehicle_tracking_integration is disabled by default and blocks until central_vehicle_tracking exits planned_deferred.'
    ]
  },

  // F20 — School Legacy Data Migration & Historical Records Onboarding Engine (SLDM-HROE)
  {
    code: 'F20',
    canonicalId: 'school_legacy_data_migration',
    kind: 'school_feature',
    name: 'F20 — School Legacy Data Migration & Historical Records Onboarding Engine (SLDM-HROE)',
    owner: 'School Data Onboarding & Archival Integrity Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    responsibility:
      'Independently provisionable school-local legacy data migration and historical records onboarding engine (SLDM-HROE). Supports multiformat upload (JPG/JPEG/PNG/PDF/XLSX/XLS/CSV/JSON/DOCX/TXT/SQL), Vertex AI-assisted advisory OCR/structured extraction via Central AI Gateway, school-level reusable field mapping & normalisation, formal 7-state validation & duplicate reconciliation, historical-vs-operational separation, Principal/Proprietor approval gates with strict ICT separation of duties, idempotent bounded-batch import into canonical F1/F2/F3/F4/F10/F11 tables, and immutable source-to-destination traceability.',
    capabilities: [
      'multiformat_legacy_document_upload',
      'malware_and_magic_byte_inspection',
      'vertex_ai_advisory_ocr_extraction',
      'structured_spreadsheet_and_sql_parsing',
      'legacy_header_alias_and_mapping_profiles',
      'formal_validation_and_duplicate_reconciliation',
      'historical_vs_operational_data_separation',
      'principal_proprietor_approval_workflow',
      'idempotent_bounded_batch_import',
      'source_to_destination_provenance_traceability',
      'immutable_migration_audit_ledger'
    ],
    optionalCapabilities: [
      {
        capabilityId: 'vertex_ai_multimodal_extraction',
        name: 'Vertex AI Multimodal OCR & Scanned Document Extraction',
        description:
          'Extracts structured records, tables, and handwritten register fields from JPG, JPEG, PNG, and PDF scans via the Central AI Gateway into advisory staging tables (never auto-approves or writes directly to production).',
        defaultEnabled: true,
        requiresExternalCredentials: true,
        requiredCentralServices: ['central_ai_gateway'],
        honestReadinessNote:
          'Live Vertex AI multimodal extraction requires configured GCP Vertex AI service-account impersonation or Central AI Gateway credentials; structured CSV/JSON/XLSX/XLS/DOCX/TXT/SQL parsers remain operational without external AI credentials.'
      }
    ],
    version: '1.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: [
      'student_guardian_management',
      'cf_hr',
      'attendance_punctuality',
      'academic_records_reporting',
      'school_finance'
    ],
    incompatibleWith: [],
    centralServiceDependencies: [
      {
        serviceId: 'central_ai_gateway',
        mode: 'conditional',
        condition: 'Required for Vertex AI multimodal OCR/table/handwriting extraction from JPG, JPEG, PNG, and PDF scans.',
        degradedBehaviorWhenUnavailable:
          'Structured parsers (CSV, JSON, XLSX, XLS, DOCX, TXT, SQL), staging review, mapping, validation, approval, and idempotent import remain fully operational while image/PDF AI extraction fails closed cleanly.'
      },
      {
        serviceId: 'central_storage',
        mode: 'optional',
        condition: 'Optional school-isolated archival storage for immutable uploaded legacy evidence files.',
        degradedBehaviorWhenUnavailable:
          'School-local immutable evidence storage adapter retains SHA-256 verified files under tenant isolation.'
      }
    ],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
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
      requiredMigrations: getCanonicalMigrationsForFeature('school_legacy_data_migration'),
      storageInfrastructure: 'central_storage_school_isolated',
      storageNamespacePattern: 'tenants/{tenantId}/legacy-migration/*',
      storageQuotaEnforced: true,
      documentIsolationRules: [
        'Every migration project, source file, extracted staging row, mapping profile, approval, record link, and audit log is strictly school-local with Forced RLS.',
        'Mapping profiles are never shared across schools (shared_across_schools = false).',
        'Control-plane / super_admin identities are strictly prohibited from accessing school-owned migration records.',
        'Historical former students, former staff, past exam scores, past attendance, and past balances remain explicitly marked historical and never masquerade as active operational records.'
      ]
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: [
        'proprietor',
        'principal',
        'tenant_admin',
        'school_admin',
        'ict_system_administrator',
        'ict_administrator',
        'ict_technician',
        'academic_administrator',
        'examination_officer',
        'bursar',
        'school_bursar',
        'hr_administrator',
        'migration_auditor'
      ],
      requiredPermissions: [
        'legacy_migration.read',
        'legacy_migration.project.create',
        'legacy_migration.upload',
        'legacy_migration.extract',
        'legacy_migration.mapping.manage',
        'legacy_migration.validation.manage',
        'legacy_migration.preview',
        'legacy_migration.submit',
        'legacy_migration.approve',
        'legacy_migration.execute',
        'legacy_migration.audit.read',
        'legacy_migration.sources.manage'
      ],
      accessControlBoundaries: [
        'Strict Principal/Proprietor vs ICT Administrator separation of duties: ICT staff can upload, extract, map, validate, preview, and submit, but can NEVER approve or execute final production imports.',
        'Domain-level confidentiality enforced: ICT cannot access confidential HR, medical, or restricted finance migration domains without holding explicit domain permissions (hr.confidential.read, students.medical.read, school_finance.accounting.read).',
        'Vertex AI extraction output is strictly advisory into staging and never bypasses validation or human approval.'
      ],
      administrativeOperations: [
        'create_migration_project',
        'upload_legacy_source_document',
        'run_extraction_job',
        'manage_mapping_profile',
        'reconcile_duplicates',
        'approve_migration_batch',
        'execute_idempotent_import'
      ],
      readWritePermissions: {
        read: ['legacy_migration.read', 'legacy_migration.preview', 'legacy_migration.audit.read'],
        write: [
          'legacy_migration.project.create',
          'legacy_migration.upload',
          'legacy_migration.extract',
          'legacy_migration.mapping.manage',
          'legacy_migration.validation.manage',
          'legacy_migration.submit',
          'legacy_migration.approve',
          'legacy_migration.execute',
          'legacy_migration.sources.manage'
        ]
      },
      sensitiveDataAccess: [
        'legacy_student_medical_records',
        'legacy_hr_confidential_files',
        'legacy_financial_ledgers_and_receipts',
        'immutable_source_evidence_scans'
      ],
      auditRequirements: [
        'Append-only immutable audit log recording every project creation, file upload, quarantine/rejection, extraction run, mapping edit, manual correction, approval, batch import, partial failure, and source download.'
      ]
    },
    provisioningRequirements: {
      templateId: 'school-legacy-data-migration-v1',
      templateVersion: '1.0.0',
      legacyCompatibilityIds: ['sldm_hroe', 'legacy_data_migration'],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/legacy-migration/projects',
        '/api/v1/legacy-migration/projects/:projectId/sources',
        '/api/v1/legacy-migration/projects/:projectId/extract',
        '/api/v1/legacy-migration/projects/:projectId/records',
        '/api/v1/legacy-migration/projects/:projectId/mapping-profiles',
        '/api/v1/legacy-migration/projects/:projectId/validate',
        '/api/v1/legacy-migration/projects/:projectId/preview',
        '/api/v1/legacy-migration/projects/:projectId/submit',
        '/api/v1/legacy-migration/projects/:projectId/approve',
        '/api/v1/legacy-migration/projects/:projectId/execute',
        '/api/v1/legacy-migration/projects/:projectId/reconciliation',
        '/api/v1/legacy-migration/projects/:projectId/audit'
      ]
    },
    acceptanceTests: ['server/legacyMigration/f20LegacyMigrationComprehensive.test.ts'],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/legacyMigration/legacyMigrationService.ts', 'server/legacyMigration/vertexAiExtractionService.ts', 'server/legacyMigration/fieldMappingAndValidationEngine.ts', 'server/legacyMigration/domainMigrationAdapters.ts'], 'Complete 20-domain F20 SLDM-HROE staging, extraction, mapping, validation, approval, and idempotent import engine implemented.'),
      configurationSchema: evidence(true, ['src/data/legacyDataMigrationFeatureTemplate.ts'], 'Strict F20 configuration validator rejecting embedded secrets and unsafe overrides.'),
      databaseMigration: evidence(true, ['src/db/migrations/121_f20_school_legacy_data_migration_and_f11_finance_reconciliation.sql'], 'Migration 121 with 11 Forced-RLS tables, immutability triggers, RBAC seeds, and F11 finance reconciliation.'),
      tenantIsolationTests: evidence(true, ['server/legacyMigration/f20LegacyMigrationComprehensive.test.ts'], 'Cross-tenant, cross-school, and control-plane denial verified.'),
      iamIntegration: evidence(true, ['server/authorization/permissions.ts', 'server/legacyMigration/f20LegacyMigrationComprehensive.test.ts'], '12 legacy_migration.* permissions and Principal vs ICT separation of duties verified.'),
      centralServiceIntegration: evidence(true, ['server/ai/capabilityRegistry.ts', 'server/legacyMigration/vertexAiExtractionService.ts'], 'Provider-abstracted Vertex AI extraction registered under LEGACY_DATA_EXTRACTION capability.'),
      provisioningTests: evidence(true, ['server/legacyMigration/f20LegacyMigrationComprehensive.test.ts'], 'Independent provisioning, dependency resolution, entitlement enforcement, disablement, and F11/F20 reconciliation verified.'),
      failureHandlingTests: evidence(true, ['server/legacyMigration/f20LegacyMigrationComprehensive.test.ts'], 'Malicious upload quarantine, AI extraction retry/failure handling, and partial-import recovery verified.'),
      securityTests: evidence(true, ['server/legacyMigration/f20LegacyMigrationComprehensive.test.ts'], 'Magic-byte, EICAR/PDF-JS malware, prompt-injection sanitization, SoD, and confidentiality boundaries verified.'),
      acceptanceTests: evidence(true, ['server/legacyMigration/f20LegacyMigrationComprehensive.test.ts'], 'Comprehensive F20 acceptance suite passing.'),
      operationalReadiness: evidence(true, ['src/data/legacyDataMigrationFeatureTemplate.ts'], 'Provisionable in controlled environments; formal human production_approved sign-off, live Cloud SQL migration 121 execution, ClamAV daemon, and live Vertex AI IAM commissioning remain required before live production activation.')
    },
    defaultConfiguration: { ...DEFAULT_SCHOOL_LEGACY_MIGRATION_SETTINGS },
    validateConfiguration: (input: unknown) => {
      const res = validateSchoolLegacyMigrationSettings(input);
      return {
        valid: res.valid,
        errors: res.errors,
        ...(res.settings ? { sanitizedSettings: res.settings as unknown as Record<string, unknown> } : {})
      };
    },
    honestLimitations: [
      'Live Vertex AI multimodal extraction requires configured GCP Vertex AI service-account impersonation and Central AI Gateway credentials.',
      'Production malware scanning requires an active ClamAV daemon endpoint (`CLAMAV_SCAN_ENDPOINT`) for fail-closed external binary verification in addition to built-in EICAR, magic-byte, PE/ELF/Mach-O, PDF JS, and OOXML macro detection.',
      'Formal human production_approved governance sign-off and live Cloud SQL migration 121 verification remain required before live school production activation.'
    ]
  },

  // F21 — Staff Salaries, Allowances & Payments Management
  {
    code: 'F21',
    canonicalId: 'staff_payroll_management',
    kind: 'school_feature',
    name: 'F21 — Staff Salaries, Allowances & Payments Management',
    owner: 'School Payroll & Staff Compensation Domain',
    owningApplicationId: 'app_curriculum_flow',
    supportedApplications: ['app_curriculum_flow'],
    responsibility:
      'Independently provisionable school-instance staff payroll, salary grades, allowances, configurable PAYE/pension deductions, multi-mode authorization governance (Modes A/B/C), real school-provisioned PSP disbursements, idempotent F11 general-ledger integration, and self-only employee payslips. Consumes F3 HR employee master, existing school PSP infrastructure (SCME/runtime), and canonical F11 School Finance without duplicating any of them.',
    capabilities: [
      'staff_payroll_registry',
      'salary_grades_and_history',
      'allowances_and_additional_earnings',
      'statutory_and_voluntary_deductions',
      'payroll_calculation_and_workflow',
      'multi_mode_payroll_governance',
      'school_psp_salary_disbursement',
      'f11_payroll_accounting_integration',
      'employee_self_service_payslips'
    ],
    optionalCapabilities: [],
    version: '1.0.0',
    declaredLifecycleStage: 'provisionable',
    publishedFlag: true,
    provisionableFlag: true,
    dependencies: ['school_instance_iam', 'school_administration'],
    optionalDependencies: ['cf_hr', 'school_finance', 'school_communications'],
    incompatibleWith: [],
    centralServiceDependencies: [
      {
        serviceId: 'central_payment_connectivity',
        mode: 'conditional',
        condition:
          'Required only when executing live electronic salary disbursements through school-provisioned PSPs via existing SCME/runtime infrastructure.',
        degradedBehaviorWhenUnavailable:
          'Payroll preparation, calculation, approval, finalization, payslips, and F20 accrual accounting remain operational; live electronic PSP disbursement fails closed until an eligible school PSP is active.'
      }
    ],
    dataBoundary: {
      dataOwnership: 'school_local',
      crossTenantIsolation: 'forced_rls_tenant_scoped',
      sharedCrossSchoolPoolProhibited: true,
      databaseTables: [
        'school_payroll.governance_configs',
        'school_payroll.salary_grades',
        'school_payroll.employee_profiles',
        'school_payroll.salary_history',
        'school_payroll.allowance_categories',
        'school_payroll.employee_allowances',
        'school_payroll.deduction_categories',
        'school_payroll.employee_deductions',
        'school_payroll.payroll_periods',
        'school_payroll.payroll_batches',
        'school_payroll.payroll_line_items',
        'school_payroll.payroll_approvals',
        'school_payroll.payment_instructions',
        'school_payroll.payment_reconciliations',
        'school_payroll.payslips',
        'school_payroll.f20_accounting_events',
        'school_payroll.audit_events'
      ],
      requiredMigrations: getCanonicalMigrationsForFeature('staff_payroll_management'),
      storageInfrastructure: 'none',
      storageQuotaEnforced: false,
      documentIsolationRules: [
        'Zero raw PSP API keys or secrets stored in school_payroll.* tables; all PSP credentials are leased server-side through SCME.',
        'Finalized payroll batches and line items are immutable at both application and PostgreSQL trigger layers.',
        'Employee payslips are strictly scoped to the authenticated employee CSUID and active school employment affiliation.'
      ]
    },
    iamRequirements: {
      consumesSchoolInstanceIam: true,
      independentAuthProhibited: true,
      jobTitlesNeverGrantPermissions: true,
      requiredRoles: ['proprietor', 'principal', 'school_admin', 'school_bursar', 'bursar', 'teacher', 'non_teaching_staff'],
      requiredPermissions: [
        'payroll.view',
        'payroll.staff.manage',
        'payroll.compensation.manage',
        'payroll.allowances.manage',
        'payroll.deductions.manage',
        'payroll.prepare',
        'payroll.submit',
        'payroll.review',
        'payroll.finalize',
        'payroll.payment.authorize',
        'payroll.payment.initiate',
        'payroll.payment.view',
        'payroll.reconcile',
        'payroll.reports.view',
        'payroll.configuration.manage',
        'payroll.self.read'
      ],
      accessControlBoundaries: [
        'School Bursar NEVER automatically receives payroll.finalize or payroll.payment.authorize rights.',
        'Governance Modes A (Bursar -> Proprietor), B (Bursar -> Principal), and C (Principal-only) are strictly enforced server-side.',
        'Teachers and non-teaching staff receive payroll.self.read ONLY and cannot view any other employee payroll records.'
      ],
      administrativeOperations: [
        'configure_payroll_governance_mode',
        'select_default_school_psp',
        'finalize_payroll_batch',
        'authorize_payroll_disbursement'
      ],
      readWritePermissions: {
        read: ['payroll.view', 'payroll.payment.view', 'payroll.reports.view', 'payroll.self.read'],
        write: [
          'payroll.staff.manage',
          'payroll.compensation.manage',
          'payroll.allowances.manage',
          'payroll.deductions.manage',
          'payroll.prepare',
          'payroll.submit',
          'payroll.review',
          'payroll.finalize',
          'payroll.payment.authorize',
          'payroll.payment.initiate',
          'payroll.reconcile',
          'payroll.configuration.manage'
        ]
      },
      sensitiveDataAccess: ['employee_salaries', 'bank_payout_accounts', 'tax_and_pension_deductions', 'payslips'],
      auditRequirements: [
        'Immutable append-only audit log for governance changes, salary changes, approvals, finalization, payment authorization, initiation, reconciliation, and F20 posting.'
      ]
    },
    provisioningRequirements: {
      templateId: 'staff-payroll-v1',
      templateVersion: '1.0.0',
      legacyCompatibilityIds: [],
      requiresHumanApproval: false,
      apiEndpoints: [
        '/api/v1/school-payroll/readiness',
        '/api/v1/school-payroll/governance',
        '/api/v1/school-payroll/psps/eligible',
        '/api/v1/school-payroll/employees',
        '/api/v1/school-payroll/salary-grades',
        '/api/v1/school-payroll/batches',
        '/api/v1/school-payroll/payments',
        '/api/v1/school-payroll/f20-events',
        '/api/v1/school-payroll/me/payslips',
        '/api/v1/teachers-suite/payroll/me/payslips'
      ]
    },
    acceptanceTests: ['server/payroll/staffPayroll.test.ts'],
    readinessEvidence: {
      functionalImplementation: evidence(true, ['server/payroll/staffPayroll.test.ts'], 'Complete F21 payroll calculation, Modes A/B/C governance, PSP disbursement, F20 integration, and employee self-service payslips implemented.'),
      configurationSchema: evidence(true, ['packages/shared-types/src/staffPayroll.ts'], 'Strict governance mode, tax/pension config, and currency validation implemented.'),
      databaseMigration: evidence(true, ['src/db/migrations/117_f21_staff_payroll_management.sql'], 'Migration 117 with Forced RLS, immutability triggers, idempotency indexes, and RBAC seeds.'),
      tenantIsolationTests: evidence(true, ['server/payroll/staffPayroll.test.ts'], 'Cross-tenant and cross-employee isolation verified.'),
      iamIntegration: evidence(true, ['server/authorization/permissions.ts', 'server/payroll/staffPayroll.test.ts'], 'Extends School Instance IAM with SCHOOL_BURSAR and 16 granular payroll.* permissions.'),
      centralServiceIntegration: evidence(true, ['server/payroll/payrollPspDisbursementService.ts', 'server/payroll/staffPayroll.test.ts'], 'Consumes existing SCME/school PSP infrastructure and F20 accounting service without duplicating them.'),
      provisioningTests: evidence(true, ['server/payroll/staffPayroll.test.ts'], 'Independent provisioning, readiness evaluation, deactivation, and retention-safe deprovisioning verified.'),
      failureHandlingTests: evidence(true, ['server/payroll/staffPayroll.test.ts'], 'No-PSP fail-closed, provider failure retry, ambiguous timeout verify-before-retry, and F20 outage outbox recovery verified.'),
      securityTests: evidence(true, ['server/payroll/staffPayroll.test.ts'], 'Bursar self-finalization denial, role forgery rejection, IDOR prevention, and zero secret exposure verified.'),
      acceptanceTests: evidence(true, ['server/payroll/staffPayroll.test.ts'], 'All 12 mandatory F21 acceptance scenarios verified.'),
      operationalReadiness: evidence(true, ['server/payroll/payrollPspDisbursementService.ts'], 'Provisionable in controlled environments; live salary bank transfers require active school SCME PSP credentials and provider transfer-payout authorization.')
    },
    defaultConfiguration: {
      governanceMode: 'bursar_proprietor',
      currencyCode: 'NGN',
      defaultPayFrequency: 'monthly',
      taxJurisdiction: 'NG_PITA',
      payeEnabled: true,
      pensionEnabled: true,
      pensionEmployeeRateBps: 800,
      pensionEmployerRateBps: 1000
    },
    validateConfiguration: makeStandardValidator('F21 — Staff Salaries, Allowances & Payments Management', (obj, errors) => {
      if (
        obj.governanceMode !== undefined &&
        !['bursar_proprietor', 'bursar_principal', 'principal_only'].includes(String(obj.governanceMode))
      ) {
        errors.push('governanceMode must be bursar_proprietor, bursar_principal, or principal_only.');
      }
      if (obj.currencyCode !== undefined && (typeof obj.currencyCode !== 'string' || !/^[A-Z]{3}$/.test(obj.currencyCode))) {
        errors.push('currencyCode must be a 3-letter ISO currency code (e.g. NGN).');
      }
    }),
    honestLimitations: [
      'Live electronic salary disbursement requires at least one school-provisioned active PSP in SCME with transfer/payout approval enabled on the school PSP merchant account (e.g. Paystack Transfers or Flutterwave Transfers).',
      'OPay and Interswitch payout disbursements remain explicitly marked ineligible unless a school-authorized payout endpoint and credentials are onboarded.',
      'Installing F21 independently does NOT automatically provision F3 (cf_hr) or F20 (school_finance); when F20 is unavailable, F21 preserves idempotent accounting outbox events for later posting.'
    ]
  }
];

export const ALL_CANONICAL_FEATURES_AND_FOUNDATION: readonly CanonicalFeatureDefinition[] = [
  CANONICAL_FOUNDATION_DEFINITION,
  ...CANONICAL_SCHOOL_FEATURES
];

// ============================================================================
// 5 STANDARDISED FEATURE SUITES (Expand Strictly to Canonical IDs)
// ============================================================================

export const CANONICAL_FEATURE_SUITES: readonly CanonicalFeatureSuiteDefinition[] = [
  {
    suiteId: 'administration',
    name: 'Administration Suite',
    version: '2.0.0',
    description:
      'Core school administration, academic structure, student & guardian management, and student attendance/punctuality. CF-HR (F3) is optional and included ONLY when explicitly selected.',
    owningApplicationId: 'app_curriculum_flow',
    requiredFeatureIds: ['school_administration', 'student_guardian_management', 'attendance_punctuality'],
    optionalFeatureIds: ['cf_hr'],
    mandatoryFoundationId: CANONICAL_FOUNDATION_ID,
    dependencies: ['school_instance_iam'],
    compatibilityRules: [
      'Requires mandatory foundation school_instance_iam (F0).',
      'CF-HR (F3) is NEVER auto-included unless explicitly opted into via optionalSuiteFeatures or individual selection.'
    ],
    centralServiceRequirements: ['central_iam'],
    provisioningConfiguration: {
      expandsToCanonicalFeaturesOnly: true,
      neverCreatesDuplicateImplementations: true,
      defaultOptionalFeaturesEnabled: []
    },
    readinessRequirements: [
      'All required canonical features (F1, F2, F4) and mandatory foundation (F0) must pass evidence-based readiness.'
    ]
  },
  {
    suiteId: 'teaching',
    name: 'Teaching Suite',
    version: '2.0.0',
    description:
      'Curriculum intelligence & AI advisory (F5), unified lesson planning & teaching delivery (F6), and adaptive learning & remedial pathways (F9).',
    owningApplicationId: 'app_curriculum_flow',
    requiredFeatureIds: ['curriculum_intelligence', 'lesson_planning_delivery', 'adaptive_learning_remedial'],
    optionalFeatureIds: [],
    mandatoryFoundationId: CANONICAL_FOUNDATION_ID,
    dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    compatibilityRules: [
      'Auto-resolves school_administration (F1) and student_guardian_management (F2) if not already selected.'
    ],
    centralServiceRequirements: ['central_ai_gateway', 'central_curriculum', 'central_textbooks'],
    provisioningConfiguration: {
      expandsToCanonicalFeaturesOnly: true,
      neverCreatesDuplicateImplementations: true,
      defaultOptionalFeaturesEnabled: []
    },
    readinessRequirements: [
      'Requires active central_ai_gateway, central_curriculum, and central_textbooks entitlements for F5.'
    ]
  },
  {
    suiteId: 'assessment',
    name: 'Assessment Suite',
    version: '2.0.0',
    description:
      'School-owned question bank & assessment management (F7) and authoritative academic records & reporting (F10). Secure CBT (F8) is optional and included ONLY when explicitly selected.',
    owningApplicationId: 'app_curriculum_flow',
    requiredFeatureIds: ['question_bank_assessment', 'academic_records_reporting'],
    optionalFeatureIds: ['secure_cbt'],
    mandatoryFoundationId: CANONICAL_FOUNDATION_ID,
    dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    compatibilityRules: [
      'F7 (question_bank_assessment) and F8 (secure_cbt) remain strictly separate canonical features.',
      'Selecting optional secure_cbt requires question_bank_assessment (F7) and consumes F7 contracts.'
    ],
    centralServiceRequirements: ['central_curriculum'],
    provisioningConfiguration: {
      expandsToCanonicalFeaturesOnly: true,
      neverCreatesDuplicateImplementations: true,
      defaultOptionalFeaturesEnabled: []
    },
    readinessRequirements: [
      'Requires central_curriculum entitlement for F7; central_ai_gateway and central_textbooks required when AI generation is enabled.'
    ]
  },
  {
    suiteId: 'accounts_billing',
    name: 'Accounts & Billing Suite',
    version: '2.0.0',
    description:
      'Consolidated school finance, fee schedules, student billing, bursary ledger, expenses, payroll financial integration, and optional PSP multi-split (F11).',
    owningApplicationId: 'app_curriculum_flow',
    requiredFeatureIds: ['school_finance'],
    optionalFeatureIds: ['staff_payroll_management'],
    mandatoryFoundationId: CANONICAL_FOUNDATION_ID,
    dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    compatibilityRules: [
      'Optional bursary_psp_multi_split capability requires central_payment_connectivity entitlement and human settlement approval.'
    ],
    centralServiceRequirements: ['central_payment_connectivity'],
    provisioningConfiguration: {
      expandsToCanonicalFeaturesOnly: true,
      neverCreatesDuplicateImplementations: true,
      defaultOptionalFeaturesEnabled: []
    },
    readinessRequirements: [
      'Core billing & ledger require F1 and F2; live online PSP collection requires central_payment_connectivity.'
    ]
  },
  {
    suiteId: 'logistics_support',
    name: 'Logistics Support Suite',
    version: '2.0.0',
    description:
      'Campus logistics suite expanding strictly to canonical features Gate Security & Guardian Pickup (F14) and Campus Logistics (F15). F15 child capabilities (digital_library, boarding_hostel, school_transport, central_vehicle_tracking_integration) remain independently selectable and are never auto-activated without explicit selection.',
    owningApplicationId: 'app_curriculum_flow',
    requiredFeatureIds: ['gate_security_pickup', 'campus_logistics'],
    optionalFeatureIds: [],
    mandatoryFoundationId: CANONICAL_FOUNDATION_ID,
    dependencies: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    compatibilityRules: [
      'Expands strictly to canonical feature IDs: gate_security_pickup (F14) and campus_logistics (F15).',
      'F15 child capabilities (digital_library, boarding_hostel, school_transport, central_vehicle_tracking_integration) are independently selectable, independently entitled, and independently readiness-evaluable.',
      'central_vehicle_tracking_integration is disabled by default and readiness-gated while central_vehicle_tracking remains planned_deferred.'
    ],
    centralServiceRequirements: [],
    provisioningConfiguration: {
      expandsToCanonicalFeaturesOnly: true,
      neverCreatesDuplicateImplementations: true,
      defaultOptionalFeaturesEnabled: [],
      selectableChildCapabilities: {
        campus_logistics: [
          'digital_library',
          'boarding_hostel',
          'school_transport',
          'central_vehicle_tracking_integration'
        ]
      },
      defaultChildCapabilities: {
        campus_logistics: []
      }
    },
    readinessRequirements: [
      'central_storage entitlement is required only when digital_library child capability is selected.',
      'Live GPS telemetry remains explicitly readiness-gated under central_vehicle_tracking_integration because central_vehicle_tracking is planned_deferred.'
    ]
  }
];

// ============================================================================
// 10 PLATFORM-OWNED CENTRAL SHARED SERVICES
// ============================================================================

export const CANONICAL_CENTRAL_SERVICES: readonly CanonicalCentralServiceDefinition[] = [
  {
    serviceId: 'central_ai_gateway',
    name: 'Central AI Gateway',
    version: '2.0.0',
    platformOwner: 'Curriculum Server Platform AI Team',
    boundary: 'central_shared_service',
    supportedConsumers: ['app_curriculum_flow', 'app_cbt_sovereign', 'app_research_analytics', 'curriculum_intelligence', 'question_bank_assessment', 'lesson_planning_delivery', 'adaptive_learning_remedial'],
    authenticationMethod: 'Verified Tenant JWT / Signed Internal Service Token + School Entitlement Check',
    tenantIdentificationAndAuthorization: 'Tenant ID derived from verified JWT claims and cross-checked against active application_service_entitlements (never trusting raw caller-supplied tenant headers).',
    entitlementRequired: true,
    entitlementRequirements: ['active_instance_status', 'valid_central_ai_gateway_entitlement', 'shared.ai_gateway.consume'],
    quotasAndUsageLimits: 'Per-school monthly token & request quota metering with circuit-breaker throttling.',
    configurationContract: {
      requiredConfigKeys: ['centralServiceDependencies', 'CENTRAL_VERTEX_AI_IMPERSONATION'],
      endpointPrefix: '/api/v1/shared/ai-gateway',
      healthEndpoint: '/api/v1/shared/ai-gateway/health'
    },
    healthStatus: 'healthy',
    operationalStatus: 'operational_with_provider_credentials',
    actuallyOperational: true,
    failureBehavior: 'Fails closed with structured error when central Vertex AI impersonation credentials are unconfigured or school quota is exceeded; never exposes one school prompt to another.',
    auditRequirements: ['Log tenantId, applicationInstanceId, userId, model, token usage, latency, and entitlementId in shared_service_usage_metrics.'],
    legacyFeatureIdsRetired: [],
    honestLimitationNote: 'Live Gemini inference executes exclusively through the Central AI Gateway via server-side Vertex AI service-account impersonation in production (schools never hold platform credentials).'
  },
  {
    serviceId: 'central_curriculum',
    name: 'Central Curriculum Retrieval',
    version: '2.0.0',
    platformOwner: 'Curriculum Server Academic Standards Team',
    boundary: 'central_shared_service',
    supportedConsumers: ['app_curriculum_flow', 'app_cbt_sovereign', 'app_research_analytics', 'school_administration', 'curriculum_intelligence', 'lesson_planning_delivery', 'question_bank_assessment', 'adaptive_learning_remedial'],
    authenticationMethod: 'Verified Tenant JWT / Signed Internal Service Token',
    tenantIdentificationAndAuthorization: 'Read-only shared authoritative curriculum access gated by verified application_service_entitlements; schools cannot mutate central curriculum tables.',
    entitlementRequired: true,
    entitlementRequirements: ['active_instance_status', 'valid_central_curriculum_entitlement', 'shared.curriculum.consume'],
    quotasAndUsageLimits: 'Rate-limited read endpoints per application instance.',
    configurationContract: {
      requiredConfigKeys: ['centralServiceDependencies'],
      endpointPrefix: '/api/v1/shared/curriculum',
      healthEndpoint: '/api/v1/shared/curriculum/health'
    },
    healthStatus: 'healthy',
    operationalStatus: 'operational',
    actuallyOperational: true,
    failureBehavior: 'Returns 503/fail-closed on central DB unavailability; never fabricates ungrounded national curriculum standards.',
    auditRequirements: ['Audit every curriculum retrieval call with tenantId, framework version, and correlationId.'],
    legacyFeatureIdsRetired: []
  },
  {
    serviceId: 'central_textbooks',
    name: 'Central Textbook Repository',
    version: '2.0.0',
    platformOwner: 'Curriculum Server Editorial & Content Governance Team',
    boundary: 'central_shared_service',
    supportedConsumers: ['app_curriculum_flow', 'app_cbt_sovereign', 'curriculum_intelligence', 'question_bank_assessment', 'campus_logistics'],
    authenticationMethod: 'Verified Tenant JWT / Signed Internal Service Token',
    tenantIdentificationAndAuthorization: 'Schools receive read-only access strictly to published/approved textbook versions verified by entitlement; editorial generation/publishing restricted to Central Platform Admin.',
    entitlementRequired: true,
    entitlementRequirements: ['active_instance_status', 'valid_central_textbooks_entitlement', 'shared.textbooks.consume'],
    quotasAndUsageLimits: 'Signed media download rate limits and versioned read caching.',
    configurationContract: {
      requiredConfigKeys: ['centralServiceDependencies'],
      endpointPrefix: '/api/v1/shared/textbooks',
      healthEndpoint: '/api/v1/shared/textbooks/health'
    },
    healthStatus: 'healthy',
    operationalStatus: 'operational',
    actuallyOperational: true,
    failureBehavior: 'Blocks unapproved/draft textbooks from school retrieval; fails closed if entitlement is revoked.',
    auditRequirements: ['Audit textbook retrievals, version citations, and editorial publish/approval events.'],
    legacyFeatureIdsRetired: []
  },
  {
    serviceId: 'central_messaging',
    name: 'CMAG – Central Messaging & Authentication Gateway',
    version: '1.0.0',
    platformOwner: 'Curriculum Server Messaging Infrastructure Team',
    boundary: 'central_shared_service',
    supportedConsumers: ['app_curriculum_flow', 'app_cbt_sovereign', 'school_instance_iam', 'school_communications', 'parent_guardian_engagement'],
    authenticationMethod: 'Verified Tenant JWT / Internal Service Key + Webhook HMAC Verification',
    tenantIdentificationAndAuthorization: 'Every message dispatch and delivery receipt is bound to verified tenant_id and application_instance_id via RLS and entitlement verification.',
    entitlementRequired: true,
    entitlementRequirements: ['active_instance_status', 'valid_central_messaging_entitlement', 'shared.messaging.consume'],
    quotasAndUsageLimits: 'Per-school SMS/WhatsApp/Email rate limits and OTP anti-abuse throttling.',
    configurationContract: {
      requiredConfigKeys: ['centralServiceDependencies', 'CMAG_PROVIDER_CREDENTIALS'],
      endpointPrefix: '/api/v1/shared/messaging',
      healthEndpoint: '/api/v1/shared/messaging/health'
    },
    healthStatus: 'healthy',
    operationalStatus: 'operational_with_provider_credentials',
    actuallyOperational: true,
    failureBehavior: 'Durable outbox records failed/unconfigured external dispatches and fails closed without forging sent receipts.',
    auditRequirements: ['Audit OTP dispatches, broadcasts, webhook receipts, and provider failures per tenant.'],
    legacyFeatureIdsRetired: [],
    honestLimitationNote: 'Live external SMS/WhatsApp/Email dispatch requires configured provider API keys.'
  },
  {
    serviceId: 'central_storage',
    name: 'Central Storage Services',
    version: '1.0.0',
    platformOwner: 'Curriculum Server Cloud Infrastructure Team',
    boundary: 'central_shared_service',
    supportedConsumers: ['app_curriculum_flow', 'app_cbt_sovereign', 'school_administration', 'student_guardian_management', 'cf_hr', 'lesson_planning_delivery', 'question_bank_assessment', 'academic_records_reporting', 'school_finance', 'gate_security_pickup', 'campus_logistics'],
    authenticationMethod: 'Verified Tenant JWT + Scoped Signed Object URLs',
    tenantIdentificationAndAuthorization: 'Enforces strict tenant prefix namespaces (tenants/{tenantId}/*), per-school quotas, checksums, malware scan hooks, and zero cross-school object visibility.',
    entitlementRequired: true,
    entitlementRequirements: ['active_instance_status', 'valid_central_storage_entitlement', 'storage_quota_available'],
    quotasAndUsageLimits: 'Per-school storage GB quota and max single-file MB limits.',
    configurationContract: {
      requiredConfigKeys: ['storageStrategy', 'defaultQuotaGb', 'enforceChecksumVerification'],
      endpointPrefix: '/api/v1/storage',
      healthEndpoint: '/api/v1/storage/health'
    },
    healthStatus: 'healthy',
    operationalStatus: 'operational_with_provider_credentials',
    actuallyOperational: true,
    failureBehavior: 'Fails closed on quota exhaustion, checksum mismatch, path traversal, or missing cloud bucket credentials.',
    auditRequirements: ['Audit object uploads, signed URL issuances, deletions, and quota threshold breaches per tenant.'],
    legacyFeatureIdsRetired: ['feat_central_storage_services'],
    honestLimitationNote: 'Migrated out of school feature registry into platform-owned Central Shared Services; live cloud buckets require GCS/Google Drive credentials.'
  },
  {
    serviceId: 'central_payment_connectivity',
    name: 'Payment Provider Connectivity',
    version: '1.0.0',
    platformOwner: 'Curriculum Server Payments Infrastructure Team',
    boundary: 'central_shared_service',
    supportedConsumers: ['app_curriculum_flow', 'school_finance'],
    authenticationMethod: 'Verified Tenant JWT + PSP Webhook Cryptographic Signature Verification',
    tenantIdentificationAndAuthorization: 'Isolates school settlement accounts, webhook routing, and transaction reconciliation per verified tenant_id; strictly separated from Google Cloud platform billing.',
    entitlementRequired: true,
    entitlementRequirements: ['active_instance_status', 'valid_payment_connectivity_entitlement', 'approved_school_settlement_account'],
    quotasAndUsageLimits: 'Per-provider API rate limits and idempotent webhook replay windows.',
    configurationContract: {
      requiredConfigKeys: ['enabledProviders', 'webhookSignatureVerificationRequired'],
      endpointPrefix: '/api/v1/payment-connectivity',
      healthEndpoint: '/api/v1/payment-connectivity/health'
    },
    healthStatus: 'healthy',
    operationalStatus: 'operational_with_provider_credentials',
    actuallyOperational: true,
    failureBehavior: 'Rejects unsigned webhooks and fails closed when Paystack/Flutterwave/OPay credentials are absent.',
    auditRequirements: ['Immutable audit trail of provider onboarding, settlement verification, checkout sessions, and webhook events.'],
    legacyFeatureIdsRetired: ['feat_payment_provider_connectivity'],
    honestLimitationNote: 'Platform-owned central control-plane connectivity service ONLY (central provisioner dispatch & shared telemetry). School-instance PSP credential management is owned by F11 (school_finance -> school_payment_provider_management) inside Curriculum Flow and governed by SCME.'
  },
  {
    serviceId: 'central_custom_domain_whitelabel',
    name: 'Custom Domain & White-label',
    version: '1.0.0',
    platformOwner: 'Curriculum Server Edge & Networking Team',
    boundary: 'central_shared_service',
    supportedConsumers: ['app_curriculum_flow', 'app_cbt_sovereign'],
    authenticationMethod: 'Platform Administrator / Verified School Admin JWT + DNS Ownership Verification',
    tenantIdentificationAndAuthorization: 'Binds verified custom domains strictly to a single application_instance_id after cryptographic DNS TXT/CNAME verification.',
    entitlementRequired: true,
    entitlementRequirements: ['active_instance_status', 'custom_domain_entitlement', 'verified_dns_ownership'],
    quotasAndUsageLimits: 'Max verified custom domains per school instance.',
    configurationContract: {
      requiredConfigKeys: ['requestedCustomDomain', 'tlsProvisioningMode'],
      endpointPrefix: '/api/v1/domains',
      healthEndpoint: '/api/v1/domains/health'
    },
    healthStatus: 'healthy',
    operationalStatus: 'operational_with_provider_credentials',
    actuallyOperational: true,
    failureBehavior: 'Never activates TLS routing until DNS ownership verification passes; falls back safely to default platform subdomain.',
    auditRequirements: ['Audit domain claim, DNS verification checks, TLS issuance, and domain revocation.'],
    legacyFeatureIdsRetired: ['feat_custom_domain_whitelabel'],
    honestLimitationNote: 'Migrated out of school feature registry into Central Shared Services; live SSL/DNS provisioning requires Cloud DNS/Load Balancer credentials.'
  },
  {
    serviceId: 'central_hybrid_edge_sync',
    name: 'Hybrid Edge Synchronisation',
    version: '1.0.0',
    platformOwner: 'Curriculum Server Edge Reliability Team',
    boundary: 'central_shared_service',
    supportedConsumers: ['app_curriculum_flow', 'app_cbt_sovereign'],
    authenticationMethod: 'Mutual Edge Node Registration Token + Verified Tenant Scope',
    tenantIdentificationAndAuthorization: 'Edge nodes bind to a single tenant_id and application_instance_id; sync deltas verified for cryptographic integrity and conflict resolution.',
    entitlementRequired: true,
    entitlementRequirements: ['active_instance_status', 'hybrid_edge_sync_entitlement', 'registered_edge_node'],
    quotasAndUsageLimits: 'Delta payload batch size limits and sync interval policies.',
    configurationContract: {
      requiredConfigKeys: ['edgeNodeId', 'conflictResolutionPolicy'],
      endpointPrefix: '/api/v1/edge-sync',
      healthEndpoint: '/api/v1/edge-sync/health'
    },
    healthStatus: 'healthy',
    operationalStatus: 'operational',
    actuallyOperational: true,
    failureBehavior: 'Quarantines conflicting or tampered sync deltas and preserves school-local durability.',
    auditRequirements: ['Audit edge node enrollment, sync batches, conflict resolutions, and node revocations.'],
    legacyFeatureIdsRetired: ['feat_hybrid_edge_synchronisation']
  },
  {
    serviceId: 'central_vehicle_tracking',
    name: 'Central Vehicle Tracking & Telemetry',
    version: '1.0.0',
    platformOwner: 'Curriculum Server Platform Telemetry Team',
    boundary: 'central_shared_service',
    supportedConsumers: ['app_curriculum_flow', 'campus_logistics'],
    authenticationMethod: 'Verified Tenant JWT + Device Telemetry Ingestion Signature (Planned)',
    tenantIdentificationAndAuthorization: 'Planned tenant-isolated vehicle telemetry stream keyed by verified (tenant_id, application_instance_id, vehicle_id).',
    entitlementRequired: true,
    entitlementRequirements: ['active_instance_status', 'valid_central_vehicle_tracking_entitlement', 'shared.vehicle_tracking.consume'],
    quotasAndUsageLimits: 'Planned per-vehicle GPS ping ingestion rate limits.',
    configurationContract: {
      requiredConfigKeys: ['centralServiceDependencies', 'telemetryProviderAdapter'],
      endpointPrefix: '/api/v1/shared/vehicle-tracking',
      healthEndpoint: '/api/v1/shared/vehicle-tracking/health'
    },
    healthStatus: 'not_ready',
    operationalStatus: 'planned_deferred',
    actuallyOperational: false,
    failureBehavior: 'Fails closed with SERVICE_NOT_READY on consume/authorize; F15 campus_logistics:school_transport operates in degraded_route_management_only mode while central_vehicle_tracking_integration remains blocked.',
    auditRequirements: ['Audit all telemetry authorization evaluations and future GPS ingestion streams.'],
    legacyFeatureIdsRetired: [],
    honestLimitationNote: 'PLANNED / DEFERRED: GPS ingestion, live telemetry storage, and fleet tracking are NOT yet operational.'
  },
  {
    serviceId: 'central_iam',
    name: 'Curriculum Server Central IAM',
    version: '2.0.0',
    platformOwner: 'Curriculum Server Platform Security & Governance Team',
    boundary: 'central_shared_service',
    supportedConsumers: ['app_curriculum_server', 'app_curriculum_flow', 'app_cbt_sovereign', 'app_research_analytics', 'school_instance_iam'],
    authenticationMethod: 'Platform Privileged IAM + Cryptographically Signed Short-Lived Ownership Assertions',
    tenantIdentificationAndAuthorization: 'Authoritative registry for platform admins, school legal ownership verification, and short-lived ownership authorization assertions. NEVER auto-establishes school-instance sessions.',
    entitlementRequired: true,
    entitlementRequirements: ['verified_school_ownership_record', 'active_ownership_authorization'],
    quotasAndUsageLimits: 'Assertion TTL strictly short-lived (default <= 15 minutes) with single-use consumption.',
    configurationContract: {
      requiredConfigKeys: ['CONTROL_PLANE_SECRET', 'ownershipVerificationPolicy'],
      endpointPrefix: '/api/v1/control-plane/ownership',
      healthEndpoint: '/api/v1/control-plane/health'
    },
    healthStatus: 'healthy',
    operationalStatus: 'operational',
    actuallyOperational: true,
    failureBehavior: 'Unverified schools remain in pending_ownership_verification; suspended/revoked ownership blocks administrative activation.',
    auditRequirements: ['Immutable control-plane ownership history, evidence references, assertion issuance, and revocation audit logs.'],
    legacyFeatureIdsRetired: []
  }
];

// ============================================================================
// 4 REGISTERED APPLICATIONS & OWNERSHIP BOUNDARIES
// ============================================================================

export const CANONICAL_APPLICATION_OWNERSHIP_MAP: readonly CanonicalApplicationOwnershipDefinition[] = [
  {
    appId: 'app_curriculum_server',
    name: 'Curriculum Server Control Plane',
    applicationRole: 'control_plane',
    registrationStatus: 'published',
    provisioningReadinessStatus: 'control_plane_platform_managed',
    provisioningTemplateId: null,
    mandatoryFoundationIds: [],
    ownedCanonicalFeatureIds: [],
    consumedSharedFeatureContracts: [],
    centralServiceDependencies: [...CANONICAL_CENTRAL_SERVICE_IDS],
    notes: 'Platform control-plane operating the 10 Central Shared Services, school ownership registry, and school provisioning workflows. Not a school-instance application.'
  },
  {
    appId: 'app_curriculum_flow',
    name: 'Curriculum Flow',
    applicationRole: 'school_instance_application',
    registrationStatus: 'published',
    provisioningReadinessStatus: 'production_provisionable',
    provisioningTemplateId: 'school-standard',
    mandatoryFoundationIds: ['school_instance_iam'],
    ownedCanonicalFeatureIds: [
      'school_instance_iam',
      ...CANONICAL_SCHOOL_FEATURE_IDS
    ],
    consumedSharedFeatureContracts: [],
    centralServiceDependencies: [
      'central_iam',
      'central_curriculum',
      'central_textbooks',
      'central_ai_gateway',
      'central_messaging',
      'central_storage',
      'central_payment_connectivity',
      'central_custom_domain_whitelabel',
      'central_hybrid_edge_sync',
      'central_vehicle_tracking'
    ],
    notes: 'Primary multi-tenant school application owning F0 and F1–F15 (16 canonical identities) with production-ready school-standard provisioning template.'
  },
  {
    appId: 'app_cbt_sovereign',
    name: 'CBT Sovereign Examination Suite',
    applicationRole: 'standalone_cbt_application',
    registrationStatus: 'published',
    provisioningReadinessStatus: 'registered_not_provisionable',
    provisioningTemplateId: null,
    mandatoryFoundationIds: ['school_instance_iam'],
    ownedCanonicalFeatureIds: [],
    consumedSharedFeatureContracts: [
      {
        canonicalFeatureId: 'question_bank_assessment',
        ownerAppId: 'app_curriculum_flow',
        contractScope: 'Consumes F7 question bank & exam blueprints via shared contract without duplicating implementation.'
      },
      {
        canonicalFeatureId: 'secure_cbt',
        ownerAppId: 'app_curriculum_flow',
        contractScope: 'Consumes F8 secure CBT lockdown & concurrency delivery via shared contract.'
      },
      {
        canonicalFeatureId: 'academic_records_reporting',
        ownerAppId: 'app_curriculum_flow',
        contractScope: 'Publishes verified exam scorecards & broadsheets through F10 contract.'
      }
    ],
    centralServiceDependencies: ['central_iam', 'central_curriculum', 'central_textbooks', 'central_ai_gateway', 'central_messaging', 'central_hybrid_edge_sync'],
    notes: 'Registered standalone CBT application consuming F0, F7, F8, and F10 contracts. Does not yet have a dedicated standalone application provisioning template (honestly marked registered_not_provisionable).'
  },
  {
    appId: 'app_research_analytics',
    name: 'Curriculum Research & Policy Analytics',
    applicationRole: 'research_analytics_application',
    registrationStatus: 'beta',
    provisioningReadinessStatus: 'registered_not_provisionable',
    provisioningTemplateId: null,
    mandatoryFoundationIds: [],
    ownedCanonicalFeatureIds: [],
    consumedSharedFeatureContracts: [
      {
        canonicalFeatureId: 'academic_records_reporting',
        ownerAppId: 'app_curriculum_flow',
        contractScope: 'Consumes anonymized, explicitly consented aggregate academic analytics snapshots via F10 read-only contract.'
      }
    ],
    centralServiceDependencies: ['central_iam', 'central_curriculum', 'central_ai_gateway'],
    notes: 'Beta research & policy analytics application. Registered in application registry but has NO school provisioning template; blocked from school provisioning.'
  }
];

// ============================================================================
// COMPLETE AUDITABLE RETIRED / LEGACY FEATURE CONSOLIDATION MAP
// ============================================================================

export const RETIRED_FEATURE_CONSOLIDATION_MAP: readonly RetiredFeatureConsolidationEntry[] = [
  // Foundation F0 alias
  {
    previousFeatureId: 'school_instance_authentication_template',
    previousSource: 'src/data/schoolInstanceAuthTemplate.ts',
    previousResponsibility: 'School Instance Reusable Authentication Template',
    canonicalDestinationId: 'school_instance_iam',
    destinationKind: 'foundation',
    action: 'renamed',
    migrationTreatment: 'Standardised as mandatory Foundation F0 (school_instance_iam); template ID preserved in provisioning metadata for backward compatibility.',
    allowDirectIndependentProvisioning: false
  },
  // F1
  {
    previousFeatureId: 'feat_school_administration_identity',
    previousSource: 'src/data/applicationRegistryData.ts',
    previousResponsibility: 'School Administration & Identity (combined structure + general IAM)',
    canonicalDestinationId: 'school_administration',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Academic structure & school config mapped to F1 (school_administration); general authentication & RBAC split cleanly into mandatory Foundation F0 (school_instance_iam).',
    allowDirectIndependentProvisioning: false
  },
  // F2
  {
    previousFeatureId: 'feat_student_registration',
    previousSource: 'src/data/applicationRegistryData.ts & sevenFeatureTemplates.ts',
    previousResponsibility: 'Student Registration & Guardian Enrolment',
    canonicalDestinationId: 'student_guardian_management',
    destinationKind: 'canonical_feature',
    action: 'renamed',
    migrationTreatment: 'Mapped to F2 (student_guardian_management); legacy compatibility ID retained for existing API callers.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_admin_student_record',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Student Record (Administration bundle entry)',
    canonicalDestinationId: 'student_guardian_management',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Bundle entry consolidated into F2 (student_guardian_management).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'student_registers',
    previousSource: 'src/data/applicationRegistryData.ts (FEATURE_ID_ALIASES)',
    previousResponsibility: 'Legacy student registers alias',
    canonicalDestinationId: 'student_guardian_management',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Retired alias remapped to F2 (student_guardian_management).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'parent_ward_security_hub',
    previousSource: 'src/data/applicationRegistryData.ts & reusableFeatureCatalog.ts',
    previousResponsibility: 'Parent-Ward Security Hub (ward links, consent, pickup pass governance)',
    canonicalDestinationId: 'student_guardian_management',
    destinationKind: 'optional_capability',
    optionalCapabilityId: 'parent_ward_security_passes',
    action: 'merged',
    migrationTreatment: 'Guardian-ward security governance consolidated into F2 (student_guardian_management) with access enforcement strictly in F0 (school_instance_iam) and gate scanning in F14.',
    allowDirectIndependentProvisioning: false
  },
  // F3 — CF-HR
  {
    previousFeatureId: 'feat_hr_management',
    previousSource: 'src/data/applicationRegistryData.ts & hrManagementFeatureTemplate.ts',
    previousResponsibility: 'Human Resource Management Suite (CF-HR)',
    canonicalDestinationId: 'cf_hr',
    destinationKind: 'canonical_feature',
    action: 'renamed',
    migrationTreatment: 'Standardised as F3 (cf_hr) — single authoritative school-local HR owner.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_admin_staff_record',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Staff Record & Administration (Administration bundle entry)',
    canonicalDestinationId: 'cf_hr',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Standalone staff-record duplication removed; consolidated into optional F3 (cf_hr).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'staff_records',
    previousSource: 'src/data/applicationInstanceConfiguration.ts (legacy capabilities)',
    previousResponsibility: 'Staff records capability',
    canonicalDestinationId: 'cf_hr',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Consolidated into F3 (cf_hr).',
    allowDirectIndependentProvisioning: false
  },
  // F4 — Attendance
  {
    previousFeatureId: 'feat_biometric_attendance',
    previousSource: 'src/data/applicationRegistryData.ts',
    previousResponsibility: 'Biometric Attendance (standalone experimental stub)',
    canonicalDestinationId: 'attendance_punctuality',
    destinationKind: 'optional_capability',
    optionalCapabilityId: 'biometric_rfid_integration',
    action: 'converted_to_optional_capability',
    migrationTreatment: 'Converted into optional biometric_rfid_integration capability under F4 (student attendance); employee punches route to F3 (cf_hr).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'biometric_attendance',
    previousSource: 'src/data/applicationRegistryData.ts (FEATURE_ID_ALIASES)',
    previousResponsibility: 'Legacy biometric attendance alias',
    canonicalDestinationId: 'attendance_punctuality',
    destinationKind: 'optional_capability',
    optionalCapabilityId: 'biometric_rfid_integration',
    action: 'converted_to_optional_capability',
    migrationTreatment: 'Mapped to F4 optional biometric_rfid_integration capability.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_admin_attendance',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Attendance (Administration bundle entry)',
    canonicalDestinationId: 'attendance_punctuality',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Student attendance mapped to F4 (attendance_punctuality); staff attendance owned by F3 (cf_hr).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_admin_punctuality',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Punctuality (Administration bundle entry)',
    canonicalDestinationId: 'attendance_punctuality',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Student punctuality consolidated into F4 (attendance_punctuality); employee punctuality owned by F3 (cf_hr).',
    allowDirectIndependentProvisioning: false
  },
  // F5 — Curriculum Intelligence
  {
    previousFeatureId: 'ai_curriculum_advisor',
    previousSource: 'src/data/applicationRegistryData.ts & sevenFeatureTemplates.ts & reusableFeatureCatalog.ts',
    previousResponsibility: 'AI Curriculum Advisor (production implementation)',
    canonicalDestinationId: 'curriculum_intelligence',
    destinationKind: 'canonical_feature',
    action: 'renamed',
    migrationTreatment: 'Standardised as F5 (curriculum_intelligence); consumes Central AI Gateway, Curriculum, and Textbooks.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_ai_curriculum_advisor',
    previousSource: 'src/data/applicationRegistryData.ts (duplicate legacy entry)',
    previousResponsibility: 'Duplicate legacy AI Curriculum Advisor registration',
    canonicalDestinationId: 'curriculum_intelligence',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Duplicate legacy identity retired and mapped to F5 (curriculum_intelligence); blocked from independent provisioning.',
    allowDirectIndependentProvisioning: false
  },
  // F6 — Lesson Planning & Delivery
  {
    previousFeatureId: 'feat_lesson_planning_approval',
    previousSource: 'src/data/applicationRegistryData.ts & sevenFeatureTemplates.ts',
    previousResponsibility: 'Lesson Planning & Approval',
    canonicalDestinationId: 'lesson_planning_delivery',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Merged with teacher delivery tracking into F6 (lesson_planning_delivery).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_teacher_delivery_tracking',
    previousSource: 'src/data/applicationRegistryData.ts & sevenFeatureTemplates.ts',
    previousResponsibility: 'Teacher Delivery Tracking & Coverage Evidence',
    canonicalDestinationId: 'lesson_planning_delivery',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Merged with lesson planning & approval into F6 (lesson_planning_delivery).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_quality_assurance',
    previousSource: 'src/data/applicationRegistryData.ts & remediatedFeatureTemplates.ts',
    previousResponsibility: 'Teaching Quality Assurance & Supervisory Monitoring',
    canonicalDestinationId: 'lesson_planning_delivery',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Teaching monitoring & QA observation workflows consolidated under F6 (lesson_planning_delivery).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_teach_lesson_notes',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Lesson Notes (Teaching bundle entry)',
    canonicalDestinationId: 'lesson_planning_delivery',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Bundle entry mapped to F6 (lesson_planning_delivery).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_teach_delivery',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Teaching Delivery (Teaching bundle entry)',
    canonicalDestinationId: 'lesson_planning_delivery',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Bundle entry mapped to F6 (lesson_planning_delivery).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_teach_monitoring',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Teaching Monitoring (Teaching bundle entry)',
    canonicalDestinationId: 'lesson_planning_delivery',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Bundle entry mapped to F6 (lesson_planning_delivery).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_teach_feedback',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Teaching Feedback (Teaching bundle entry)',
    canonicalDestinationId: 'lesson_planning_delivery',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Bundle entry mapped to F6 (lesson_planning_delivery).',
    allowDirectIndependentProvisioning: false
  },
  // F7 — Question Bank & Assessment
  {
    previousFeatureId: 'feat_question_bank',
    previousSource: 'src/data/applicationRegistryData.ts & sevenFeatureTemplates.ts',
    previousResponsibility: 'Question Bank & Assessment Authoring',
    canonicalDestinationId: 'question_bank_assessment',
    destinationKind: 'canonical_feature',
    action: 'renamed',
    migrationTreatment: 'Standardised as F7 (question_bank_assessment); kept strictly separate from F8 (secure_cbt).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_exam_management',
    previousSource: 'src/data/applicationRegistryData.ts & applicationInstanceConfiguration.ts',
    previousResponsibility: 'Monolithic legacy Exam Management (overlapped Question Bank + CBT + Remedial)',
    canonicalDestinationId: 'question_bank_assessment',
    destinationKind: 'canonical_feature',
    action: 'deprecated_umbrella',
    migrationTreatment: 'Deprecated umbrella split cleanly into F7 (question_bank_assessment), F8 (secure_cbt), and F9 (adaptive_learning_remedial); blocked from independent provisioning.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'question_bank',
    previousSource: 'src/data/applicationRegistryData.ts (FEATURE_ID_ALIASES)',
    previousResponsibility: 'Legacy question_bank alias',
    canonicalDestinationId: 'question_bank_assessment',
    destinationKind: 'canonical_feature',
    action: 'renamed',
    migrationTreatment: 'Remapped from deprecated feat_exam_management to F7 (question_bank_assessment).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_assess_question_bank',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Question Bank (Assessment bundle entry)',
    canonicalDestinationId: 'question_bank_assessment',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Bundle entry mapped to F7 (question_bank_assessment).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_assess_tests',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Tests & Continuous Assessment (Assessment bundle entry)',
    canonicalDestinationId: 'question_bank_assessment',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Bundle entry mapped to F7 (question_bank_assessment).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_assess_exams',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Examination Content Management (Assessment bundle entry)',
    canonicalDestinationId: 'question_bank_assessment',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Examination paper management mapped to F7; secure CBT delivery remains separate optional F8.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_cbt_item_bank',
    previousSource: 'src/data/applicationRegistryData.ts (app_cbt_sovereign)',
    previousResponsibility: 'CBT Sovereign Item Bank',
    canonicalDestinationId: 'question_bank_assessment',
    destinationKind: 'canonical_feature',
    action: 'shared_via_contract',
    migrationTreatment: 'app_cbt_sovereign consumes F7 (question_bank_assessment) via shared ownership contract rather than duplicating item-bank code.',
    allowDirectIndependentProvisioning: false
  },
  // F8 — Secure CBT
  {
    previousFeatureId: 'secure_cbt_lockdown',
    previousSource: 'src/data/applicationRegistryData.ts & reusableFeatureCatalog.ts',
    previousResponsibility: 'Secure CBT Lockdown & Exam Session Management',
    canonicalDestinationId: 'secure_cbt',
    destinationKind: 'canonical_feature',
    action: 'renamed',
    migrationTreatment: 'Standardised as F8 (secure_cbt); strictly separate from F7.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'cbt_examination',
    previousSource: 'src/data/applicationRegistryData.ts (FEATURE_ID_ALIASES)',
    previousResponsibility: 'Legacy CBT examination alias',
    canonicalDestinationId: 'secure_cbt',
    destinationKind: 'canonical_feature',
    action: 'renamed',
    migrationTreatment: 'Remapped from deprecated feat_exam_management to F8 (secure_cbt).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_cbt_concurrency_lockdown',
    previousSource: 'src/data/applicationRegistryData.ts (app_cbt_sovereign)',
    previousResponsibility: 'CBT Sovereign Concurrency Lockdown',
    canonicalDestinationId: 'secure_cbt',
    destinationKind: 'canonical_feature',
    action: 'shared_via_contract',
    migrationTreatment: 'app_cbt_sovereign consumes F8 (secure_cbt) via shared ownership contract.',
    allowDirectIndependentProvisioning: false
  },
  // F9 — Adaptive Learning & Remedial
  {
    previousFeatureId: 'adaptive_remedial_engine',
    previousSource: 'src/data/applicationRegistryData.ts & reusableFeatureCatalog.ts',
    previousResponsibility: 'Adaptive Remedial Engine',
    canonicalDestinationId: 'adaptive_learning_remedial',
    destinationKind: 'canonical_feature',
    action: 'renamed',
    migrationTreatment: 'Standardised as F9 (adaptive_learning_remedial).',
    allowDirectIndependentProvisioning: false
  },
  // F10 — Academic Records & Reporting
  {
    previousFeatureId: 'feat_academic_analytics',
    previousSource: 'src/data/applicationRegistryData.ts & sevenFeatureTemplates.ts',
    previousResponsibility: 'Academic Analytics',
    canonicalDestinationId: 'academic_records_reporting',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Consolidated with results processing & reporting into F10 (academic_records_reporting).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_results_processing',
    previousSource: 'src/data/applicationRegistryData.ts & applicationInstanceConfiguration.ts',
    previousResponsibility: 'Results Processing & Broadsheets',
    canonicalDestinationId: 'academic_records_reporting',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Merged with academic analytics into single authoritative F10 (academic_records_reporting).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_assess_results',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Results & Report Cards (Assessment bundle entry)',
    canonicalDestinationId: 'academic_records_reporting',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Bundle entry mapped to F10 (academic_records_reporting).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'broadsheet_analytics',
    previousSource: 'src/data/applicationRegistryData.ts (FEATURE_ID_ALIASES)',
    previousResponsibility: 'Legacy broadsheet analytics alias',
    canonicalDestinationId: 'academic_records_reporting',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Remapped to F10 (academic_records_reporting).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_cbt_instant_broadsheet',
    previousSource: 'src/data/applicationRegistryData.ts (app_cbt_sovereign)',
    previousResponsibility: 'CBT Sovereign Instant Broadsheet',
    canonicalDestinationId: 'academic_records_reporting',
    destinationKind: 'canonical_feature',
    action: 'shared_via_contract',
    migrationTreatment: 'app_cbt_sovereign publishes results through F10 (academic_records_reporting) contract.',
    allowDirectIndependentProvisioning: false
  },
  // F11 — School Finance, Bursary and Accounting (retired obsolete F20 finance label & legacy aliases)
  {
    previousFeatureId: 'F20_FINANCE_LEGACY',
    previousSource: 'Obsolete F20 School Finance code assignment (retired by Migration 121)',
    previousResponsibility: 'Obsolete F20 code label for School Finance',
    canonicalDestinationId: 'school_finance',
    destinationKind: 'canonical_feature',
    action: 'renamed',
    migrationTreatment: 'Obsolete F20 finance label retired; restored to canonical F11 (school_finance, school-finance-v1@2.1.0). F20 now resolves exclusively to school_legacy_data_migration (SLDM-HROE).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_bursary_billing',
    previousSource: 'src/data/applicationRegistryData.ts & remediatedFeatureTemplates.ts',
    previousResponsibility: 'Legacy School Finance & Bursary Billing alias',
    canonicalDestinationId: 'school_finance',
    destinationKind: 'canonical_feature',
    action: 'renamed',
    migrationTreatment: 'Retired legacy alias; consolidated into canonical F11 (school_finance, school-finance-v1@2.1.0). Independent provisioning prohibited.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'bursary_finance',
    previousSource: 'src/data/applicationRegistryData.ts (FEATURE_ID_ALIASES)',
    previousResponsibility: 'Legacy bursary finance alias',
    canonicalDestinationId: 'school_finance',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Mapped to canonical F11 (school_finance).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'bursary_psp_multi_split',
    previousSource: 'src/data/applicationRegistryData.ts & reusableFeatureCatalog.ts',
    previousResponsibility: 'Bursary PSP Multi-Split Collection',
    canonicalDestinationId: 'school_finance',
    destinationKind: 'optional_capability',
    optionalCapabilityId: 'bursary_psp_multi_split',
    action: 'converted_to_optional_capability',
    migrationTreatment: 'Integrated as optional capability bursary_psp_multi_split under canonical F11 (school_finance); consumes SCME and central_payment_connectivity.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_acct_fee_schedules',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Fee Schedules (Accounts bundle entry)',
    canonicalDestinationId: 'school_finance',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Bundle entry mapped to canonical F11 (school_finance).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_acct_payments_psp',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Payments & PSP Split (Accounts bundle entry)',
    canonicalDestinationId: 'school_finance',
    destinationKind: 'optional_capability',
    optionalCapabilityId: 'bursary_psp_multi_split',
    action: 'merged',
    migrationTreatment: 'Bundle entry mapped to canonical F11 (school_finance) + optional bursary_psp_multi_split capability.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_acct_bursary_ledger',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Bursary Ledger (Accounts bundle entry)',
    canonicalDestinationId: 'school_finance',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Bundle entry mapped to canonical F11 (school_finance).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_acct_payroll_expenses',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Payroll & Financial Expenses (Accounts bundle entry)',
    canonicalDestinationId: 'school_finance',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Bundle entry mapped to canonical F11 (school_finance) with explicit CF-HR/F21 payroll integration contract.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_acct_financial_analytics',
    previousSource: 'src/data/bundleArchitectureData.ts',
    previousResponsibility: 'Financial Analytics (Accounts bundle entry)',
    canonicalDestinationId: 'school_finance',
    destinationKind: 'canonical_feature',
    action: 'merged',
    migrationTreatment: 'Bundle entry mapped to canonical F11 (school_finance).',
    allowDirectIndependentProvisioning: false
  },
  // F13 — School Communications
  {
    previousFeatureId: 'whatsapp_sms_broadcast',
    previousSource: 'src/data/applicationRegistryData.ts',
    previousResponsibility: 'WhatsApp / SMS Broadcast',
    canonicalDestinationId: 'school_communications',
    destinationKind: 'canonical_feature',
    action: 'renamed',
    migrationTreatment: 'Standardised as F13 (school_communications) consuming CMAG (central_messaging).',
    allowDirectIndependentProvisioning: false
  },
  // F14–F15 — Gate Security & Campus Logistics (including retired F15–F17 legacy logistics IDs)
  {
    previousFeatureId: 'feat_logistics_support',
    previousSource: 'src/data/applicationRegistryData.ts',
    previousResponsibility: 'Monolithic umbrella Logistics Support (draft stub)',
    canonicalDestinationId: 'campus_logistics',
    destinationKind: 'canonical_feature',
    action: 'deprecated_umbrella',
    migrationTreatment: 'Deprecated monolithic umbrella; replaced by Logistics Support Suite expanding strictly to F14 (gate_security_pickup) and F15 (campus_logistics) with independently selectable child capabilities. Blocked from independent provisioning.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_campus_logistics',
    previousSource: 'server/cfipre/canonical15FeatureManifest.ts',
    previousResponsibility: 'Legacy Campus Logistics alias',
    canonicalDestinationId: 'campus_logistics',
    destinationKind: 'canonical_feature',
    action: 'renamed',
    migrationTreatment: 'Standardised as F15 (campus_logistics); child capabilities must be explicitly selected.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_logistics_gate_security',
    previousSource: 'src/data/applicationRegistryData.ts & bundleArchitectureData.ts & remediatedFeatureTemplates.ts',
    previousResponsibility: 'Gate Security & Guardian Pickup Scanner',
    canonicalDestinationId: 'gate_security_pickup',
    destinationKind: 'canonical_feature',
    action: 'renamed',
    migrationTreatment: 'Standardised as F14 (gate_security_pickup).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'digital_library',
    previousSource: 'Legacy F1–F17 Canonical Feature Architecture (old F15)',
    previousResponsibility: 'Digital Library & Learning Resources (retired top-level feature ID)',
    canonicalDestinationId: 'campus_logistics',
    destinationKind: 'child_capability',
    childCapabilityId: 'digital_library',
    optionalCapabilityId: 'digital_library',
    action: 'consolidated_child_capability',
    migrationTreatment: 'Consolidated into F15 (campus_logistics) child capability digital_library. Existing installations migrate strictly to campus_logistics + [digital_library] without enabling other logistics capabilities.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'boarding_hostel',
    previousSource: 'Legacy F1–F17 Canonical Feature Architecture (old F16)',
    previousResponsibility: 'Boarding & Hostel Management (retired top-level feature ID)',
    canonicalDestinationId: 'campus_logistics',
    destinationKind: 'child_capability',
    childCapabilityId: 'boarding_hostel',
    optionalCapabilityId: 'boarding_hostel',
    action: 'consolidated_child_capability',
    migrationTreatment: 'Consolidated into F15 (campus_logistics) child capability boarding_hostel. Existing installations migrate strictly to campus_logistics + [boarding_hostel] without enabling other logistics capabilities.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'school_transport',
    previousSource: 'Legacy F1–F17 Canonical Feature Architecture (old F17)',
    previousResponsibility: 'School Transport & Fleet Management (retired top-level feature ID)',
    canonicalDestinationId: 'campus_logistics',
    destinationKind: 'child_capability',
    childCapabilityId: 'school_transport',
    optionalCapabilityId: 'school_transport',
    action: 'consolidated_child_capability',
    migrationTreatment: 'Consolidated into F15 (campus_logistics) child capability school_transport. Existing installations migrate strictly to campus_logistics + [school_transport] without enabling other logistics capabilities or live GPS telemetry.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_logistics_elibrary',
    previousSource: 'src/data/applicationRegistryData.ts & bundleArchitectureData.ts & remediatedFeatureTemplates.ts',
    previousResponsibility: 'Digital Library & Resource Repository',
    canonicalDestinationId: 'campus_logistics',
    destinationKind: 'child_capability',
    childCapabilityId: 'digital_library',
    optionalCapabilityId: 'digital_library',
    action: 'consolidated_child_capability',
    migrationTreatment: 'Consolidated into F15 (campus_logistics) child capability digital_library.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_library_management',
    previousSource: 'server/cfipre/canonical15FeatureManifest.ts',
    previousResponsibility: 'Legacy Library Management alias',
    canonicalDestinationId: 'campus_logistics',
    destinationKind: 'child_capability',
    childCapabilityId: 'digital_library',
    optionalCapabilityId: 'digital_library',
    action: 'consolidated_child_capability',
    migrationTreatment: 'Consolidated into F15 (campus_logistics) child capability digital_library.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_logistics_boarding_house',
    previousSource: 'src/data/applicationRegistryData.ts & bundleArchitectureData.ts & remediatedFeatureTemplates.ts',
    previousResponsibility: 'Boarding House & Hostel Management',
    canonicalDestinationId: 'campus_logistics',
    destinationKind: 'child_capability',
    childCapabilityId: 'boarding_hostel',
    optionalCapabilityId: 'boarding_hostel',
    action: 'consolidated_child_capability',
    migrationTreatment: 'Consolidated into F15 (campus_logistics) child capability boarding_hostel.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_hostel_boarding',
    previousSource: 'server/cfipre/canonical15FeatureManifest.ts',
    previousResponsibility: 'Legacy Hostel & Boarding alias',
    canonicalDestinationId: 'campus_logistics',
    destinationKind: 'child_capability',
    childCapabilityId: 'boarding_hostel',
    optionalCapabilityId: 'boarding_hostel',
    action: 'consolidated_child_capability',
    migrationTreatment: 'Consolidated into F15 (campus_logistics) child capability boarding_hostel.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_logistics_transportation',
    previousSource: 'src/data/applicationRegistryData.ts & bundleArchitectureData.ts & remediatedFeatureTemplates.ts',
    previousResponsibility: 'Transportation & Route Management',
    canonicalDestinationId: 'campus_logistics',
    destinationKind: 'child_capability',
    childCapabilityId: 'school_transport',
    optionalCapabilityId: 'school_transport',
    action: 'consolidated_child_capability',
    migrationTreatment: 'Consolidated into F15 (campus_logistics) child capability school_transport.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_school_transport',
    previousSource: 'server/cfipre/canonical15FeatureManifest.ts',
    previousResponsibility: 'Legacy School Transport alias',
    canonicalDestinationId: 'campus_logistics',
    destinationKind: 'child_capability',
    childCapabilityId: 'school_transport',
    optionalCapabilityId: 'school_transport',
    action: 'consolidated_child_capability',
    migrationTreatment: 'Consolidated into F15 (campus_logistics) child capability school_transport.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_gps_telemetry',
    previousSource: 'server/cfipre/canonical15FeatureManifest.ts',
    previousResponsibility: 'Legacy GPS & Vehicle Telemetry alias',
    canonicalDestinationId: 'campus_logistics',
    destinationKind: 'child_capability',
    childCapabilityId: 'central_vehicle_tracking_integration',
    optionalCapabilityId: 'central_vehicle_tracking_integration',
    action: 'consolidated_child_capability',
    migrationTreatment: 'Consolidated into F15 (campus_logistics) child capability central_vehicle_tracking_integration (disabled by default; readiness-gated on central_vehicle_tracking).',
    allowDirectIndependentProvisioning: false
  },
  // 4 Platform Services Migrated Out of School Feature Registry to Central Shared Services
  {
    previousFeatureId: 'feat_central_storage_services',
    previousSource: 'src/data/applicationRegistryData.ts & remediatedFeatureTemplates.ts',
    previousResponsibility: 'Central Storage Services (previously registered as feature)',
    canonicalDestinationId: 'central_storage',
    destinationKind: 'central_service',
    action: 'migrated_to_central_service',
    migrationTreatment: 'Reclassified as platform-owned Central Shared Service (central_storage); consumed via service contracts, never provisioned as a school-owned feature.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_payment_provider_connectivity',
    previousSource: 'src/data/applicationRegistryData.ts & remediatedFeatureTemplates.ts',
    previousResponsibility: 'Payment Provider Connectivity (previously registered as feature)',
    canonicalDestinationId: 'central_payment_connectivity',
    destinationKind: 'central_service',
    action: 'migrated_to_central_service',
    migrationTreatment: 'Reclassified as platform-owned Central Shared Service (central_payment_connectivity); consumed by F11.',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_custom_domain_whitelabel',
    previousSource: 'src/data/applicationRegistryData.ts & remediatedFeatureTemplates.ts',
    previousResponsibility: 'Custom Domain & White-label (previously registered as feature)',
    canonicalDestinationId: 'central_custom_domain_whitelabel',
    destinationKind: 'central_service',
    action: 'migrated_to_central_service',
    migrationTreatment: 'Reclassified as platform-owned Central Shared Service (central_custom_domain_whitelabel).',
    allowDirectIndependentProvisioning: false
  },
  {
    previousFeatureId: 'feat_hybrid_edge_synchronisation',
    previousSource: 'src/data/applicationRegistryData.ts & remediatedFeatureTemplates.ts',
    previousResponsibility: 'Hybrid Edge Synchronisation (previously registered as feature)',
    canonicalDestinationId: 'central_hybrid_edge_sync',
    destinationKind: 'central_service',
    action: 'migrated_to_central_service',
    migrationTreatment: 'Reclassified as platform-owned Central Shared Service (central_hybrid_edge_sync).',
    allowDirectIndependentProvisioning: false
  }
];

// ============================================================================
// AUTHORITATIVE LOOKUP, RESOLUTION & EVIDENCE-BASED READINESS EVALUATOR
// ============================================================================

const CANONICAL_FEATURE_MAP = new Map<CanonicalFeatureOrFoundationId, CanonicalFeatureDefinition>(
  ALL_CANONICAL_FEATURES_AND_FOUNDATION.map(f => [f.canonicalId, f])
);

const CANONICAL_SUITE_MAP = new Map<CanonicalFeatureSuiteId, CanonicalFeatureSuiteDefinition>(
  CANONICAL_FEATURE_SUITES.map(s => [s.suiteId, s])
);

const CANONICAL_CENTRAL_SERVICE_MAP = new Map<CanonicalCentralServiceId, CanonicalCentralServiceDefinition>(
  CANONICAL_CENTRAL_SERVICES.map(s => [s.serviceId, s])
);

const CANONICAL_APP_MAP = new Map<CanonicalApplicationId, CanonicalApplicationOwnershipDefinition>(
  CANONICAL_APPLICATION_OWNERSHIP_MAP.map(a => [a.appId, a])
);

const RETIRED_FEATURE_MAP = new Map<string, RetiredFeatureConsolidationEntry>(
  RETIRED_FEATURE_CONSOLIDATION_MAP.map(e => [e.previousFeatureId, e])
);

const CAMPUS_LOGISTICS_CHILD_MAP = new Map<CampusLogisticsCapabilityId, CanonicalChildCapabilityDefinition>(
  CAMPUS_LOGISTICS_CHILD_CAPABILITIES.map(c => [c.capabilityId, c])
);

export function getCanonicalFeatureDefinition(id: string): CanonicalFeatureDefinition | undefined {
  return CANONICAL_FEATURE_MAP.get(id as CanonicalFeatureOrFoundationId);
}

export function getCampusLogisticsChildCapability(
  id: string
): CanonicalChildCapabilityDefinition | undefined {
  return CAMPUS_LOGISTICS_CHILD_MAP.get(id as CampusLogisticsCapabilityId);
}

export function getCanonicalFeatureSuite(id: string): CanonicalFeatureSuiteDefinition | undefined {
  return CANONICAL_SUITE_MAP.get(id as CanonicalFeatureSuiteId);
}

export function getCanonicalCentralServiceDefinition(id: string): CanonicalCentralServiceDefinition | undefined {
  return CANONICAL_CENTRAL_SERVICE_MAP.get(id as CanonicalCentralServiceId);
}

export function getCanonicalApplicationOwnership(appId: string): CanonicalApplicationOwnershipDefinition | undefined {
  return CANONICAL_APP_MAP.get(appId as CanonicalApplicationId);
}

export function getRetiredFeatureConsolidation(id: string): RetiredFeatureConsolidationEntry | undefined {
  return RETIRED_FEATURE_MAP.get(id);
}

export type { CanonicalIdResolution };

export function resolveToCanonicalIdentity(inputId: string): CanonicalIdResolution {
  const trimmed = inputId.trim();
  if (trimmed === CANONICAL_FOUNDATION_ID) {
    return {
      inputId: trimmed,
      found: true,
      canonicalId: CANONICAL_FOUNDATION_ID,
      destinationKind: 'foundation',
      wasRetiredAlias: false,
      independentProvisioningProhibited: false
    };
  }
  if (CANONICAL_FEATURE_MAP.has(trimmed as CanonicalFeatureOrFoundationId)) {
    return {
      inputId: trimmed,
      found: true,
      canonicalId: trimmed as CanonicalFeatureOrFoundationId,
      destinationKind: 'canonical_feature',
      wasRetiredAlias: false,
      independentProvisioningProhibited: false
    };
  }
  const byCode = ALL_CANONICAL_FEATURES_AND_FOUNDATION.find(f => f.code === trimmed.toUpperCase());
  if (byCode) {
    return {
      inputId: trimmed,
      found: true,
      canonicalId: byCode.canonicalId,
      destinationKind: byCode.kind === 'mandatory_foundation' ? 'foundation' : 'canonical_feature',
      wasRetiredAlias: false,
      independentProvisioningProhibited: false
    };
  }
  if (CANONICAL_CENTRAL_SERVICE_MAP.has(trimmed as CanonicalCentralServiceId)) {
    return {
      inputId: trimmed,
      found: true,
      canonicalId: trimmed as CanonicalCentralServiceId,
      destinationKind: 'central_service',
      wasRetiredAlias: false,
      independentProvisioningProhibited: true,
      compatibilityWarning: `'${trimmed}' is a platform-owned Central Shared Service and cannot be independently provisioned as a school feature.`
    };
  }
  const retired = RETIRED_FEATURE_MAP.get(trimmed);
  if (retired) {
    const childSuffix = retired.childCapabilityId
      ? ` (child capability '${retired.childCapabilityId}')`
      : retired.optionalCapabilityId
        ? ` (optional capability '${retired.optionalCapabilityId}')`
        : '';
    return {
      inputId: trimmed,
      found: true,
      canonicalId: retired.canonicalDestinationId,
      destinationKind: retired.destinationKind,
      ...(retired.childCapabilityId ? { childCapabilityId: retired.childCapabilityId } : {}),
      ...(retired.optionalCapabilityId ? { optionalCapabilityId: retired.optionalCapabilityId } : {}),
      wasRetiredAlias: true,
      independentProvisioningProhibited: true,
      compatibilityWarning: `Legacy identifier '${trimmed}' is retired and prohibited from independent provisioning; resolves to canonical destination '${retired.canonicalDestinationId}'${childSuffix}.`,
      consolidationEntry: retired
    };
  }
  return {
    inputId: trimmed,
    found: false,
    canonicalId: null,
    destinationKind: 'unknown',
    wasRetiredAlias: false,
    independentProvisioningProhibited: true
  };
}

const EVIDENCE_KEYS: ReadonlyArray<keyof FeatureReadinessEvidence> = [
  'functionalImplementation',
  'configurationSchema',
  'databaseMigration',
  'tenantIsolationTests',
  'iamIntegration',
  'centralServiceIntegration',
  'provisioningTests',
  'failureHandlingTests',
  'securityTests',
  'acceptanceTests',
  'operationalReadiness'
];

/**
 * Authoritative Evidence-Based Readiness Evaluation (Part 8).
 *
 * CRITICAL RULE: `publishedFlag: true` and `provisionableFlag: true` NEVER bypass missing evidence.
 * A feature is production-ready and provisionable ONLY when all required evidence items are verified
 * and its lifecycle is not deprecated.
 */
export function evaluateCanonicalFeatureEvidenceReadiness(
  feature: CanonicalFeatureDefinition
): DerivedCanonicalReadiness {
  const ev = feature.readinessEvidence;
  const missingEvidenceKeys: string[] = [];
  const blockingReasons: string[] = [];

  for (const key of EVIDENCE_KEYS) {
    const item = ev[key];
    if (!item || !item.verified || item.artifacts.length === 0) {
      missingEvidenceKeys.push(key);
      blockingReasons.push(`Missing verified readiness evidence for '${key}'.`);
    }
  }

  let derivedLifecycleStage: CanonicalFeatureLifecycleStage = 'registered';
  if (feature.declaredLifecycleStage === 'deprecated') {
    derivedLifecycleStage = 'deprecated';
    blockingReasons.push(`Feature '${feature.canonicalId}' is deprecated and blocked from new provisioning.`);
  } else if (!ev.functionalImplementation.verified) {
    derivedLifecycleStage = feature.declaredLifecycleStage === 'draft' ? 'draft' : 'registered';
  } else if (!ev.configurationSchema.verified || !ev.databaseMigration.verified) {
    derivedLifecycleStage = 'implemented';
  } else if (!ev.provisioningTests.verified) {
    derivedLifecycleStage = 'template_available';
  } else if (!ev.acceptanceTests.verified || !ev.tenantIsolationTests.verified || !ev.iamIntegration.verified || !ev.securityTests.verified || !ev.failureHandlingTests.verified) {
    derivedLifecycleStage = 'provisioning_configured';
  } else if (!ev.operationalReadiness.verified || !ev.centralServiceIntegration.verified) {
    derivedLifecycleStage = 'acceptance_tests_passed';
  } else {
    derivedLifecycleStage =
      feature.declaredLifecycleStage === 'active' ||
      feature.declaredLifecycleStage === 'provisioned' ||
      feature.declaredLifecycleStage === 'provisionable'
        ? feature.declaredLifecycleStage
        : 'production_approved';
  }

  const allEvidenceVerified = missingEvidenceKeys.length === 0;
  const notDeprecated = feature.declaredLifecycleStage !== 'deprecated';
  const productionReady = allEvidenceVerified && notDeprecated;
  const productionProvisioningAllowed =
    productionReady &&
    (derivedLifecycleStage === 'production_approved' ||
      derivedLifecycleStage === 'provisionable' ||
      derivedLifecycleStage === 'provisioned' ||
      derivedLifecycleStage === 'active');

  const flagBypassPrevented =
    (feature.publishedFlag || feature.provisionableFlag) && !productionProvisioningAllowed;

  if (flagBypassPrevented) {
    blockingReasons.push(
      `Registry flags (published=${feature.publishedFlag}, provisionable=${feature.provisionableFlag}) cannot bypass incomplete readiness evidence.`
    );
  }

  return {
    canonicalId: feature.canonicalId,
    derivedLifecycleStage,
    productionReady,
    productionProvisioningAllowed,
    evidenceScore: {
      verified: EVIDENCE_KEYS.length - missingEvidenceKeys.length,
      total: EVIDENCE_KEYS.length
    },
    missingEvidenceKeys,
    flagBypassPrevented,
    blockingReasons
  };
}

/**
 * Independent evidence-based readiness evaluation for an F15 Campus Logistics child capability.
 * Never inherits readiness automatically from parent campus_logistics or sibling capabilities.
 */
export function evaluateChildCapabilityEvidenceReadiness(
  capability: CanonicalChildCapabilityDefinition
): DerivedChildCapabilityReadiness {
  const ev = capability.readinessEvidence;
  const missingEvidenceKeys: string[] = [];
  const blockingReasons: string[] = [];

  for (const key of EVIDENCE_KEYS) {
    const item = ev[key];
    if (!item || !item.verified || item.artifacts.length === 0) {
      missingEvidenceKeys.push(key);
      blockingReasons.push(
        `Child capability '${capability.capabilityId}' missing verified readiness evidence for '${key}'${item?.notes ? ` (${item.notes})` : ''}.`
      );
    }
  }

  for (const cdep of capability.centralServiceDependencies) {
    if (cdep.mode === 'mandatory') {
      const svc = getCanonicalCentralServiceDefinition(cdep.serviceId);
      if (!svc || !svc.actuallyOperational || svc.operationalStatus === 'planned_deferred') {
        blockingReasons.push(
          `Child capability '${capability.capabilityId}' requires central service '${cdep.serviceId}', which is '${svc?.operationalStatus ?? 'unknown'}' and not operational.`
        );
      }
    }
  }

  let derivedLifecycleStage: CanonicalFeatureLifecycleStage = 'registered';
  if (capability.operationalStatus === 'readiness_gated_deferred') {
    derivedLifecycleStage = 'implemented';
  } else if (missingEvidenceKeys.length === 0 && blockingReasons.length === 0) {
    derivedLifecycleStage = 'provisionable';
  } else if (ev.functionalImplementation.verified) {
    derivedLifecycleStage = 'implemented';
  }

  const productionReady = missingEvidenceKeys.length === 0 && blockingReasons.length === 0 && capability.operationalStatus === 'provisionable';

  return {
    parentFeatureId: capability.parentFeatureId,
    capabilityId: capability.capabilityId,
    operationalStatus: capability.operationalStatus,
    derivedLifecycleStage,
    productionReady,
    productionProvisioningAllowed: productionReady,
    evidenceScore: {
      verified: EVIDENCE_KEYS.length - missingEvidenceKeys.length,
      total: EVIDENCE_KEYS.length
    },
    missingEvidenceKeys,
    blockingReasons: [...new Set(blockingReasons)]
  };
}

export function validateCanonicalFeatureConfiguration(
  featureId: string,
  settings: unknown
): CanonicalFeatureConfigValidationResult {
  const def = getCanonicalFeatureDefinition(featureId);
  if (!def) {
    return { valid: false, errors: [`Unknown canonical feature '${featureId}'.`] };
  }
  return def.validateConfiguration(settings);
}

export function validateCampusLogisticsChildConfiguration(
  capabilityId: string,
  settings: unknown
): CanonicalFeatureConfigValidationResult {
  const cap = getCampusLogisticsChildCapability(capabilityId);
  if (!cap) {
    return { valid: false, errors: [`Unsupported Campus Logistics child capability '${capabilityId}'.`] };
  }
  return cap.validateConfiguration(settings);
}

/**
 * Authoritative Parent + Child Feature Entitlement Evaluator.
 *
 * Enforces:
 *  1. Legacy entitlements (e.g. digital_library, boarding_hostel, school_transport, feat_logistics_*)
 *     resolve strictly to parent 'campus_logistics' + ONLY the matching child capability.
 *  2. Entitlement to parent 'campus_logistics' alone does NOT auto-activate any child capability.
 *  3. Each child capability is checked independently; unentitled child capabilities cannot activate.
 *  4. Unentitled requested parent features are denied cleanly.
 */
export function evaluateCanonicalFeatureEntitlements(
  request: FeatureEntitlementEvaluationRequest
): FeatureEntitlementEvaluationResult {
  const entitledFeaturesSet = new Set<CanonicalFeatureOrFoundationId>();
  const entitledChildCapsSet = new Set<CampusLogisticsCapabilityId>();
  const legacyChildSources = new Map<CampusLogisticsCapabilityId, string[]>();
  const legacyEntitlementMigrations: FeatureEntitlementEvaluationResult['legacyEntitlementMigrations'] = [];
  const errors: string[] = [];

  for (const rawGrant of request.entitledFeatures) {
    const res = resolveToCanonicalIdentity(rawGrant);
    if (!res.found || !res.canonicalId || res.destinationKind === 'central_service') {
      continue;
    }
    const fid = res.canonicalId as CanonicalFeatureOrFoundationId;
    entitledFeaturesSet.add(fid);
    if (res.wasRetiredAlias) {
      legacyEntitlementMigrations.push({
        legacyFeatureId: res.inputId,
        canonicalFeatureId: fid,
        ...(res.childCapabilityId ? { childCapabilityId: res.childCapabilityId } : {}),
        warning: res.compatibilityWarning || `Legacy entitlement '${res.inputId}' migrated to '${fid}'.`
      });
    }
    if (res.childCapabilityId) {
      entitledChildCapsSet.add(res.childCapabilityId);
      const list = legacyChildSources.get(res.childCapabilityId) ?? [];
      if (!list.includes(res.inputId)) list.push(res.inputId);
      legacyChildSources.set(res.childCapabilityId, list);
    }
  }

  for (const rawChild of request.entitledChildCapabilities?.campus_logistics ?? []) {
    const trimmed = rawChild.trim();
    if (isCampusLogisticsCapabilityId(trimmed)) {
      entitledChildCapsSet.add(trimmed);
      entitledFeaturesSet.add('campus_logistics');
    }
  }

  const requestedCanonicalFeatures = new Set<CanonicalFeatureOrFoundationId>();
  const requestedChildCaps = new Set<CampusLogisticsCapabilityId>();
  const deniedFeatures: FeatureEntitlementEvaluationResult['deniedFeatures'] = [];
  const deniedChildCapabilities: FeatureEntitlementEvaluationResult['deniedChildCapabilities'] = [];

  for (const rawReq of request.requestedFeatures) {
    const res = resolveToCanonicalIdentity(rawReq);
    if (!res.found || !res.canonicalId || res.destinationKind === 'central_service') {
      const reason = `Requested feature '${rawReq}' is not a valid canonical school feature.`;
      deniedFeatures.push({ inputId: rawReq, canonicalId: res.canonicalId, reason });
      errors.push(reason);
      continue;
    }
    const fid = res.canonicalId as CanonicalFeatureOrFoundationId;
    requestedCanonicalFeatures.add(fid);
    if (res.childCapabilityId) {
      requestedChildCaps.add(res.childCapabilityId);
    }
  }

  for (const rawChildReq of request.requestedCampusLogisticsCapabilities ?? []) {
    const trimmed = rawChildReq.trim();
    if (!isCampusLogisticsCapabilityId(trimmed)) {
      const reason = `Unsupported Campus Logistics child capability '${trimmed}'.`;
      deniedChildCapabilities.push({ parentFeatureId: 'campus_logistics', capabilityId: trimmed, reason });
      errors.push(reason);
      continue;
    }
    requestedCanonicalFeatures.add('campus_logistics');
    requestedChildCaps.add(trimmed);
  }

  const activatedFeatures: CanonicalFeatureOrFoundationId[] = [];
  for (const fid of requestedCanonicalFeatures) {
    if (fid === CANONICAL_FOUNDATION_ID || entitledFeaturesSet.has(fid)) {
      activatedFeatures.push(fid);
    } else {
      const reason = `School is not entitled to feature '${fid}'.`;
      deniedFeatures.push({ inputId: fid, canonicalId: fid, reason });
      errors.push(reason);
    }
  }

  const activatedCampusLogisticsCapabilities: CampusLogisticsCapabilityId[] = [];
  const childCapabilityStatuses: ChildCapabilityEntitlementStatus[] = [];

  for (const capId of CAMPUS_LOGISTICS_CAPABILITY_IDS) {
    const requested = requestedChildCaps.has(capId);
    const entitled = entitledFeaturesSet.has('campus_logistics') && entitledChildCapsSet.has(capId);
    let activated = false;
    let blockingReason: string | undefined;

    if (requested) {
      if (!entitledFeaturesSet.has('campus_logistics')) {
        blockingReason = `School lacks parent entitlement for 'campus_logistics' required by child capability '${capId}'.`;
        deniedChildCapabilities.push({ parentFeatureId: 'campus_logistics', capabilityId: capId, reason: blockingReason });
        errors.push(blockingReason);
      } else if (!entitledChildCapsSet.has(capId)) {
        blockingReason = `School is not entitled to Campus Logistics child capability '${capId}' (parent 'campus_logistics' entitlement alone never auto-activates child capabilities).`;
        deniedChildCapabilities.push({ parentFeatureId: 'campus_logistics', capabilityId: capId, reason: blockingReason });
        errors.push(blockingReason);
      } else {
        activated = true;
        activatedCampusLogisticsCapabilities.push(capId);
      }
    }

    childCapabilityStatuses.push({
      parentFeatureId: 'campus_logistics',
      capabilityId: capId,
      requested,
      entitled,
      activated,
      resolvedFromLegacyIds: legacyChildSources.get(capId) ?? [],
      ...(blockingReason ? { blockingReason } : {})
    });
  }

  return {
    allowed: errors.length === 0 && deniedFeatures.length === 0 && deniedChildCapabilities.length === 0,
    normalizedEntitledFeatures: [...entitledFeaturesSet],
    normalizedEntitledCampusLogisticsCapabilities: [...entitledChildCapsSet],
    activatedFeatures,
    activatedCampusLogisticsCapabilities,
    deniedFeatures,
    deniedChildCapabilities,
    childCapabilityStatuses,
    legacyEntitlementMigrations,
    errors: [...new Set(errors)]
  };
}

export interface QuestionBankContentProvisioningFeatureSpec {
  readonly featureId: 'school_question_bank_content_provisioning';
  readonly displayName: 'Question Bank & Content Provisioning';
  readonly parentCanonicalFeatureId: 'question_bank_assessment';
  readonly defaultEnabled: false;
  readonly optional: true;
  readonly supportedModes: readonly ['school_owned_textbooks', 'central_ai_textbook_bank'];
  readonly mutuallyExclusiveModes: true;
  readonly supportedStorageArrangements: readonly ['none', 'additional_managed_storage', 'school_owned_external_backup'];
  readonly requiredMigrations: readonly number[];
  readonly apiPrefix: '/api/v1/question-bank/provisioning';
}

export const QUESTION_BANK_CONTENT_PROVISIONING_FEATURE_SPEC: QuestionBankContentProvisioningFeatureSpec = {
  featureId: 'school_question_bank_content_provisioning',
  displayName: 'Question Bank & Content Provisioning',
  parentCanonicalFeatureId: 'question_bank_assessment',
  defaultEnabled: false,
  optional: true,
  supportedModes: ['school_owned_textbooks', 'central_ai_textbook_bank'],
  mutuallyExclusiveModes: true,
  supportedStorageArrangements: ['none', 'additional_managed_storage', 'school_owned_external_backup'],
  requiredMigrations: getCanonicalMigrationsForFeature('question_bank_assessment'),
  apiPrefix: '/api/v1/question-bank/provisioning'
} as const;

export function validateQuestionBankContentProvisioningConfig(
  config: unknown
): CanonicalFeatureConfigValidationResult {
  const errors: string[] = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { valid: false, errors: ['Question Bank & Content Provisioning configuration must be an object.'] };
  }
  const obj = config as Record<string, unknown>;
  const secretKeyPattern = /(password|secret|apikey|api_key|privatekey|private_key|access_token|refresh_token|bearer)/i;
  for (const key of Object.keys(obj)) {
    if (secretKeyPattern.test(key)) {
      errors.push(`Question Bank & Content Provisioning configuration must not embed secret key '${key}'.`);
    }
  }
  const enabled = obj.enabled === true;
  if (obj.sourceMode !== undefined) {
    if (obj.sourceMode !== 'school_owned_textbooks' && obj.sourceMode !== 'central_ai_textbook_bank') {
      errors.push(
        `Invalid sourceMode '${String(obj.sourceMode)}'. Must be mutually exclusive 'school_owned_textbooks' or 'central_ai_textbook_bank'.`
      );
    }
  } else if (enabled) {
    errors.push('Enabled Question Bank & Content Provisioning requires an explicit sourceMode.');
  }
  if (Array.isArray(obj.sourceModes) && obj.sourceModes.length > 1) {
    errors.push('Primary content-source modes are mutually exclusive; a school cannot select both Mode A and Mode B simultaneously.');
  }
  if (obj.storageArrangement !== undefined) {
    if (
      obj.storageArrangement !== 'none' &&
      obj.storageArrangement !== 'additional_managed_storage' &&
      obj.storageArrangement !== 'school_owned_external_backup'
    ) {
      errors.push(`Invalid storageArrangement '${String(obj.storageArrangement)}'.`);
    }
  }
  if (enabled && obj.sourceMode === 'school_owned_textbooks' && obj.storageArrangement === 'additional_managed_storage') {
    const storageEntitlement = obj.managedStorageEntitlement as Record<string, unknown> | undefined;
    if (!storageEntitlement || storageEntitlement.costAcknowledged !== true) {
      errors.push('Additional managed textbook storage requires explicit proprietor cost and entitlement acknowledgement.');
    }
  }
  if (enabled && obj.sourceMode === 'central_ai_textbook_bank') {
    const aiEntitlement = obj.aiEntitlement as Record<string, unknown> | undefined;
    if (aiEntitlement && aiEntitlement.maxTotalInitialQuestions !== undefined) {
      const cap = Number(aiEntitlement.maxTotalInitialQuestions);
      if (!Number.isInteger(cap) || cap < 1 || cap > 2000) {
        errors.push('aiEntitlement.maxTotalInitialQuestions must be an integer between 1 and 2000.');
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

export const CANONICAL_ARCHITECTURE_SUMMARY = {
  mandatoryFoundationCount: 1,
  canonicalSchoolFeatureCount: CANONICAL_SCHOOL_FEATURE_IDS.length,
  totalActiveCanonicalCount: 1 + CANONICAL_SCHOOL_FEATURE_IDS.length,
  campusLogisticsChildCapabilityCount: CAMPUS_LOGISTICS_CAPABILITY_IDS.length,
  canonicalSuiteCount: CANONICAL_FEATURE_SUITE_IDS.length,
  canonicalCentralServiceCount: CANONICAL_CENTRAL_SERVICE_IDS.length,
  canonicalApplicationCount: CANONICAL_APPLICATION_IDS.length,
  retiredConsolidatedEntryCount: RETIRED_FEATURE_CONSOLIDATION_MAP.length
} as const;
