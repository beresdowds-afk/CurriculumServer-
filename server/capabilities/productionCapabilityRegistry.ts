// The /api/v1 lockdown stays fail-closed: a route is served only when its
// capability is ready and carries the required operational evidence.
export type CapabilityState =
  | 'not_started'
  | 'implemented'
  | 'configured'
  | 'ready'
  | 'degraded'
  | 'disabled';

export type CapabilityAuthentication =
  | 'none'
  | 'platform_administrator'
  | 'central_customer_session'
  | 'tenant_user_session'
  | 'invitation_token';

export type CapabilityTenantContext =
  | 'none'
  | 'transaction_local_tenant'
  | 'control_plane_transaction'
  | 'invitation_token_transaction';

export interface CapabilityRoute {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: RegExp;
}

export interface CapabilityRegistration {
  id: string;
  description: string;
  routes: CapabilityRoute[];
  requiredRepositories: string[];
  requiredMigrations: number[];
  authentication: CapabilityAuthentication;
  authorization: { rule: string; permissions: string[] };
  tenantContext: CapabilityTenantContext;
  // Test files that prove the capability end to end. Required to enable.
  acceptanceTests: string[];
  readinessEvidence: readonly string[];
  state: CapabilityState;
}

const exact = (...paths: string[]) => new RegExp(`^(?:${paths.map(p => p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})$`);
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const uuidPath = (suffix = '') => new RegExp(`^/schools/me/students/${uuid}${suffix}$`, 'i');
const classUuidPath = () => new RegExp(`^/schools/me/classes/${uuid}$`, 'i');
const staffUuidPath = () => new RegExp(`^/schools/me/staff/${uuid}$`, 'i');

export const PRODUCTION_CAPABILITIES: readonly CapabilityRegistration[] = [
  {
    id: 'platform_liveness',
    description: 'Liveness, readiness, and bounded dependency health endpoints.',
    routes: [
      { method: 'GET', path: exact('/health', '/readyz', '/readiness', '/health/dependencies', '/agent/health', '/agent/ready', '/flow/status') }
    ],
    requiredRepositories: [],
    requiredMigrations: [],
    authentication: 'none',
    authorization: { rule: 'public', permissions: [] },
    tenantContext: 'none',
    acceptanceTests: ['server/db/readiness.test.ts', 'server/p3SecurityIntegrity.test.ts'],
    readinessEvidence: ['static_health_handlers', 'distinct_liveness_readiness_dependency_probes'],
    state: 'ready'
  },
  {
    id: 'persistent_pwa_sync',
    description: 'Authenticated, tenant-scoped, idempotent PostgreSQL persistent synchronization endpoints.',
    routes: [
      { method: 'GET', path: exact('/sync/status', '/sync/poll') },
      { method: 'POST', path: exact('/sync/push') }
    ],
    requiredRepositories: ['PersistentSyncService'],
    requiredMigrations: [63],
    authentication: 'tenant_user_session',
    authorization: { rule: 'tenant_member', permissions: ['sync.read', 'sync.write'] },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/p3SecurityIntegrity.test.ts'],
    readinessEvidence: ['postgresql_persistent_sync_mutations_and_checkpoints_force_rls'],
    state: 'ready'
  },
  {
    id: 'p3_security_readiness',
    description: 'Platform administrator machine-readable 15-check Priority 3 production security and operational readiness report.',
    routes: [
      { method: 'GET', path: exact('/server/admin/readiness/p3') }
    ],
    requiredRepositories: ['P3ProductionReadinessEvaluator'],
    requiredMigrations: [60, 63],
    authentication: 'platform_administrator',
    authorization: { rule: 'platform_administrator', permissions: [] },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: ['server/p3SecurityIntegrity.test.ts'],
    readinessEvidence: ['p3_15_check_machine_readable_readiness_evaluator'],
    state: 'ready'
  },
  {
    id: 'curriculum_reference',
    description: 'Read-only platform curriculum reference data.',
    routes: [
      { method: 'GET', path: exact('/curriculum', '/curriculum/stats', '/curriculum/subjects') },
      { method: 'GET', path: /^\/curriculum\/subject\/[A-Za-z0-9_-]+$/ }
    ],
    requiredRepositories: [],
    requiredMigrations: [],
    authentication: 'none',
    authorization: { rule: 'public_reference_data', permissions: [] },
    tenantContext: 'none',
    acceptanceTests: ['server/capabilities/productionCapabilityRegistry.test.ts'],
    readinessEvidence: ['static_reference_data'],
    state: 'ready'
  },
  {
    id: 'central_iam',
    description: 'Centralized identity, Google OIDC, MFA, and public invitation activation endpoints.',
    routes: [
      { method: 'GET', path: exact('/schools/auth/oidc/google/start', '/schools/invitations/preview') },
      { method: 'POST', path: exact(
        '/server/auth/login',
        '/server/auth/verify',
        '/schools/auth/login',
        '/schools/auth/mfa/verify',
        '/schools/auth/oidc/google/callback',
        '/schools/invitations/accept',
        '/flow/auth/login'
      ) }
    ],
    requiredRepositories: ['AuthorizationRepository', 'SchoolProvisioningRepository'],
    requiredMigrations: [5, 6, 7, 8, 9, 10, 34],
    authentication: 'none',
    authorization: { rule: 'public', permissions: [] },
    tenantContext: 'none',
    acceptanceTests: ['server/authorization/iamLifecycle.test.ts', 'server/db/prompt1Administration.test.ts'],
    readinessEvidence: ['postgresql_user_sessions', 'totp_mfa_and_oidc_pkce', 'member_invitation_tokens'],
    state: 'ready'
  },
  {
    id: 'school_provisioning',
    description: 'Platform-administrator school provisioning and invitation activation.',
    routes: [
      { method: 'GET', path: exact('/schools/activation/preview') },
      { method: 'POST', path: exact('/schools/provision', '/schools/activation') },
      { method: 'POST', path: new RegExp(`^/schools/provision/${uuid}/retry$`, 'i') },
      { method: 'GET', path: new RegExp(`^/schools/provision/${uuid}(?:/steps)?$`, 'i') }
    ],
    requiredRepositories: ['SchoolProvisioningRepository', 'AuthorizationRepository'],
    requiredMigrations: [5, 6, 7, 8, 34],
    authentication: 'platform_administrator',
    authorization: { rule: 'platform_administrator_or_invitation_token', permissions: [] },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: ['server/schoolProvisioning.test.ts', 'server/db/prompt1Administration.test.ts'],
    readinessEvidence: ['idempotent_transactional_provisioning', 'durable_workflow_steps', 'outbox_invitation_delivery'],
    state: 'ready'
  },
  {
    id: 'question_bank_scoped_writes',
    description: 'Question Bank and assessment writes requiring principal-bound repositories, instance ownership, teacher scope, and review enforcement.',
    routes: [
      {
        method: 'POST',
        path: exact(
          '/question-bank',
          '/question-bank/categories',
          '/question-bank/seed-past-questions',
          '/question-bank/seed-theory-questions',
          '/question-bank/seed-practical-questions',
          '/question-bank/generate-objective',
          '/question-bank/generate-theory',
          '/question-bank/generate-practical',
          '/question-bank/bulk-import',
          '/question-bank/bulk-import/preview',
          '/assessment-blueprints',
          '/assessments/exams',
          '/assessments/records'
        )
      },
      { method: 'POST', path: /^\/question-bank\/seed-datasets\/[a-z0-9._-]+\/install$/i },
      { method: 'POST', path: new RegExp(`^/assessment-blueprints/${uuid}/construct-exam$`, 'i') },
      { method: 'PATCH', path: new RegExp(`^/question-bank/categories/${uuid}$`, 'i') },
      { method: 'POST', path: new RegExp(`^/question-bank/items/${uuid}/(?:submit|review|archive)$`, 'i') },
      { method: 'DELETE', path: new RegExp(`^/question-bank/items/${uuid}$`, 'i') }
    ],
    requiredRepositories: ['InstanceQuestionBankRepository', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 15, 25, 35, 51, 67, 68],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_resource_scope',
      permissions: ['question_bank.manage', 'question_bank.review', 'assessments.manage']
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/questionBank/instanceQuestionBank.test.ts',
      'server/questionBank/instanceQuestionBankRoutes.integration.test.ts'
    ],
    readinessEvidence: [
      'tenant_and_application_instance_ownership_enforced',
      'conflicting_instance_scope_rejection_and_audit',
      'teacher_subject_class_assignment_scoping',
      'separate_review_approval_and_archival_preservation',
      'postgresql_rls_and_route_integration_tests'
    ],
    state: 'ready'
  },
  {
    id: 'school_finance_fee_policies',
    description: 'School-specific immutable fee policy versions, effective-date resolution, principal approval, and supersession.',
    routes: [
      { method: 'GET', path: exact('/school-finance/schools') },
      { method: 'GET', path: new RegExp(`^/school-finance/schools/${uuid}/fee-policies(?:/effective)?$`, 'i') },
      { method: 'POST', path: new RegExp(`^/school-finance/schools/${uuid}/fee-policies(?:/${uuid}/(?:approve|supersede))?$`, 'i') }
    ],
    requiredRepositories: ['SchoolFinancePolicies', 'AuthorizationRepository'],
    requiredMigrations: [8, 9, 10, 29, 36],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'multi_school_database_permission_and_principal_role_for_approval',
      permissions: [
        'school_finance.policies.read',
        'school_finance.policies.create',
        'school_finance.policies.approve',
        'school_finance.policies.supersede'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/db/schoolFinancePolicies.test.ts',
      'server/db/schoolFinanceRoutes.test.ts',
      'server/db/schoolFinancePolicies.integration.test.ts',
      'src/components/AccountManagementTab.test.tsx'
    ],
    readinessEvidence: [
      'immutable_fee_policy_versions_and_supersessions',
      'effective_policy_resolution_excludes_unapproved_and_superseded',
      'multi_school_principal_approval_enforcement',
      'account_management_ui_non_payment_disclosure'
    ],
    state: 'ready'
  },
  {
    id: 'school_finance_settlement_account_requests',
    description: 'Principal proposals, proprietor governance, and fail-closed OPay/Paystack/Flutterwave verification for school settlement accounts; payment execution remains disabled.',
    routes: [
      { method: 'GET', path: new RegExp(`^/school-finance/schools/${uuid}/settlement-accounts(?:/active|/${uuid}(?:/events)?)?$`, 'i') },
      { method: 'POST', path: new RegExp(`^/school-finance/schools/${uuid}/settlement-accounts(?:/${uuid}/(?:approve|reject|verify|activate|suspend|revoke|replace|verification-callback))?$`, 'i') }
    ],
    requiredRepositories: ['SchoolSettlementAccounts', 'AuthorizationRepository'],
    requiredMigrations: [8, 9, 10, 29, 30, 37],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'multi_school_database_permission_and_principal_or_proprietor_role',
      permissions: [
        'school_finance.settlement.read',
        'school_finance.settlement.request',
        'school_finance.settlement.approve',
        'school_finance.settlement.verify',
        'school_finance.settlement.manage'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/db/schoolSettlementAccounts.test.ts',
      'server/db/schoolFinanceRoutes.test.ts',
      'server/db/schoolFinancePolicies.integration.test.ts'
    ],
    readinessEvidence: [
      'fail_closed_opay_paystack_flutterwave_verification_adapters',
      'encrypted_nuban_and_provider_reference_vault_storage',
      'single_active_default_settlement_account_constraint',
      'signed_idempotent_verification_callbacks_and_immutable_events'
    ],
    state: 'ready'
  },
  {
    id: 'school_identity',
    description: 'Tenant-scoped school institutional identity, profile, status history, departments, academic calendar, configuration, and membership APIs.',
    routes: [
      { method: 'GET', path: exact(
        '/schools/me',
        '/schools/me/config',
        '/schools/me/membership',
        '/schools/me/status-history',
        '/schools/me/departments',
        '/schools/me/academic-sessions'
      ) },
      { method: 'PUT', path: exact('/schools/me', '/schools/me/config') },
      { method: 'PATCH', path: exact('/schools/me') },
      { method: 'PATCH', path: new RegExp(`^/schools/me/departments/${uuid}$`, 'i') },
      { method: 'POST', path: exact('/schools/me/status', '/schools/me/departments', '/schools/me/academic-sessions') },
      { method: 'POST', path: new RegExp(`^/schools/me/academic-sessions/${uuid}/(?:activate|terms)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/schools/me/academic-terms/${uuid}/activate$`, 'i') }
    ],
    requiredRepositories: ['SchoolProvisioningRepository', 'SchoolAdministrationRepository', 'AuthorizationRepository'],
    requiredMigrations: [5, 6, 7, 8, 9, 34],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission',
      permissions: [
        'school.profile.read',
        'school.profile.update',
        'school.configuration.read',
        'school.configuration.manage',
        'membership.read',
        'departments.read',
        'departments.manage',
        'sessions.read',
        'sessions.manage'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/db/prompt1Administration.test.ts', 'server/authorization/middleware.test.ts'],
    readinessEvidence: ['postgresql_school_identity_and_status_history', 'departments_and_academic_calendar_rls'],
    state: 'ready'
  },
  {
    id: 'student_administration',
    description: 'Student directory, admissions workflow, medical profiles, digital ID cards, and guardian management APIs.',
    routes: [
      { method: 'GET', path: exact('/schools/me/students', '/schools/me/admissions', '/schools/me/guardians', '/schools/me/guardians/my-wards') },
      { method: 'POST', path: exact('/schools/me/students', '/schools/me/students/bulk-import', '/schools/me/students/admission-number/next', '/schools/me/admissions', '/schools/me/guardians') },
      { method: 'POST', path: new RegExp(`^/schools/me/admissions/${uuid}/(?:review|enroll)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/schools/me/guardians/${uuid}/(?:verify|students)$`, 'i') },
      { method: 'PATCH', path: new RegExp(`^/schools/me/guardians/${uuid}$`, 'i') },
      { method: 'PATCH', path: new RegExp(`^/schools/me/guardians/${uuid}/students/${uuid}/consent$`, 'i') },
      { method: 'DELETE', path: new RegExp(`^/schools/me/guardians/${uuid}/students/${uuid}$`, 'i') },
      { method: 'GET', path: uuidPath() },
      { method: 'PATCH', path: uuidPath() },
      { method: 'GET', path: uuidPath('/medical') },
      { method: 'PUT', path: uuidPath('/medical') },
      { method: 'GET', path: uuidPath('/digital-id') },
      { method: 'POST', path: uuidPath('/digital-id') },
      { method: 'POST', path: uuidPath('/digital-id/revoke') }
    ],
    requiredRepositories: ['SchoolAdministrationRepository', 'StudentRegistrationExtensionsService'],
    requiredMigrations: [9, 34, 51],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission',
      permissions: [
        'students.read',
        'students.create',
        'students.update',
        'students.medical.read',
        'students.medical.manage',
        'admissions.read',
        'admissions.manage',
        'guardians.read',
        'guardians.manage',
        'guardians.verify'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/db/prompt1Administration.test.ts'],
    readinessEvidence: ['postgresql_student_admissions_medical_digital_id', 'guardian_verification_and_ward_scoping'],
    state: 'ready'
  },
  {
    id: 'class_administration',
    description: 'School class creation and student class assignment APIs.',
    routes: [
      { method: 'GET', path: exact('/schools/me/classes') },
      { method: 'POST', path: exact('/schools/me/classes') },
      { method: 'PATCH', path: classUuidPath() },
      { method: 'POST', path: uuidPath('/class') }
    ],
    requiredRepositories: ['SchoolAdministrationRepository'],
    requiredMigrations: [9, 34],
    authentication: 'tenant_user_session',
    authorization: { rule: 'database_permission', permissions: ['classes.read', 'classes.create', 'classes.update'] },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/db/prompt1Administration.test.ts'],
    readinessEvidence: ['postgresql_classes_and_assignments'],
    state: 'ready'
  },
  {
    id: 'staff_administration',
    description: 'School staff directory, account linking, role appointments, subject allocations, and status transitions.',
    routes: [
      { method: 'GET', path: exact('/schools/me/staff') },
      { method: 'GET', path: staffUuidPath() },
      { method: 'POST', path: exact('/schools/me/staff') },
      { method: 'PATCH', path: staffUuidPath() },
      { method: 'GET', path: new RegExp(`^/schools/me/staff/${uuid}/subject-allocations$`, 'i') },
      { method: 'POST', path: new RegExp(`^/schools/me/staff/${uuid}/(?:link-user|unlink-user|appointments|subject-allocations|status)$`, 'i') },
      { method: 'DELETE', path: new RegExp(`^/schools/me/staff/${uuid}/subject-allocations/${uuid}$`, 'i') }
    ],
    requiredRepositories: ['SchoolAdministrationRepository', 'AuthorizationRepository'],
    requiredMigrations: [9, 34],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission',
      permissions: ['staff.read', 'staff.create', 'staff.update', 'staff.appoint']
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/db/prompt1Administration.test.ts'],
    readinessEvidence: ['postgresql_staff_linking_appointments_allocations'],
    state: 'ready'
  },
  {
    id: 'attendance_platform_device_provisioning',
    description: 'Platform-level attendance device catalogue administration, adapter registry/verification, compatibility checks, and durable 12-state provisioning workflows.',
    routes: [
      { method: 'GET', path: exact('/platform/attendance/device-catalogue') },
      { method: 'POST', path: exact(
        '/platform/attendance/device-catalogue',
        '/platform/attendance/adapters',
        '/platform/attendance/provisioning-requests'
      ) },
      { method: 'GET', path: new RegExp(`^/platform/attendance/(?:provisioning-requests|device-catalogue)/${uuid}$`, 'i') },
      { method: 'PATCH', path: new RegExp(`^/platform/attendance/device-catalogue/${uuid}$`, 'i') },
      { method: 'POST', path: new RegExp(`^/platform/attendance/device-catalogue/${uuid}/(?:enable|disable)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/platform/attendance/adapters/[A-Za-z0-9._:-]+/versions/[A-Za-z0-9._:-]+/verify$`, 'i') },
      { method: 'POST', path: new RegExp(`^/platform/attendance/provisioning-requests/${uuid}/(?:validate|execute|retry)$`, 'i') }
    ],
    requiredRepositories: [
      'SchoolProvisioningRepository',
      'AttendanceProvisioningRepository',
      'AttendanceProvisioningWorkflow',
      'AttendanceAdapterRegistry'
    ],
    requiredMigrations: [31, 32, 33, 39],
    authentication: 'platform_administrator',
    authorization: {
      rule: 'verified_platform_administrator_and_control_plane_transaction',
      permissions: ['attendance.devices.provision']
    },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: [
      'server/attendance/provisioningWorkflow.test.ts',
      'server/attendance/provisioningAndCatalogue.test.ts',
      'server/attendance/attendanceLifecycle.integration.test.ts'
    ],
    readinessEvidence: [],
    state: 'implemented'
  },
  {
    id: 'attendance_school_device_management',
    description: 'Tenant-scoped school attendance capability, allocated-device status, health diagnostics, lifecycle controls, location reassignment, and device credential rotation/revocation.',
    routes: [
      { method: 'GET', path: exact('/schools/me/attendance/devices', '/schools/me/attendance/capability') },
      { method: 'GET', path: new RegExp(`^/schools/me/attendance/devices/${uuid}$`, 'i') },
      { method: 'POST', path: new RegExp(`^/schools/me/attendance/devices/${uuid}/(?:test|suspend|reactivate|revoke|decommission|reassign-location)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/schools/me/attendance/devices/${uuid}/credentials/(?:rotate|revoke)$`, 'i') }
    ],
    requiredRepositories: ['AttendanceDeviceManagementService', 'AttendanceProvisioningRepository', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 31, 32, 39],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'tenant_membership_and_resource_scoped_attendance_permission',
      permissions: [
        'attendance.read',
        'attendance.devices.manage',
        'attendance.devices.activate',
        'attendance.devices.suspend',
        'attendance.devices.revoke',
        'attendance.credentials.manage'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/attendance/deviceManagement.test.ts',
      'server/attendance/attendanceLifecycle.integration.test.ts'
    ],
    readinessEvidence: [],
    state: 'implemented'
  },
  {
    id: 'attendance_device_ingestion',
    description: 'Authenticated attendance device enrollment, HMAC-SHA256 ingestion with replay protection, schedule classification, PostgreSQL register, manual adjustments, offline sync, and verified guardian notification outbox intents.',
    routes: [
      { method: 'POST', path: exact(
        '/attendance/devices',
        '/attendance/credentials',
        '/attendance/device-events',
        '/attendance/device-events/batch',
        '/attendance/heartbeat',
        '/attendance/enrollment-ack'
      ) },
      { method: 'GET', path: exact('/attendance/sync-status', '/attendance/register') },
      { method: 'PATCH', path: new RegExp(`^/attendance/records/${uuid}/adjustments$`, 'i') }
    ],
    requiredRepositories: ['AttendanceDeviceIngestionService', 'AuthorizationRepository', 'NotificationService'],
    requiredMigrations: [8, 10, 27, 31, 32, 34, 39],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'device_hmac_and_database_permission_with_school_scope',
      permissions: ['attendance.devices.manage', 'attendance.credentials.manage', 'attendance.read', 'attendance.adjust']
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/attendance/deviceAdapter.test.ts',
      'server/attendance/deviceIngestion.test.ts',
      'server/attendance/attendanceLifecycle.integration.test.ts'
    ],
    readinessEvidence: [],
    state: 'implemented'
  },
  {
    id: 'administrative_permissions',
    description: 'School role assignment, permission governance, member invitations, sessions, TOTP MFA, and audit administration.',
    routes: [
      { method: 'GET', path: exact(
        '/schools/me/roles',
        '/schools/me/permissions',
        '/schools/me/memberships',
        '/schools/me/invitations',
        '/schools/me/sessions',
        '/schools/me/audit-events',
        '/schools/me/mfa/totp'
      ) },
      { method: 'POST', path: exact(
        '/schools/auth/logout',
        '/schools/me/memberships/roles',
        '/schools/me/invitations',
        '/schools/me/mfa/totp'
      ) },
      { method: 'POST', path: new RegExp(`^/schools/me/memberships/${uuid}/(?:suspend|reactivate|revoke)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/schools/me/invitations/${uuid}/revoke$`, 'i') },
      { method: 'POST', path: new RegExp(`^/schools/me/sessions/${uuid}/revoke$`, 'i') },
      { method: 'POST', path: new RegExp(`^/schools/me/mfa/totp/${uuid}/verify$`, 'i') },
      { method: 'DELETE', path: exact('/schools/me/memberships/roles') },
      { method: 'DELETE', path: new RegExp(`^/schools/me/mfa/totp/${uuid}$`, 'i') }
    ],
    requiredRepositories: ['AuthorizationRepository'],
    requiredMigrations: [8, 9, 34],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission',
      permissions: [
        'membership.read',
        'membership.roles.assign',
        'permissions.manage',
        'identity.invite',
        'identity.manage',
        'identity.sessions.manage',
        'identity.mfa.manage',
        'audit.read'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/authorization/iamLifecycle.test.ts', 'server/db/prompt1Administration.test.ts'],
    readinessEvidence: ['database_rbac_and_privilege_escalation_prevention', 'session_mfa_and_audit_governance'],
    state: 'ready'
  },
  {
    id: 'student_lifecycle',
    description: 'Student lifecycle transitions, class history, and audit history.',
    routes: [
      { method: 'POST', path: uuidPath('/lifecycle') },
      { method: 'GET', path: uuidPath('/history') }
    ],
    requiredRepositories: ['SchoolAdministrationRepository'],
    requiredMigrations: [9, 34],
    authentication: 'tenant_user_session',
    authorization: { rule: 'database_permission', permissions: ['student_lifecycle.manage'] },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/db/prompt1Administration.test.ts'],
    readinessEvidence: ['postgresql_student_lifecycle_state_machine'],
    state: 'ready'
  },
  {
    id: 'campus_logistics',
    description: 'Tenant-authorized campus gate security, guardian pickup passes, exeat workflows, dining, transport events, GPS telemetry, digital library, hostel occupancy, and immutable audit trail.',
    routes: [
      { method: 'GET', path: exact(
        '/logistics/configuration', '/logistics/occupancy',
        '/logistics/guardians', '/logistics/pickup-passes',
        '/logistics/gate/locations', '/logistics/gate/events', '/logistics/gate/incidents',
        '/logistics/hostel/allocations', '/logistics/hostel/register',
        '/logistics/exeats', '/logistics/dining/meals', '/logistics/dining/entitlements', '/logistics/dining/dietary-restrictions',
        '/logistics/library/resources', '/logistics/library/storage', '/logistics/transport/routes', '/logistics/transport/drivers',
        '/logistics/transport/vehicles', '/logistics/transport/student-routes', '/logistics/transport/trips',
        '/logistics/audit'
      ) },
      { method: 'GET', path: new RegExp(`^/logistics/exeats/${uuid}$`, 'i') },
      { method: 'GET', path: new RegExp(`^/logistics/transport/vehicles/${uuid}/(?:maintenance|telemetry)$`, 'i') },
      { method: 'GET', path: new RegExp(`^/logistics/transport/trips/${uuid}/(?:incidents|passengers)$`, 'i') },
      { method: 'GET', path: new RegExp(`^/logistics/library/resources/${uuid}/(?:download|usage)$`, 'i') },
      { method: 'PATCH', path: exact('/logistics/configuration') },
      { method: 'PUT', path: exact('/logistics/library/storage') },
      { method: 'PUT', path: new RegExp(`^/logistics/library/resources/${uuid}/file$`, 'i') },
      { method: 'POST', path: exact(
        '/logistics/guardians',
        '/logistics/pickup-passes',
        '/logistics/gate/locations',
        '/logistics/gate/scans',
        '/logistics/gate/incidents',
        '/logistics/exeats',
        '/logistics/exeats/evaluate-overdue',
        '/logistics/library/resources',
        '/logistics/hostel/register',
        '/logistics/hostel/assignments',
        '/logistics/dining/meals',
        '/logistics/dining/entitlements',
        '/logistics/dining/dietary-restrictions',
        '/logistics/transport/routes',
        '/logistics/transport/drivers',
        '/logistics/transport/vehicles',
        '/logistics/transport/student-routes',
        '/logistics/transport/trips'
      ) },
      { method: 'POST', path: new RegExp(`^/logistics/guardians/${uuid}/(?:verify|students)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/guardian-students/${uuid}/pickup-authorizations$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/pickup-passes/${uuid}/revoke$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/gate/locations/${uuid}/officers$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/hostel/assignments/${uuid}/revoke$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/dining/entitlements/${uuid}/revoke$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/dining/dietary-restrictions/${uuid}/revoke$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/transport/drivers/${uuid}/qualification$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/transport/vehicles/${uuid}/(?:compliance|maintenance)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/transport/maintenance/${uuid}/complete$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/transport/student-routes/${uuid}/end$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/transport/trips/${uuid}/(?:complete|cancel|incidents)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/library/resources/${uuid}/(?:visibility|publication)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/exeats/${uuid}/(?:decisions|departure-authorization|gate-movements|cancel)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/dining/meals/${uuid}/attendance$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/transport/trips/${uuid}/passenger-events$`, 'i') },
      { method: 'PATCH', path: new RegExp(`^/logistics/transport/trips/${uuid}/assignment$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/transport/trips/${uuid}/start$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/transport/vehicles/${uuid}/gps-device$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/transport/vehicles/${uuid}/telemetry/sync$`, 'i') },
      { method: 'POST', path: new RegExp(`^/logistics/transport/gps-device-bindings/${uuid}/revoke$`, 'i') }
    ],
    requiredRepositories: ['LogisticsRepository', 'LogisticsGpsRepository', 'LogisticsLibraryStorageService', 'AuthorizationRepository'],
    requiredMigrations: [11, 12, 13, 26, 27, 28, 38],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_school_configuration',
      permissions: [
        'logistics.configuration.read',
        'logistics.configuration.manage',
        'logistics.guardians.manage',
        'logistics.gate.read',
        'logistics.gate.manage',
        'logistics.hostel.read',
        'logistics.hostel.manage',
        'logistics.exeat.read',
        'logistics.exeat.request',
        'logistics.exeat.approve',
        'logistics.dining.read',
        'logistics.dining.manage',
        'logistics.dining.entitlement.manage',
        'logistics.dining.attendance.record',
        'logistics.dietary.read',
        'logistics.dietary.manage',
        'logistics.dietary.exception',
        'logistics.transport.read',
        'logistics.transport.manage',
        'logistics.transport.passengers.manage',
        'logistics.gps.read',
        'logistics.gps.manage',
        'logistics.library.read',
        'logistics.library.manage',
        'logistics.library.storage.manage',
        'logistics.audit.read'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/logistics/logisticsRepository.test.ts',
      'server/logistics/logisticsRoutes.test.ts',
      'server/logistics/logisticsFeatureTemplate.test.ts',
      'server/logistics/logisticsLibraryStorageService.test.ts',
      'server/logistics/traccarGpsAdapter.test.ts',
      'server/logistics/googleLogisticsStorageAdapters.test.ts',
      'server/logistics/logisticsRepository.integration.test.ts',
      'server/logistics/boardingTransport.integration.test.ts',
      'server/notifications/notificationService.test.ts'
    ],
    readinessEvidence: [
      'postgresql_rls_scoped_logistics_workflows',
      'guardian_pickup_passes_and_gate_incidents_verified',
      'exeat_notifications_and_overdue_evaluation_verified',
      'dining_entitlements_and_transport_manifests_verified',
      'library_mime_allowlist_and_publication_controls_verified',
      'immutable_logistics_audit_trail_and_api_acceptance'
    ],
    state: 'ready'
  },
  {
    id: 'application_template_discovery',
    description: 'Discover provisionable school-application templates.',
    routes: [{ method: 'GET', path: exact('/application-templates') }],
    requiredRepositories: ['ApplicationTemplateRepository'],
    requiredMigrations: [7, 10, 34],
    authentication: 'platform_administrator',
    authorization: { rule: 'platform_template_discovery', permissions: [] },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: ['server/db/prompt1Administration.test.ts'],
    readinessEvidence: ['postgresql_application_templates_catalogue'],
    state: 'ready'
  },
  {
    id: 'central_shared_service_foundation',
    description: 'Tenant-authorized discovery, authorization and health foundations for centrally owned shared services.',
    routes: [
      { method: 'GET', path: /^\/shared\/(?:curriculum|textbooks|vehicle-tracking|messaging|ai-gateway)\/(?:discovery|health)$/ },
      { method: 'POST', path: /^\/shared\/(?:curriculum|textbooks|vehicle-tracking|messaging|ai-gateway)\/authorization$/ }
    ],
    requiredRepositories: ['SharedServiceAuthorizationRepository'],
    requiredMigrations: [14, 40, 51],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_application_service_entitlement',
      permissions: [
        'shared.curriculum.discover',
        'shared.curriculum.authorize',
        'shared.curriculum.health',
        'shared.textbooks.discover',
        'shared.textbooks.authorize',
        'shared.textbooks.health',
        'shared.vehicle_tracking.discover',
        'shared.vehicle_tracking.authorize',
        'shared.vehicle_tracking.health',
        'shared.messaging.discover',
        'shared.messaging.authorize',
        'shared.messaging.health',
        'shared.ai_gateway.discover',
        'shared.ai_gateway.authorize',
        'shared.ai_gateway.health'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/sharedServices/authorization.test.ts',
      'server/sharedServices/registry.test.ts',
      'server/sharedServices/centralAiGatewaySharedService.test.ts'
    ],
    readinessEvidence: ['database_entitlement_boundary', 'tenant_authorization_and_audit_path', 'central_ai_gateway_shared_service_registration'],
    state: 'ready'
  },
  {
    id: 'shared_service_platform_administration',
    description: 'Platform-administrator service entitlement grants and revocations.',
    routes: [
      { method: 'POST', path: exact('/platform/shared-services/entitlements') },
      { method: 'POST', path: /^\/platform\/shared-services\/entitlements\/[0-9a-f-]+\/revoke$/i }
    ],
    requiredRepositories: ['SharedServiceAuthorizationRepository'],
    requiredMigrations: [14],
    authentication: 'platform_administrator',
    authorization: {
      rule: 'platform_administrator_service_entitlement_management',
      permissions: []
    },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: ['server/sharedServices/authorization.test.ts'],
    readinessEvidence: ['signed_control_plane_transaction', 'platform_entitlement_audit'],
    state: 'ready'
  },
  {
    id: 'central_curriculum_consumption',
    description: 'Tenant-authorized retrieval of central curriculum countries, authorities, frameworks, grades, subjects, topics, objectives, competencies, source documents, versions, and coverage.',
    routes: [
      { method: 'GET', path: exact(
        '/shared/curriculum/countries',
        '/shared/curriculum/authorities',
        '/shared/curriculum/frameworks',
        '/shared/curriculum/grades',
        '/shared/curriculum/subjects',
        '/shared/curriculum/topics',
        '/shared/curriculum/objectives',
        '/shared/curriculum/competencies',
        '/shared/curriculum/source-documents',
        '/shared/curriculum/versions',
        '/shared/curriculum/coverage'
      ) },
      { method: 'GET', path: /^\/shared\/curriculum\/subjects\/[A-Za-z0-9_.:-]+$/ }
    ],
    requiredRepositories: ['CentralCurriculumRepository', 'SharedServiceAuthorizationRepository'],
    requiredMigrations: [14, 15, 16],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_application_service_entitlement',
      permissions: ['shared.curriculum.consume']
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/curriculum/centralCurriculum.test.ts', 'server/sharedServices/authorization.test.ts'],
    readinessEvidence: ['postgresql_central_curriculum_database', 'tenant_entitlement_and_usage_metering'],
    state: 'ready'
  },
  {
    id: 'central_textbook_consumption',
    description: 'Tenant-authorized retrieval of published central textbooks, chapters, versions, coverage manifests, and entitled private media assets.',
    routes: [
      { method: 'GET', path: exact('/shared/textbooks') },
      { method: 'GET', path: /^\/shared\/textbooks\/[A-Za-z0-9_.:-]+$/ },
      { method: 'GET', path: /^\/shared\/textbooks\/[A-Za-z0-9_.:-]+\/(?:coverage|versions)$/ },
      { method: 'GET', path: /^\/shared\/textbooks\/[A-Za-z0-9_.:-]+\/chapters\/[A-Za-z0-9_.:-]+$/ },
      { method: 'GET', path: /^\/shared\/textbooks\/[A-Za-z0-9_.:-]+\/media\/[0-9a-f-]+$/i }
    ],
    requiredRepositories: ['CentralTextbookRepository', 'SharedServiceAuthorizationRepository'],
    requiredMigrations: [14, 15, 16],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_application_service_entitlement',
      permissions: ['shared.textbooks.consume']
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/textbooks/centralTextbook.test.ts', 'server/sharedServices/authorization.test.ts'],
    readinessEvidence: ['postgresql_central_textbook_database', 'private_durable_media_storage'],
    state: 'ready'
  },
  {
    id: 'central_shared_content_write_protection',
    description: 'Explicit 403 rejection path preventing school/tenant mutations on central curriculum and textbook APIs.',
    routes: [
      { method: 'POST', path: /^\/shared\/(?:curriculum|textbooks)\/(?!authorization$)[A-Za-z0-9_./:-]+$/ },
      { method: 'PUT', path: /^\/shared\/(?:curriculum|textbooks)\/[A-Za-z0-9_./:-]+$/ },
      { method: 'PATCH', path: /^\/shared\/(?:curriculum|textbooks)\/[A-Za-z0-9_./:-]+$/ },
      { method: 'DELETE', path: /^\/shared\/(?:curriculum|textbooks)\/[A-Za-z0-9_./:-]+$/ }
    ],
    requiredRepositories: ['SharedServiceAuthorizationRepository'],
    requiredMigrations: [14, 15, 16],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'authoritative_central_content_read_only_for_tenants',
      permissions: ['shared.curriculum.consume', 'shared.textbooks.consume']
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/curriculum/centralCurriculum.test.ts', 'server/textbooks/centralTextbook.test.ts'],
    readinessEvidence: ['tenant_write_rejection_handler', 'forced_postgresql_rls_control_plane_writes'],
    state: 'ready'
  },
  {
    id: 'central_editorial_administration',
    description: 'Platform editorial administrator workflows for central curriculum migrations/versions and central textbook generation, validation, review, approval, media, supersession, and publishing.',
    routes: [
      { method: 'POST', path: exact(
        '/platform/shared/curriculum/migrate-nerdc',
        '/platform/shared/curriculum/frameworks',
        '/platform/shared/curriculum/versions',
        '/platform/shared/textbooks/generate-outline',
        '/platform/shared/textbooks/generate-full',
        '/platform/shared/textbooks/generation-jobs/recover'
      ) },
      { method: 'POST', path: /^\/platform\/shared\/curriculum\/versions\/[A-Za-z0-9_.:-]+\/(?:submit-review|approve|publish|supersede)$/ },
      { method: 'GET', path: exact('/platform/shared/textbooks', '/platform/shared/textbooks/generation-jobs') },
      { method: 'POST', path: /^\/platform\/shared\/textbooks\/generation-jobs\/[0-9a-f-]+\/retry$/i },
      { method: 'POST', path: /^\/platform\/shared\/textbooks\/[A-Za-z0-9_.:-]+\/chapters\/[A-Za-z0-9_.:-]+\/generate$/ },
      { method: 'POST', path: /^\/platform\/shared\/textbooks\/[A-Za-z0-9_.:-]+\/(?:validate|submit-review|approve|reject|publish|supersede|media)$/ }
    ],
    requiredRepositories: ['CentralCurriculumRepository', 'CentralTextbookRepository'],
    requiredMigrations: [15, 16],
    authentication: 'platform_administrator',
    authorization: { rule: 'platform_editorial_administrator', permissions: [] },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: ['server/curriculum/centralCurriculum.test.ts', 'server/textbooks/centralTextbook.test.ts'],
    readinessEvidence: ['signed_control_plane_transaction', 'editorial_approval_and_publishing_workflow'],
    state: 'ready'
  },
  {
    id: 'central_textbook_generation_governance',
    description: 'Super Admin centralized control plane for hierarchical Gemini textbook generation policies (Global, Class-Level, Subject-Class), immutable versioning, rollback, dynamic instruction preview, controlled test generation, multimodal illustration governance, independent 7-dimension QA, and audit logging.',
    routes: [
      {
        method: 'GET',
        path: exact(
          '/platform/textbook-governance/dashboard',
          '/platform/textbook-governance/matrix',
          '/platform/textbook-governance/policies',
          '/platform/textbook-governance/audit-logs'
        )
      },
      {
        method: 'POST',
        path: exact(
          '/platform/textbook-governance/policies',
          '/platform/textbook-governance/preview-instructions',
          '/platform/textbook-governance/test-generation'
        )
      },
      { method: 'GET', path: /^\/platform\/textbook-governance\/policies\/[0-9a-f-]+$/i },
      { method: 'POST', path: /^\/platform\/textbook-governance\/policies\/[0-9a-f-]+\/(?:activate|rollback|toggle)$/i },
      { method: 'GET', path: /^\/platform\/textbook-governance\/textbooks\/[A-Za-z0-9_.:-]+\/illustrations$/ },
      { method: 'POST', path: /^\/platform\/textbook-governance\/textbooks\/[A-Za-z0-9_.:-]+\/chapters\/[A-Za-z0-9_.:-]+\/remediate$/ },
      { method: 'POST', path: /^\/platform\/textbook-governance\/textbooks\/[A-Za-z0-9_.:-]+\/illustrations\/[0-9a-f-]+\/render-and-verify$/i },
      { method: 'POST', path: /^\/platform\/textbook-governance\/curriculum-versions\/[A-Za-z0-9_.:-]+\/flag-review$/ }
    ],
    requiredRepositories: ['TextbookGovernanceRepository', 'CentralTextbookRepository', 'CentralCurriculumRepository'],
    requiredMigrations: [15, 16, 55],
    authentication: 'platform_administrator',
    authorization: { rule: 'platform_editorial_administrator', permissions: [] },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: ['server/textbooks/textbookGovernance.test.ts', 'server/textbooks/centralTextbook.test.ts'],
    readinessEvidence: ['hierarchical_policy_resolution', 'immutable_policy_versioning_and_rollback', 'independent_7_dimension_qa_engine', 'forced_rls_control_plane_governance'],
    state: 'ready'
  },
  {
    id: 'instance_question_bank_and_assessments',
    description: 'Strictly school-instance-owned Question Bank read endpoints for categories, items, blueprints, exam configurations, and assessment records.',
    routes: [
      {
        method: 'GET',
        path: exact(
          '/question-bank',
          '/question-bank/categories',
          '/question-bank/seed-datasets',
          '/question-bank/seed-datasets/installations',
          '/question-bank/bulk-import/batches',
          '/assessment-blueprints',
          '/assessments/exams',
          '/assessments/records'
        )
      }
    ],
    requiredRepositories: ['InstanceQuestionBankRepository', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 15, 25, 35, 67],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_resource_scope',
      permissions: [
        'question_bank.read',
        'assessments.read'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/questionBank/instanceQuestionBank.test.ts',
      'server/questionBank/instanceQuestionBankRoutes.integration.test.ts'
    ],
    readinessEvidence: ['tenant_isolated_instance_question_bank', 'instance_assessment_persistence'],
    state: 'ready'
  },
  {
    id: 'teacher_academic_progress_authority',
    description: 'Authenticated teacher assignments, lesson note separation, 6-stage teaching delivery workflow, NERDC resolution, progress reporting, verified taught evidence, teacher-only scope authorizations, and provenance.',
    routes: [
      { method: 'GET', path: exact(
        '/teaching/assignments',
        '/teaching/lesson-notes',
        '/teaching/deliveries',
        '/teaching/progress',
        '/teaching/evidence',
        '/assessments/scope-authorizations',
        '/assessments/provenance'
      ) },
      { method: 'GET', path: /^\/teaching\/assignments\/[0-9a-f-]+\/curriculum-topics$/i },
      { method: 'GET', path: /^\/teaching\/deliveries\/[0-9a-f-]+\/audit-history$/i },
      { method: 'POST', path: exact(
        '/teaching/assignments',
        '/teaching/lesson-notes',
        '/teaching/deliveries',
        '/assessments/scope-authorizations',
        '/assessments/taught-generate'
      ) },
      { method: 'POST', path: /^\/teaching\/assignments\/[0-9a-f-]+\/revoke$/i },
      { method: 'POST', path: /^\/teaching\/deliveries\/[0-9a-f-]+\/(?:transition|complete|correct|map-curriculum|admin-verify)$/i },
      { method: 'POST', path: /^\/assessments\/scope-authorizations\/[0-9a-f-]+\/revoke$/i }
    ],
    requiredRepositories: ['TeachingEvidenceRepository', 'InstanceQuestionBankRepository'],
    requiredMigrations: [25],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_assignment_ownership',
      permissions: [
        'teaching.assignments.manage',
        'teaching.delivery.read',
        'teaching.delivery.manage',
        'teaching.evidence.read',
        'assessments.scope.authorize',
        'assessments.read',
        'ai.assessments.generate'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/teachingEvidence/teachingEvidence.test.ts'],
    readinessEvidence: ['postgresql_teaching_evidence_ledger', 'teacher_only_scope_authorization_enforcement'],
    state: 'ready'
  },
  {
    id: 'cmag_auth_otp',
    description: 'CMAG authentication OTP request and verification endpoints across Curriculum Server platform, school-instance, and Curriculum Flow scopes.',
    routes: [
      {
        method: 'POST',
        path: exact(
          '/server/auth/otp/request',
          '/server/auth/otp/verify',
          '/schools/auth/otp/request',
          '/schools/auth/otp/verify',
          '/flow/auth/otp/request',
          '/flow/auth/otp/verify'
        )
      }
    ],
    requiredRepositories: ['CmagOtpService', 'CmagDeliveryEngine', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 27, 34, 40],
    authentication: 'none',
    authorization: { rule: 'public', permissions: [] },
    tenantContext: 'none',
    acceptanceTests: [
      'server/messaging/otpService.test.ts',
      'server/messaging/cmagRoutesAndSecurity.test.ts'
    ],
    readinessEvidence: [
      'hmac_sha256_otp_challenges_and_bruteforce_lockouts',
      'cross_scope_tenant_application_otp_isolation',
      'sliding_window_rate_limits_and_session_issuance'
    ],
    state: 'ready'
  },
  {
    id: 'cmag_webhooks',
    description: 'Signed provider delivery-receipt webhook ingestion with HMAC-SHA256, timestamp skew verification, replay rejection, and monotonic lifecycle transitions.',
    routes: [
      { method: 'POST', path: /^\/messaging\/webhooks\/[a-z0-9_:-]+$/ }
    ],
    requiredRepositories: ['CmagDeliveryEngine', 'MessagingProviderRegistry'],
    requiredMigrations: [27, 40],
    authentication: 'none',
    authorization: { rule: 'public', permissions: [] },
    tenantContext: 'none',
    acceptanceTests: [
      'server/messaging/providers.test.ts',
      'server/messaging/deliveryEngine.test.ts',
      'server/messaging/cmagRoutesAndSecurity.test.ts'
    ],
    readinessEvidence: [
      'hmac_sha256_signature_and_timestamp_verification',
      'replay_protection_and_monotonic_receipt_transitions'
    ],
    state: 'ready'
  },
  {
    id: 'cmag_platform_administration',
    description: 'Curriculum Server platform-administrator CMAG control plane for SMS/WhatsApp provider configs, sender identities, WhatsApp template governance, tenant suspensions, queue diagnostics, and platform alerts.',
    routes: [
      { method: 'GET', path: exact('/platform/messaging/overview', '/platform/messaging/providers', '/platform/messaging/queue') },
      { method: 'PATCH', path: exact('/platform/messaging/config') },
      { method: 'PUT', path: /^\/platform\/messaging\/providers\/[a-z0-9_:-]+$/ },
      { method: 'POST', path: exact(
        '/platform/messaging/senders',
        '/platform/messaging/whatsapp-templates',
        '/platform/messaging/dispatch-now',
        '/platform/messaging/send'
      ) },
      { method: 'POST', path: /^\/platform\/messaging\/providers\/[a-z0-9_:-]+\/(?:suspend|resume)$/ },
      { method: 'POST', path: new RegExp(`^/platform/messaging/tenants/${uuid}/(?:suspend|resume)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/platform/messaging/messages/${uuid}/retry$`, 'i') }
    ],
    requiredRepositories: ['CmagDeliveryEngine', 'CmagCommunicationEngine'],
    requiredMigrations: [27, 40],
    authentication: 'platform_administrator',
    authorization: { rule: 'platform_administrator_cmag_control_plane', permissions: [] },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: [
      'server/messaging/deliveryEngine.test.ts',
      'server/messaging/communicationEngine.test.ts',
      'server/messaging/cmagRoutesAndSecurity.test.ts'
    ],
    readinessEvidence: [
      'encrypted_vault_provider_secrets_never_exposed',
      'control_plane_provider_circuit_breaker_and_failover',
      'platform_tenant_and_sender_governance'
    ],
    state: 'ready'
  },
  {
    id: 'cmag_school_messaging',
    description: 'Tenant-isolated school and Curriculum Flow messaging APIs for configuration, localized templates, guardian consent/preferences, targeted notifications, scheduled/emergency broadcasts, queue telemetry, and retries.',
    routes: [
      { method: 'GET', path: exact('/messaging/overview', '/messaging/queue') },
      { method: 'PATCH', path: exact('/messaging/config') },
      { method: 'PUT', path: exact('/messaging/templates', '/messaging/preferences') },
      { method: 'POST', path: exact('/messaging/send', '/messaging/broadcasts') },
      { method: 'POST', path: new RegExp(`^/messaging/messages/${uuid}/retry$`, 'i') }
    ],
    requiredRepositories: ['CmagCommunicationEngine', 'CmagDeliveryEngine', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 14, 27, 40],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission',
      permissions: [
        'messaging.config.read',
        'messaging.config.manage',
        'messaging.templates.manage',
        'messaging.preferences.manage',
        'messaging.send',
        'messaging.broadcast',
        'messaging.emergency',
        'messaging.retry',
        'messaging.reports.read'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/messaging/communicationEngine.test.ts',
      'server/messaging/cmagRoutesAndSecurity.test.ts',
      'server/messaging/cmagLifecycle.integration.test.ts'
    ],
    readinessEvidence: [
      'forced_rls_tenant_and_application_isolation',
      'verified_guardian_student_relationship_and_consent_enforcement',
      'durable_outbox_quotas_and_audit_trail'
    ],
    state: 'ready'
  },
  {
    id: 'landing_page_public_discovery',
    description: 'Public discovery of landing page templates, domain resolution, provisioned instance public homepages, and published Curriculum Server / Curriculum Flow website configurations.',
    routes: [
      { method: 'GET', path: exact('/homepage/templates', '/homepage/resolve', '/homepage/instances', '/websites/resolve') },
      { method: 'GET', path: /^\/homepage\/instance\/[A-Za-z0-9._:-]+$/ },
      { method: 'GET', path: /^\/landing-footer\/(?:curriculum_server|curriculum_flow)$/ },
      { method: 'GET', path: /^\/websites\/public\/(?:curriculum_server|curriculum_flow)$/ }
    ],
    requiredRepositories: ['HomepageEngineManager', 'UnifiedWebsiteService'],
    requiredMigrations: [105],
    authentication: 'none',
    authorization: { rule: 'public', permissions: [] },
    tenantContext: 'none',
    acceptanceTests: [
      'server/capabilities/homepageEngine.test.ts',
      'server/homepage/landingPageRestoration.test.ts'
    ],
    readinessEvidence: [
      'public_published_homepage_sanitization',
      'platform_landing_footer_read_path',
      'central_public_website_published_only_resolution'
    ],
    state: 'ready'
  },
  {
    id: 'landing_page_and_footer_administration',
    description: 'Authorized Control Plane Website Management (Curriculum Server & Curriculum Flow) and tenant school landing page administration with durable PostgreSQL persistence, F0 initialization, approvals, media registry, and rollback.',
    routes: [
      { method: 'GET', path: exact('/server/homepage-instances', '/server/websites') },
      { method: 'GET', path: /^\/server\/homepage\/[A-Za-z0-9._:-]+$/ },
      { method: 'PUT', path: /^\/server\/homepage\/[A-Za-z0-9._:-]+\/draft$/ },
      { method: 'PATCH', path: /^\/server\/homepage\/[A-Za-z0-9._:-]+\/footer$/ },
      { method: 'POST', path: /^\/server\/homepage\/[A-Za-z0-9._:-]+\/(?:publish|rollback|initialize-f0|media)$/ },
      { method: 'GET', path: /^\/server\/homepage\/[A-Za-z0-9._:-]+\/pending-approvals$/ },
      { method: 'POST', path: /^\/server\/homepage\/[A-Za-z0-9._:-]+\/approvals\/[A-Za-z0-9._:-]+\/(?:approve|reject)$/ },
      { method: 'PUT', path: /^\/server\/homepage\/[A-Za-z0-9._:-]+\/proprietor-principal-role$/ },
      { method: 'PUT', path: /^\/server\/landing-footer\/(?:curriculum_server|curriculum_flow)$/ },
      { method: 'GET', path: /^\/server\/websites\/(?:curriculum_server|curriculum_flow)(?:\/audit)?$/ },
      { method: 'PUT', path: /^\/server\/websites\/(?:curriculum_server|curriculum_flow)\/draft$/ },
      { method: 'POST', path: /^\/server\/websites\/(?:curriculum_server|curriculum_flow)\/(?:publish|rollback|media|approvals\/submit)$/ },
      { method: 'POST', path: /^\/server\/websites\/(?:curriculum_server|curriculum_flow)\/approvals\/[A-Za-z0-9._:-]+\/approve$/ }
    ],
    requiredRepositories: ['HomepageEngineManager', 'UnifiedWebsiteService', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 34, 105],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'cryptographic_admin_or_tenant_homepage_permission',
      permissions: [
        'school.configuration.manage',
        'website_management.view',
        'website_management.curriculum_server.edit',
        'website_management.curriculum_flow.edit',
        'website_management.draft.save',
        'website_management.preview',
        'website_management.publish',
        'website_management.rollback',
        'website_management.media.manage',
        'website_management.audit.read'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/capabilities/homepageEngine.test.ts',
      'server/homepage/landingPageRestoration.test.ts'
    ],
    readinessEvidence: [
      'persistent_landing_footer_and_instance_homepage_store',
      'durable_postgresql_website_management_migration_105',
      'cryptographic_bearer_and_cross_tenant_isolation',
      'f0_idempotent_school_homepage_initialization',
      'control_plane_central_website_rbac_and_rollback'
    ],
    state: 'ready'
  },
  {
    id: 'reusable_features_lifecycle',
    description: 'Authoritative reusable school feature catalog, independent bundle provisioning, and 9-state PostgreSQL lifecycle governance with immutable transition events.',
    routes: [
      { method: 'GET', path: exact('/features/catalog') },
      { method: 'GET', path: /^\/features\/instances\/[A-Za-z0-9._:-]+(?:\/events)?$/ },
      { method: 'POST', path: /^\/features\/instances\/[A-Za-z0-9._:-]+\/provision$/ },
      { method: 'POST', path: /^\/features\/instances\/[A-Za-z0-9._:-]+\/[a-z0-9_]+\/(?:install|configure|entitle|enable|mark_operational|mark_degraded|suspend|disable|upgrade|deprovision)$/ }
    ],
    requiredRepositories: ['FeatureLifecycleService', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 34, 41],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_feature_lifecycle_guard',
      permissions: ['features.lifecycle.read', 'features.lifecycle.manage']
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/features/featureLifecycle.test.ts',
      'server/features/reusableFeatures.integration.test.ts'
    ],
    readinessEvidence: [
      'independent_feature_provisioning_and_9_state_lifecycle',
      'forced_rls_and_immutable_lifecycle_transition_events'
    ],
    state: 'ready'
  },
  {
    id: 'adaptive_remedial_engine',
    description: 'Independent Adaptive Remedial Engine with mastery policies, evidence ingestion, gap detection, AI/manual intervention drafting with teacher approval gate, student assignments, reassessments, and audited overrides.',
    routes: [
      { method: 'GET', path: exact('/remedial/policy', '/remedial/gaps', '/remedial/analytics') },
      { method: 'PUT', path: exact('/remedial/policy') },
      { method: 'POST', path: exact('/remedial/evidence', '/remedial/interventions', '/remedial/assignments', '/remedial/reassessments') },
      { method: 'POST', path: new RegExp(`^/remedial/interventions/${uuid}/review$`, 'i') },
      { method: 'POST', path: new RegExp(`^/remedial/assignments/${uuid}/complete$`, 'i') },
      { method: 'POST', path: new RegExp(`^/remedial/gaps/${uuid}/override$`, 'i') }
    ],
    requiredRepositories: ['AdaptiveRemedialService', 'FeatureLifecycleService'],
    requiredMigrations: [8, 10, 41, 42],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'feature_entitlement_and_database_permission',
      permissions: [
        'remedial.evidence.read',
        'remedial.evidence.write',
        'remedial.interventions.manage',
        'remedial.interventions.approve',
        'remedial.assignments.complete',
        'remedial.override.execute'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/remedial/remedial.test.ts',
      'server/features/reusableFeatures.integration.test.ts'
    ],
    readinessEvidence: [
      'remedial_forced_rls_and_teacher_approval_gate',
      'central_ai_gateway_remediation_drafting_fail_closed'
    ],
    state: 'ready'
  },
  {
    id: 'ai_curriculum_advisor',
    description: 'Independent AI Curriculum Advisor tenant workspace for per-school AI configuration, token quota tracking, NERDC-aligned lesson/scheme drafting, and policy-gated student tutoring via Central AI Gateway.',
    routes: [
      { method: 'GET', path: exact('/ai-advisor/config', '/ai-advisor/usage') },
      { method: 'PUT', path: exact('/ai-advisor/config') },
      { method: 'POST', path: exact('/ai-advisor/curriculum-assist', '/ai-advisor/student-tutor') }
    ],
    requiredRepositories: ['AiAdvisorAndAdminService', 'CentralAiGatewayService', 'FeatureLifecycleService'],
    requiredMigrations: [8, 10, 22, 41, 43],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'feature_entitlement_and_database_permission',
      permissions: [
        'ai.gateway.read',
        'ai.school_config.manage',
        'ai.curriculum.generate',
        'ai.tutor.use'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/ai/aiAdvisorAndAdmin.test.ts',
      'server/features/reusableFeatures.integration.test.ts'
    ],
    readinessEvidence: [
      'school_ai_config_token_quota_and_minor_consent_enforcement',
      'zero_browser_side_api_keys_gateway_only_routing'
    ],
    state: 'ready'
  },
  {
    id: 'ai_gateway_platform_admin',
    description: 'Curriculum Server platform-administrator AI provider configuration, fallback rules, rate limits, and global token/failure telemetry.',
    routes: [
      { method: 'GET', path: exact('/platform/ai/providers', '/platform/ai/usage') },
      { method: 'PUT', path: exact('/platform/ai/providers') }
    ],
    requiredRepositories: ['AiAdvisorAndAdminService', 'CentralAiGatewayService'],
    requiredMigrations: [22, 43],
    authentication: 'platform_administrator',
    authorization: {
      rule: 'platform_administrator_ai_gateway_control_plane',
      permissions: []
    },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: ['server/ai/aiAdvisorAndAdmin.test.ts'],
    readinessEvidence: ['control_plane_ai_provider_governance_and_telemetry'],
    state: 'ready'
  },
  {
    id: 'secure_cbt_lockdown',
    description: 'Independent Secure CBT Lockdown engine with dual-approval release, randomized exam variants, single-active-session lock, server-timed autosave, lockdown incident escalation, invigilator console, and moderated result publication.',
    routes: [
      { method: 'GET', path: exact('/cbt/exams', '/cbt/invigilator/sessions') },
      { method: 'POST', path: exact('/cbt/exams', '/cbt/exams/from-snapshot', '/cbt/sessions/start') },
      { method: 'POST', path: new RegExp(`^/cbt/exams/${uuid}/approve$`, 'i') },
      { method: 'PUT', path: new RegExp(`^/cbt/sessions/${uuid}/answers$`, 'i') },
      { method: 'POST', path: new RegExp(`^/cbt/sessions/${uuid}/(?:incidents|submit)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/cbt/invigilator/sessions/${uuid}/actions$`, 'i') },
      { method: 'POST', path: new RegExp(`^/cbt/marking/${uuid}/publish$`, 'i') }
    ],
    requiredRepositories: ['SecureCbtLockdownService', 'FeatureLifecycleService'],
    requiredMigrations: [8, 10, 41, 44, 67],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'feature_entitlement_and_database_permission',
      permissions: [
        'cbt.exams.read',
        'cbt.exams.manage',
        'cbt.exams.approve',
        'cbt.sessions.attempt',
        'cbt.invigilate.manage',
        'cbt.results.publish'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/cbt/cbtLockdown.test.ts',
      'server/features/reusableFeatures.integration.test.ts'
    ],
    readinessEvidence: [
      'single_active_session_unique_constraint_and_server_timing',
      'dual_approval_and_immutable_lockdown_incident_audit'
    ],
    state: 'ready'
  },
  {
    id: 'bursary_psp_multi_split',
    description: 'Independent Bursary PSP Multi-Split engine with fee schedules, invoices, proprietor-approved split rules, Paystack/Flutterwave/OPay checkout adapters, dead-letter retries, balanced double-entry ledger, refunds, and reconciliations.',
    routes: [
      { method: 'GET', path: exact('/bursary/overview', '/bursary/webhooks/dead-letters') },
      { method: 'POST', path: exact(
        '/bursary/fee-schedules',
        '/bursary/invoices',
        '/bursary/allocation-rules',
        '/bursary/payments/initialize',
        '/bursary/reconciliation',
        '/bursary/refunds'
      ) },
      { method: 'POST', path: new RegExp(`^/bursary/allocation-rules/${uuid}/approve$`, 'i') },
      { method: 'POST', path: new RegExp(`^/bursary/webhooks/dead-letters/${uuid}/retry$`, 'i') }
    ],
    requiredRepositories: ['BursaryPspMultiSplitService', 'FeatureLifecycleService'],
    requiredMigrations: [8, 10, 29, 30, 36, 37, 41, 45],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'feature_entitlement_and_database_permission',
      permissions: [
        'bursary.fees.read',
        'bursary.fees.manage',
        'bursary.invoices.manage',
        'bursary.splits.manage',
        'bursary.splits.approve',
        'bursary.payments.initiate',
        'bursary.ledger.read',
        'bursary.reconcile.manage',
        'bursary.refunds.manage'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/bursary/bursaryMultiSplit.test.ts',
      'server/features/reusableFeatures.integration.test.ts'
    ],
    readinessEvidence: [
      'double_entry_debit_equals_credit_ledger_invariant',
      'maker_checker_allocation_approval_and_fail_closed_psp_adapters'
    ],
    state: 'ready'
  },
  {
    id: 'bursary_psp_webhooks',
    description: 'HMAC-SHA256 verified Paystack, Flutterwave, and OPay payment settlement webhooks with idempotent replay protection and dead-letter queueing.',
    routes: [
      { method: 'POST', path: /^\/bursary\/webhooks\/(?:paystack|flutterwave|opay)$/ }
    ],
    requiredRepositories: ['BursaryPspMultiSplitService'],
    requiredMigrations: [29, 30, 45],
    authentication: 'none',
    authorization: { rule: 'public', permissions: [] },
    tenantContext: 'none',
    acceptanceTests: ['server/bursary/bursaryMultiSplit.test.ts'],
    readinessEvidence: ['hmac_sha256_psp_webhook_verification_and_idempotency'],
    state: 'ready'
  },
  {
    id: 'parent_ward_security_hub',
    description: 'Independent Parent-Ward Security Hub with verified IAM guardian bindings, 9-permission anti-IDOR matrix, delegated pickup persons, short-lived scrypt-PIN QR passes, atomic gate redemption, and audited emergency release.',
    routes: [
      { method: 'GET', path: exact('/parent-ward/my-wards') },
      { method: 'PUT', path: exact('/parent-ward/permissions') },
      { method: 'POST', path: exact(
        '/parent-ward/bindings',
        '/parent-ward/delegates',
        '/parent-ward/pickup-passes',
        '/parent-ward/gate/redeem',
        '/parent-ward/gate/emergency-release'
      ) },
      { method: 'POST', path: new RegExp(`^/parent-ward/bindings/${uuid}/revoke$`, 'i') },
      { method: 'POST', path: new RegExp(`^/parent-ward/pickup-passes/${uuid}/revoke$`, 'i') }
    ],
    requiredRepositories: ['ParentWardSecurityHubService', 'FeatureLifecycleService'],
    requiredMigrations: [8, 9, 11, 34, 41, 46],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'feature_entitlement_and_database_permission',
      permissions: [
        'parent_hub.wards.read',
        'parent_hub.guardians.bind',
        'parent_hub.permissions.manage',
        'parent_hub.pickup_passes.issue',
        'parent_hub.pickup_passes.revoke',
        'parent_hub.gate.verify',
        'parent_hub.emergency_release.execute'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/parentWard/parentWardSecurity.test.ts',
      'server/features/reusableFeatures.integration.test.ts'
    ],
    readinessEvidence: [
      'anti_idor_verified_guardian_ward_scoping_and_9_permission_redaction',
      'atomic_single_use_pickup_pass_scrypt_pin_and_emergency_release_audit'
    ],
    state: 'ready'
  },
  {
    id: 'provisioning_readiness_engine',
    description: 'Authoritative 12-dimension provisioning readiness evaluator, dependency graph/cycle/conflict resolver, and durable 17-state feature provisioning orchestrator with narrow human-approval gates.',
    routes: [
      { method: 'GET', path: exact('/provisioning-readiness/features', '/provisioning-readiness/runs') },
      { method: 'GET', path: /^\/provisioning-readiness\/features\/[a-z0-9_]+$/ },
      { method: 'POST', path: exact('/provisioning-readiness/plan', '/provisioning-readiness/runs') },
      { method: 'POST', path: new RegExp(`^/provisioning-readiness/runs/${uuid}/(?:approve|execute|rollback)$`, 'i') }
    ],
    requiredRepositories: ['FeatureProvisioningOrchestrator', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 41, 47],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_provisioning_orchestrator',
      permissions: ['features.lifecycle.read', 'features.lifecycle.manage']
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/features/provisioningReadiness.test.ts',
      'server/features/remediatedFeaturesRls.integration.test.ts'
    ],
    readinessEvidence: [
      'authoritative_12_dimension_readiness_evaluation',
      'dependency_graph_cycle_and_conflict_resolution',
      'durable_17_state_orchestrator_with_idempotency_and_rollback'
    ],
    state: 'ready'
  },
  {
    id: 'central_storage_services',
    description: 'Multi-tenant Central Storage Services with isolated GCS/Drive allocations, AES-256-GCM credential vaulting, quota/MIME/checksum/malware scan enforcement, backup verification, and approval-gated decommissioning.',
    routes: [
      { method: 'GET', path: exact('/central-storage/entitlement', '/central-storage/objects') },
      { method: 'GET', path: new RegExp(`^/central-storage/objects/${uuid}/download-authorization$`, 'i') },
      { method: 'PUT', path: exact('/central-storage/entitlement') },
      { method: 'POST', path: exact('/central-storage/entitlement/decommission', '/central-storage/allocations', '/central-storage/objects') },
      { method: 'POST', path: new RegExp(`^/central-storage/allocations/${uuid}/(?:rotate-credentials|suspend|restore|verify-backup)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/central-storage/objects/${uuid}/(?:scan-result|archive)$`, 'i') }
    ],
    requiredRepositories: ['CentralStorageService', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 47],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission',
      permissions: [
        'central_storage.read',
        'central_storage.manage',
        'central_storage.objects.write',
        'central_storage.decommission.approve'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/storage/centralStorage.test.ts',
      'server/features/remediatedFeaturesRls.integration.test.ts'
    ],
    readinessEvidence: [
      'forced_rls_tenant_storage_entitlements_and_quotas',
      'aes_256_gcm_credential_vaulting_and_malware_download_gate'
    ],
    state: 'ready'
  },
  {
    id: 'custom_domain_whitelabel',
    description: 'Custom Domain & White-label engine with fail-closed registrar adapters, cryptographic DNS TXT ownership verification, HTTPS TLS activation gates, anti-hijack global uniqueness, and school branding profiles.',
    routes: [
      { method: 'GET', path: exact('/domains', '/domains/branding') },
      { method: 'PUT', path: exact('/domains/branding') },
      { method: 'POST', path: exact('/domains', '/domains/availability') },
      { method: 'POST', path: new RegExp(`^/domains/${uuid}/(?:verify-dns|verify-tls|activate|suspend|release)$`, 'i') }
    ],
    requiredRepositories: ['CustomDomainService', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 48],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission',
      permissions: ['domains.read', 'domains.manage', 'whitelabel.manage']
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/domains/customDomain.test.ts',
      'server/features/remediatedFeaturesRls.integration.test.ts'
    ],
    readinessEvidence: [
      'dns_txt_ownership_and_https_tls_activation_db_check',
      'global_active_domain_uniqueness_preventing_cross_tenant_hijack'
    ],
    state: 'ready'
  },
  {
    id: 'payment_provider_connectivity',
    description: 'Payment Provider Connectivity control-plane and tenant status APIs enforcing PIAM approval, tenant-scoped Secret Manager references, signed CIPA contracts, and live provider verification adapters.',
    routes: [
      { method: 'GET', path: exact('/payment-connectivity/providers', '/payment-connectivity/operations') },
      { method: 'POST', path: exact('/payment-connectivity/dispatch') }
    ],
    requiredRepositories: ['PaymentConnectivityService', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 49],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_piam_approval',
      permissions: [
        'payment_connectivity.read',
        'payment_connectivity.provision',
        'payment_connectivity.manage'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/paymentConnectivity/paymentConnectivity.test.ts',
      'server/features/remediatedFeaturesRls.integration.test.ts'
    ],
    readinessEvidence: [
      'piam_approval_and_signed_cipa_contract_dispatch',
      'live_http_provider_adapters_with_zero_synthetic_references'
    ],
    state: 'ready'
  },
  {
    id: 'school_finance_accounting',
    description: 'School Finance General Ledger & Accounting (Chart of Accounts, immutable balanced double-entry journals, reversal-only corrections, expense/payroll/disbursement segregation of duties, and Trial Balance/Income Statement/Balance Sheet reports) strictly separated from platform billing.',
    routes: [
      { method: 'GET', path: exact('/school-finance-accounting/accounts', '/school-finance-accounting/journals') },
      { method: 'GET', path: /^\/school-finance-accounting\/statements\/(?:trial_balance|income_statement|balance_sheet)$/ },
      { method: 'POST', path: exact(
        '/school-finance-accounting/accounts',
        '/school-finance-accounting/accounts/seed-default',
        '/school-finance-accounting/journals',
        '/school-finance-accounting/expenses',
        '/school-finance-accounting/payroll',
        '/school-finance-accounting/disbursements'
      ) },
      { method: 'POST', path: new RegExp(`^/school-finance-accounting/journals/${uuid}/reverse$`, 'i') },
      { method: 'POST', path: new RegExp(`^/school-finance-accounting/expenses/${uuid}/approve$`, 'i') },
      { method: 'POST', path: new RegExp(`^/school-finance-accounting/payroll/${uuid}/approve$`, 'i') },
      { method: 'POST', path: new RegExp(`^/school-finance-accounting/disbursements/${uuid}/authorize$`, 'i') }
    ],
    requiredRepositories: ['SchoolFinanceAccountingService', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 49],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_segregation_of_duties',
      permissions: [
        'school_finance.accounting.read',
        'school_finance.accounting.post',
        'school_finance.expenses.manage',
        'school_finance.expenses.approve',
        'school_finance.payroll.manage',
        'school_finance.payroll.approve',
        'school_finance.statements.read'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/schoolFinance/schoolFinanceAccounting.test.ts',
      'server/features/remediatedFeaturesRls.integration.test.ts'
    ],
    readinessEvidence: [
      'immutable_double_entry_debit_equals_credit_ledger',
      'strict_school_finance_vs_platform_billing_schema_separation'
    ],
    state: 'ready'
  },
  {
    id: 'school_payment_provider_credentials',
    description: 'School-instance-owned PSP credential installation, verification, activation, rotation, rollback, suspension, revocation, disconnection, and audit visibility governed by SCME with Google Secret Manager / Cloud KMS backend and dedicated per-school runtime workload isolation.',
    routes: [
      { method: 'GET', path: /^\/school-payment-credentials\/catalog$/i },
      { method: 'GET', path: new RegExp(`^/school-payment-credentials/schools/${uuid}(?:/readiness|/audit|/${uuid})?$`, 'i') },
      { method: 'POST', path: new RegExp(`^/school-payment-credentials/schools/${uuid}$`, 'i') },
      { method: 'POST', path: new RegExp(`^/school-payment-credentials/schools/${uuid}/${uuid}/(?:verify|activate|rotate|rollback|suspend|revoke|disconnect)$`, 'i') },
      { method: 'GET', path: new RegExp(`^/school-finance/schools/${uuid}/payment-providers(?:/readiness|/audit)?$`, 'i') }
    ],
    requiredRepositories: ['ScmeSchoolPaymentCredentialService', 'PostgresSchoolPaymentRuntimeStore', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 49, 109],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'school_admin_role_database_permission_and_scme_policy',
      permissions: [
        'school_finance.settlement.read',
        'school_finance.settlement.manage'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/scme/schoolPaymentCredentialGovernance.test.ts',
      'server/schoolPaymentRuntime/schoolPaymentRemediation.test.ts'
    ],
    readinessEvidence: [
      'scme_policy_decision_point_and_secret_manager_broker',
      'cross_tenant_and_arbitrary_secret_ref_denial_verified',
      'durable_school_finance_runtime_store_pg_migration_109'
    ],
    state: 'ready'
  },
  {
    id: 'independent_logistics_extensions',
    description: 'Independent provisioning extensions for Gate Security handoff, Digital Library Central Storage quota, Boarding House night curfew roll-calls, and School Transport HMAC replay-protected telemetry & geofencing.',
    routes: [
      { method: 'GET', path: exact('/logistics/independent/gate/readiness', '/logistics/independent/library/quota', '/logistics/independent/boarding/roll-calls') },
      { method: 'POST', path: exact('/logistics/independent/gate/handoff', '/logistics/independent/boarding/roll-calls', '/logistics/independent/transport/telemetry/ingest') }
    ],
    requiredRepositories: ['IndependentLogisticsService', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 47, 50],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission',
      permissions: [
        'logistics.gate.read',
        'logistics.gate.manage',
        'logistics.library.read',
        'logistics.hostel.read',
        'logistics.hostel.manage',
        'logistics.gps.manage'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/logistics/independentLogistics.test.ts',
      'server/features/remediatedFeaturesRls.integration.test.ts'
    ],
    readinessEvidence: [
      'independent_logistics_feature_isolation_and_curfew_roll_calls',
      'hmac_replay_protected_transport_telemetry_and_geofence_alerts'
    ],
    state: 'ready'
  },
  {
    id: 'hybrid_edge_synchronisation',
    description: 'Hybrid Edge Synchronisation engine with cryptographic tenant-bound edge nodes, credential rotation/revocation, idempotent offline mutation push, optimistic concurrency conflict detection/resolution, tombstones, and incremental checkpoint pull.',
    routes: [
      { method: 'GET', path: exact('/edge-sync/nodes', '/edge-sync/pull', '/edge-sync/conflicts', '/edge-sync/health') },
      { method: 'POST', path: exact('/edge-sync/nodes', '/edge-sync/push') },
      { method: 'POST', path: new RegExp(`^/edge-sync/nodes/${uuid}/(?:rotate|revoke)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/edge-sync/conflicts/${uuid}/resolve$`, 'i') }
    ],
    requiredRepositories: ['HybridEdgeSyncService', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 48],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_edge_node_hmac',
      permissions: [
        'edge_sync.read',
        'edge_sync.nodes.manage',
        'edge_sync.sync.execute',
        'edge_sync.conflicts.resolve'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/edgeSync/hybridEdgeSync.test.ts',
      'server/features/remediatedFeaturesRls.integration.test.ts'
    ],
    readinessEvidence: [
      'cryptographic_edge_node_identity_and_revocation',
      'idempotent_offline_push_conflict_resolution_and_tombstones'
    ],
    state: 'ready'
  },
  {
    id: 'quality_assurance_engine',
    description: 'Persistent, immutable, read-only Quality Assurance verification engine executing real database, Forced-RLS, capability, RBAC, storage, domain/TLS, edge-sync, and accounting invariant suites with release-blocker classification.',
    routes: [
      { method: 'GET', path: exact('/qa/suites', '/qa/runs') },
      { method: 'GET', path: new RegExp(`^/qa/runs/${uuid}$`, 'i') },
      { method: 'POST', path: exact('/qa/runs') }
    ],
    requiredRepositories: ['QaExecutionEngine', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 50],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission',
      permissions: ['qa.runs.read', 'qa.runs.execute']
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/qa/qaExecutionEngine.test.ts',
      'server/features/remediatedFeaturesRls.integration.test.ts'
    ],
    readinessEvidence: [
      'read_only_server_verification_suites_with_immutable_persistence',
      'zero_fabricated_client_pass_results'
    ],
    state: 'ready'
  },
  {
    id: 'lesson_planning_approval',
    description: 'Independent Lesson Planning & Approval workflow with immutable version history, submit/resubmit transitions, HOD/Principal approve/reject enforcement, self-approval protection, and optional CMAG notification dispatch.',
    routes: [
      { method: 'GET', path: exact('/lesson-plans') },
      { method: 'POST', path: exact('/lesson-plans') },
      { method: 'GET', path: new RegExp(`^/lesson-plans/${uuid}$`, 'i') },
      { method: 'PATCH', path: new RegExp(`^/lesson-plans/${uuid}$`, 'i') },
      { method: 'POST', path: new RegExp(`^/lesson-plans/${uuid}/(?:submit|review)$`, 'i') },
      { method: 'GET', path: new RegExp(`^/lesson-plans/${uuid}/(?:versions|reviews)$`, 'i') }
    ],
    requiredRepositories: ['LessonPlanningService', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 25, 51],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_reviewer_segregation',
      permissions: [
        'lesson_plans.read',
        'lesson_plans.manage',
        'lesson_plans.submit',
        'lesson_plans.review',
        'lesson_plans.approve'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/lessonPlanning/lessonPlanning.test.ts'],
    readinessEvidence: [
      'forced_rls_lesson_plan_versions_and_review_events',
      'self_approval_prevention_and_mandatory_rejection_reason'
    ],
    state: 'ready'
  },
  {
    id: 'academic_analytics',
    description: 'Real PostgreSQL-backed, tenant-isolated, dependency-aware Academic Analytics engine covering curriculum coverage, subject/class/teacher/term aggregations, role-scoped visibility, snapshot refresh, and audited CSV/JSON exports.',
    routes: [
      {
        method: 'GET',
        path: exact(
          '/analytics/overview',
          '/analytics/coverage',
          '/analytics/subjects',
          '/analytics/classes',
          '/analytics/teachers',
          '/analytics/terms'
        )
      },
      { method: 'POST', path: exact('/analytics/refresh', '/analytics/export') }
    ],
    requiredRepositories: ['AcademicAnalyticsService', 'AuthorizationRepository'],
    requiredMigrations: [8, 9, 10, 25, 51],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_role_scoped_analytics_visibility',
      permissions: [
        'analytics.read',
        'analytics.export',
        'analytics.refresh'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/analytics/academicAnalytics.test.ts'],
    readinessEvidence: [
      'real_postgresql_aggregations_with_zero_static_fixtures',
      'explicit_dependency_aware_unavailable_analytics_disclosure'
    ],
    state: 'ready'
  },
  {
    id: 'sirat_school_auth_public',
    description: 'School Instance Reusable Authentication Template (SIRAT) pre-session endpoints for portal configuration, instance-bound Google OIDC PKCE/JWKS callback, refresh-token rotation with reuse detection, CMAG password recovery, and policy-gated self-registration.',
    routes: [
      { method: 'GET', path: exact('/schools/auth/portal-config') },
      {
        method: 'POST',
        path: exact(
          '/schools/auth/google/instance/start',
          '/schools/auth/google/instance/callback',
          '/schools/auth/refresh',
          '/schools/auth/recovery/request',
          '/schools/auth/recovery/complete',
          '/schools/auth/register',
          '/schools/auth/first-admin/onboard'
        )
      }
    ],
    requiredRepositories: ['SiratAuthService', 'CmagOtpService', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 34, 40, 52, 85],
    authentication: 'none',
    authorization: { rule: 'public', permissions: [] },
    tenantContext: 'none',
    acceptanceTests: ['server/authorization/siratAuthTemplate.test.ts'],
    readinessEvidence: [
      'google_oidc_rs256_jwks_and_redirect_allowlist',
      'explicit_google_identity_linking_enforced',
      'refresh_token_rotation_and_reuse_family_revocation',
      'cmag_backed_password_recovery_and_session_invalidation',
      'first_admin_onboarding_gated_on_sirat_and_central_iam'
    ],
    state: 'ready'
  },
  {
    id: 'sirat_school_auth_management',
    description: 'Authenticated school-instance authentication configuration, explicit Google identity linking/unlinking, instance session binding validation, re-authentication, password change, school-scoped custom roles, and verified guardian ward isolation.',
    routes: [
      {
        method: 'GET',
        path: exact(
          '/schools/auth/config',
          '/schools/auth/identities',
          '/schools/auth/custom-roles',
          '/schools/auth/guardian/wards'
        )
      },
      { method: 'PATCH', path: exact('/schools/auth/config') },
      {
        method: 'POST',
        path: exact(
          '/schools/auth/google/link',
          '/schools/auth/google/link/start',
          '/schools/auth/google/link/complete',
          '/schools/auth/session/validate',
          '/schools/auth/reauthenticate',
          '/schools/auth/password/change',
          '/schools/auth/custom-roles'
        )
      },
      {
        method: 'DELETE',
        path: /^\/schools\/auth\/google\/link\/[0-9a-f-]{36}$/i
      }
    ],
    requiredRepositories: ['SiratAuthService', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 34, 40, 52, 85],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission',
      permissions: [
        'auth.config.read',
        'auth.config.manage',
        'auth.roles.custom.manage',
        'auth.google.link',
        'guardians.read'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/authorization/siratAuthTemplate.test.ts'],
    readinessEvidence: [
      'forced_rls_school_auth_configurations',
      'anti_escalation_custom_roles_and_guardian_ward_isolation',
      'cross_instance_session_binding_enforcement',
      'authenticated_google_pkce_linking_and_safe_unlinking'
    ],
    state: 'ready'
  },
  {
    id: 'sirat_central_iam_verification_bridge',
    description: 'Central IAM privileged identity verification bridge and SIRAT activation readiness evaluation that verify control-plane authority, ownership attestations, and school auth readiness without ever bypassing local school-instance authentication or issuing school sessions.',
    routes: [
      { method: 'POST', path: exact('/platform/auth/central-iam/verify') },
      {
        method: 'GET',
        path: /^\/platform\/auth\/sirat\/readiness\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/i
      }
    ],
    requiredRepositories: ['SiratAuthService', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 34, 52, 85],
    authentication: 'platform_administrator',
    authorization: { rule: 'platform_administrator_central_iam_bridge', permissions: [] },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: ['server/authorization/siratAuthTemplate.test.ts'],
    readinessEvidence: [
      'central_iam_requires_local_login_db_constraint',
      'central_iam_never_issues_school_session',
      'central_iam_signed_ownership_assertion_verified',
      'sirat_activation_readiness_gate_enforced'
    ],
    state: 'ready'
  },
  {
    id: 'platform_admin_google_sso_public',
    description: 'Shared Curriculum Server Administration Plane & Curriculum Flow Google OAuth 2.0 / OIDC SSO handshake, callback verification, single-use cross-surface handoff exchange, session restoration, refresh-token rotation, and cross-surface logout endpoints.',
    routes: [
      {
        method: 'GET',
        path: exact(
          '/platform/auth/google/start',
          '/platform/auth/google/callback',
          '/platform/auth/google/callback/',
          '/platform/auth/session'
        )
      },
      {
        method: 'POST',
        path: exact(
          '/platform/auth/handoff/exchange',
          '/platform/auth/refresh',
          '/platform/auth/logout'
        )
      }
    ],
    requiredRepositories: ['PlatformAdminGoogleSsoService'],
    requiredMigrations: [8, 10, 65, 66],
    authentication: 'none',
    authorization: { rule: 'public', permissions: [] },
    tenantContext: 'none',
    acceptanceTests: ['server/authorization/platformAdminGoogleSso.test.ts'],
    readinessEvidence: [
      'google_oidc_pkce_s256_jwks_verification',
      'central_iam_independent_dual_surface_authorization',
      'short_lived_single_use_cross_surface_handoff_codes',
      'http_only_session_and_refresh_token_rotation',
      'strict_separation_from_school_sirat_auth'
    ],
    state: 'ready'
  },
  {
    id: 'platform_admin_google_sso_management',
    description: 'Authenticated shared Administration Plane & Curriculum Flow Google identity linking, unlinking, cross-surface handoff issuance, centralized session revocation, and correlated authentication audit inspection.',
    routes: [
      {
        method: 'GET',
        path: exact('/platform/auth/audit')
      },
      {
        method: 'POST',
        path: exact(
          '/platform/auth/handoff/create',
          '/platform/auth/google/link/start',
          '/platform/auth/google/unlink',
          '/platform/auth/sessions/revoke'
        )
      }
    ],
    requiredRepositories: ['PlatformAdminGoogleSsoService'],
    requiredMigrations: [8, 10, 65, 66],
    authentication: 'platform_administrator',
    authorization: { rule: 'central_iam_platform_admin', permissions: [] },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: ['server/authorization/platformAdminGoogleSso.test.ts'],
    readinessEvidence: [
      'explicit_one_to_one_google_identity_linking',
      'cross_surface_central_revocation_and_append_only_audit_log'
    ],
    state: 'ready'
  },
  {
    id: 'curriculum_flow_admin_operations',
    description: 'Curriculum Flow administrative and operational surface endpoints for provisioning status, tenant configuration overview, and feature provisioning evaluation protected by Central IAM Flow authorization.',
    routes: [
      {
        method: 'GET',
        path: exact(
          '/flow/admin/overview',
          '/flow/admin/provisioning-status'
        )
      },
      {
        method: 'POST',
        path: exact('/flow/admin/feature-flags/evaluate')
      }
    ],
    requiredRepositories: ['PlatformAdminGoogleSsoService'],
    requiredMigrations: [8, 10, 65, 66],
    authentication: 'platform_administrator',
    authorization: {
      rule: 'central_iam_curriculum_flow_admin',
      permissions: ['flow.admin.access', 'flow.monitoring.read', 'flow.features.manage']
    },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: ['server/authorization/platformAdminGoogleSso.test.ts'],
    readinessEvidence: [
      'independent_central_iam_curriculum_flow_rbac',
      'server_only_admins_and_sirat_tokens_rejected_from_flow_admin'
    ],
    state: 'ready'
  },
  {
    id: 'central_iam_school_ownership_authority',
    description: 'Curriculum Server Central IAM authoritative School Ownership Registry, legal entity and representative verification, evidence vault isolation, short-lived signed ownership assertions, principal and ICT staff appointment authority chain, formal ownership transfers, and revocation propagation.',
    routes: [
      { method: 'GET', path: exact('/platform/central-iam/ownership/records') },
      { method: 'POST', path: exact('/platform/central-iam/ownership/records') },
      { method: 'GET', path: /^\/platform\/central-iam\/ownership\/records\/[0-9a-f-]+$/i },
      {
        method: 'POST',
        path: /^\/platform\/central-iam\/ownership\/records\/[0-9a-f-]+\/(?:evidence|representatives|verify|assertions|suspend-or-revoke|appointments|transfers)$/i
      },
      {
        method: 'POST',
        path: /^\/platform\/central-iam\/ownership\/transfers\/[0-9a-f-]+\/(?:progress|complete)$/i
      },
      { method: 'GET', path: /^\/platform\/central-iam\/ownership\/activation-eligibility\/[0-9a-f-]+$/i }
    ],
    requiredRepositories: ['CentralOwnershipService', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 34, 52, 56],
    authentication: 'platform_administrator',
    authorization: { rule: 'platform_administrator_central_iam_ownership', permissions: [] },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: ['server/authorization/centralOwnership.test.ts'],
    readinessEvidence: [
      'authoritative_control_plane_school_ownership_registry',
      'signed_short_lived_anti_replay_ownership_assertions',
      'forced_rls_central_evidence_isolation_and_immutable_history'
    ],
    state: 'ready'
  },
  {
    id: 'school_instance_ownership_reconciliation',
    description: 'Tenant-scoped read-only local ownership mirror status, signed Central IAM assertion validation for local proprietor membership activation after independent local authentication, and fail-closed rejection of local ownership mutation or transfer attempts.',
    routes: [
      { method: 'GET', path: exact('/schools/auth/ownership/status') },
      { method: 'POST', path: exact('/schools/auth/ownership/activate-proprietor') },
      { method: 'POST', path: exact('/schools/auth/ownership/records', '/schools/auth/ownership/transfer', '/schools/auth/ownership/override') },
      { method: 'PUT', path: /^\/schools\/auth\/ownership\/(?:records(?:\/[0-9a-f-]+)?|transfer|override)$/i },
      { method: 'PATCH', path: /^\/schools\/auth\/ownership\/(?:records(?:\/[0-9a-f-]+)?|transfer|override)$/i },
      { method: 'DELETE', path: /^\/schools\/auth\/ownership\/(?:records(?:\/[0-9a-f-]+)?|transfer|override)$/i }
    ],
    requiredRepositories: ['CentralOwnershipService', 'AuthorizationRepository'],
    requiredMigrations: [8, 10, 34, 52, 56],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'active_tenant_membership_with_central_iam_assertion',
      permissions: ['auth.config.read']
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/authorization/centralOwnership.test.ts'],
    readinessEvidence: [
      'read_only_local_ownership_mirror_rls',
      'local_proprietor_self_assignment_blocked',
      'ownership_assertion_rejected_as_session_token'
    ],
    state: 'ready'
  },
  {
    id: 'hr_management_public_portal',
    description: 'School-instance-scoped public recruitment portal endpoints for viewing published school vacancies, submitting scanned job applications with applicant communication consent, tracking status via constant-time tracking secret, and withdrawing applications.',
    routes: [
      { method: 'GET', path: new RegExp(`^/hr/public/${uuid}/portal$`, 'i') },
      {
        method: 'POST',
        path: new RegExp(`^/hr/public/${uuid}/applications(?:/(?:track|withdraw))?$`, 'i')
      }
    ],
    requiredRepositories: ['HrManagementService', 'HrDocumentScanner'],
    requiredMigrations: [8, 9, 10, 53],
    authentication: 'none',
    authorization: { rule: 'public', permissions: [] },
    tenantContext: 'none',
    acceptanceTests: ['server/hr/hrManagement.test.ts'],
    readinessEvidence: [
      'school_scoped_public_recruitment_portal_isolated_from_school_users',
      'byte_level_document_validation_and_malware_scanning',
      'constant_time_applicant_tracking_secret_and_rate_limiting'
    ],
    state: 'ready'
  },
  {
    id: 'hr_management_school_suite',
    description: 'School-instance-owned Curriculum Flow Human Resource Management Suite (CF-HR) covering HR configuration, campaigns, vacancies, 12-stage human-gated recruitment, interviews/assessments, offers/onboarding, employee records/directory, scanned personnel documents, employment lifecycle/separation, Principal staff assignments, school-provisioned HR email/messaging, 15 HR reports, and immutable audit logs with zero Central IAM or CMAG dependencies.',
    routes: [
      {
        method: 'GET',
        path: exact(
          '/hr/config',
          '/hr/vacancies',
          '/hr/applications',
          '/hr/employees',
          '/hr/directory',
          '/hr/documents',
          '/hr/communications/logs',
          '/hr/reports',
          '/hr/audit',
          '/hr/separations/applications',
          '/asam/persistence-status',
          '/asam/readiness',
          '/asam/policy',
          '/asam/campuses',
          '/asam/staff',
          '/asam/devices',
          '/asam/pairings',
          '/asam/records',
          '/asam/commissioning',
          '/asam/audit-logs'
        )
      },
      { method: 'GET', path: new RegExp(`^/hr/documents/${uuid}/download$`, 'i') },
      { method: 'PATCH', path: exact('/hr/config') },
      { method: 'PATCH', path: new RegExp(`^/hr/vacancies/${uuid}/status$`, 'i') },
      { method: 'PUT', path: exact('/hr/communications/channels', '/asam/policy') },
      {
        method: 'POST',
        path: exact(
          '/hr/campaigns',
          '/hr/vacancies',
          '/hr/interviews',
          '/hr/offers',
          '/hr/documents',
          '/hr/lifecycle/transitions',
          '/hr/lifecycle/contracts',
          '/hr/lifecycle/leave',
          '/hr/lifecycle/training',
          '/hr/lifecycle/appraisals',
          '/hr/lifecycle/disciplinary',
          '/hr/lifecycle/separations',
          '/hr/separations/applications',
          '/hr/assignments',
          '/hr/communications/send',
          '/hr/communications/retry',
          '/asam/campuses',
          '/asam/staff',
          '/asam/devices',
          '/asam/pairings',
          '/asam/onboarding/employment-bindings',
          '/asam/onboarding/otp/request',
          '/asam/onboarding/otp/verify',
          '/asam/onboarding/mobile-device/register',
          '/asam/onboarding/location-consent',
          '/asam/onboarding/location-readiness',
          '/asam/commissioning/step'
        )
      },
      { method: 'POST', path: new RegExp(`^/hr/documents/${uuid}/rescan$`, 'i') },
      { method: 'POST', path: new RegExp(`^/hr/applications/${uuid}/stage$`, 'i') },
      { method: 'POST', path: new RegExp(`^/hr/interviews/${uuid}/assessments$`, 'i') },
      { method: 'POST', path: new RegExp(`^/hr/offers/${uuid}/onboard$`, 'i') },
      { method: 'POST', path: new RegExp(`^/hr/separations/applications/${uuid}/(?:clearance|principal-decision)$`, 'i') }
    ],
    requiredRepositories: ['HrManagementService', 'HrCommunicationService', 'AuthorizationRepository', 'PostgresAsamDurableRepository'],
    requiredMigrations: [8, 9, 10, 31, 34, 39, 47, 52, 53, 86, 102, 107, 108, 114],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'school_local_hr_rbac_and_zero_central_iam_access',
      permissions: [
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
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/hr/hrManagement.test.ts'],
    readinessEvidence: [
      'forced_rls_25_school_isolated_hr_tables',
      'two_school_isolation_and_independent_staff_movement_verified',
      'zero_central_iam_and_zero_cmag_dependencies_verified',
      'immutable_employment_history_and_audit_triggers'
    ],
    state: 'ready'
  },
  {
    id: 'school_gemini_assessment_generation_engine',
    description:
      'Multi-tenant, school-specific Gemini AI question, variable question, test, continuous assessment, and examination generation engine grounded in approved central textbooks with cross-school uniqueness enforcement, durable generation jobs, immutable published exam snapshots, and snapshot-bound printable papers.',
    routes: [
      {
        method: 'POST',
        path: exact(
          '/question-bank/generate',
          '/question-bank/variable-questions',
          '/assessments/generate',
          '/assessments/jobs/recover'
        )
      },
      {
        method: 'PATCH',
        path: new RegExp(`^/question-bank/items/${uuid}$`, 'i')
      },
      {
        method: 'GET',
        path: exact('/assessments/jobs', '/assessments/papers', '/assessments/usage')
      },
      {
        method: 'GET',
        path: new RegExp(`^/assessments/jobs/${uuid}$`, 'i')
      },
      {
        method: 'POST',
        path: new RegExp(`^/assessments/jobs/${uuid}/cancel$`, 'i')
      },
      {
        method: 'GET',
        path: new RegExp(`^/assessments/exams/${uuid}$`, 'i')
      },
      {
        method: 'POST',
        path: new RegExp(`^/assessments/exams/${uuid}/(?:review|publish|printable)$`, 'i')
      },
      {
        method: 'GET',
        path: new RegExp(`^/assessments/exams/${uuid}/(?:student-view|marking-scheme|printable)$`, 'i')
      }
    ],
    requiredRepositories: [
      'PostgresSchoolAssessmentRepository',
      'CentralTextbookRetrievalAdapter',
      'GeminiAssessmentClient'
    ],
    requiredMigrations: [8, 10, 15, 16, 25, 35, 54, 67],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_instance_scope',
      permissions: [
        'assessments.generate',
        'assessments.read',
        'assessments.review',
        'assessments.publish',
        'assessments.marking_scheme.read',
        'assessments.usage.read',
        'question_bank.manage'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/assessments/schoolAssessmentGeneration.test.ts',
      'server/assessments/examinationProductionIntegrity.test.ts'
    ],
    readinessEvidence: [
      'approved_central_textbook_grounding',
      'privacy_preserving_cross_school_uniqueness_registry',
      'immutable_published_exam_snapshots',
      'snapshot_bound_official_printable_papers',
      'forced_postgresql_rls_school_assessment_persistence'
    ],
    state: 'ready'
  },
  {
    id: 'school_question_bank_content_provisioning',
    description:
      'Optional, provisionable school-instance Question Bank & Content Provisioning supporting mutually exclusive Mode A (school-owned textbooks, starter packages, bulk imports, blueprints, review) and Mode B (approved central AI textbook bank via Gemini), with encrypted external backup credentials, storage/AI entitlement governance, and resumable checkpointed initialization jobs.',
    routes: [
      {
        method: 'GET',
        path: exact(
          '/question-bank/provisioning/config',
          '/question-bank/provisioning/overview',
          '/question-bank/provisioning/jobs',
          '/question-bank/textbooks'
        )
      },
      {
        method: 'PUT',
        path: exact('/question-bank/provisioning/config')
      },
      {
        method: 'POST',
        path: exact(
          '/question-bank/provisioning/switch-mode',
          '/question-bank/provisioning/disable',
          '/question-bank/provisioning/initialize',
          '/question-bank/textbooks'
        )
      },
      {
        method: 'GET',
        path: new RegExp(`^/question-bank/provisioning/jobs/${uuid}$`, 'i')
      },
      {
        method: 'POST',
        path: new RegExp(`^/question-bank/provisioning/jobs/${uuid}/(?:retry|cancel)$`, 'i')
      },
      {
        method: 'PATCH',
        path: new RegExp(`^/question-bank/textbooks/${uuid}$`, 'i')
      },
      {
        method: 'POST',
        path: new RegExp(`^/question-bank/textbooks/${uuid}/review$`, 'i')
      },
      {
        method: 'GET',
        path: new RegExp(`^/question-bank/textbooks/${uuid}/versions$`, 'i')
      }
    ],
    requiredRepositories: [
      'QuestionBankProvisioningService',
      'SchoolTextbookRepository',
      'InstanceQuestionBankRepository',
      'CentralStorageService'
    ],
    requiredMigrations: [8, 10, 15, 25, 35, 47, 51, 54, 67, 68],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'database_permission_and_instance_scope',
      permissions: [
        'question_bank.provisioning.read',
        'question_bank.provisioning.manage',
        'question_bank.textbooks.read',
        'question_bank.textbooks.manage',
        'question_bank.textbooks.review'
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/questionBank/questionBankProvisioning.test.ts'],
    readinessEvidence: [
      'mutually_exclusive_mode_a_and_mode_b_provisioning',
      'forced_rls_school_textbook_repository_and_versions',
      'encrypted_external_backup_vault_and_storage_quota_enforcement',
      'resumable_checkpointed_initialization_jobs_and_ai_caps'
    ],
    state: 'ready'
  },
  {
    id: 'institutional_verification_control_plane',
    description: 'Central IAM institutional legal verification (CAC via Prembly or controlled manual verification), separate educational operating authorization, multi-governance representative authority, deferred 6-month individual KYC compliance management, and compliance policy governance.',
    routes: [
      {
        method: 'GET',
        path: exact(
          '/platform/central-iam/verification/jurisdictions',
          '/platform/central-iam/verification/provider-health',
          '/platform/central-iam/verification/overview'
        )
      },
      {
        method: 'GET',
        path: new RegExp(`^/platform/central-iam/verification/schools/${uuid}/dossier$`, 'i')
      },
      {
        method: 'POST',
        path: exact('/platform/central-iam/verification/process-deadlines')
      },
      {
        method: 'PUT',
        path: exact('/platform/central-iam/verification/policy')
      },
      {
        method: 'POST',
        path: new RegExp(
          `^/platform/central-iam/verification/schools/${uuid}/(?:legal-entity|legal-entity-link/verify|educational-authorization|representatives|governance|approve-onboarding)$`,
          'i'
        )
      },
      {
        method: 'POST',
        path: new RegExp(
          `^/platform/central-iam/verification/schools/${uuid}/legal-entity/${uuid}/(?:verify-cac|manual-review)$`,
          'i'
        )
      },
      {
        method: 'POST',
        path: new RegExp(
          `^/platform/central-iam/verification/educational-authorizations/${uuid}/review$`,
          'i'
        )
      },
      {
        method: 'POST',
        path: new RegExp(
          `^/platform/central-iam/verification/representatives/${uuid}/(?:review-authority|extend-kyc)$`,
          'i'
        )
      }
    ],
    requiredRepositories: [
      'PostgresInstitutionalVerificationRepository',
      'InstitutionVerificationOrchestrator',
      'PremblyVerificationAdapter',
      'ScmeService'
    ],
    requiredMigrations: [56, 82],
    authentication: 'platform_administrator',
    authorization: {
      rule: 'central_iam_platform_admin_compliance',
      permissions: []
    },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: ['server/verification/institutionalVerification.test.ts'],
    readinessEvidence: [
      'migration_082_forced_rls_and_immutable_verification_audit_triggers',
      'scme_backed_prembly_credentials_and_fail_closed_adapter',
      'separate_institutional_legal_and_educational_authorization_gates',
      'deferred_6_calendar_month_individual_kyc_without_school_shutdown'
    ],
    state: 'ready'
  },
  {
    id: 'institutional_verification_school_self_service',
    description: 'School-scoped representative verification status, deferred Prembly individual KYC initiation, and sensitive operation compliance evaluation.',
    routes: [
      { method: 'GET', path: exact('/schools/me/verification/status') },
      {
        method: 'POST',
        path: new RegExp(
          `^/schools/me/verification/representatives/${uuid}/(?:verify-kyc|evaluate-sensitive-operation)$`,
          'i'
        )
      }
    ],
    requiredRepositories: [
      'PostgresInstitutionalVerificationRepository',
      'RepresentativeIdentityVerificationService'
    ],
    requiredMigrations: [56, 82],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'active_school_membership_scoped_verification',
      permissions: ['school.verification.read', 'school.verification.kyc.submit']
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/verification/institutionalVerification.test.ts'],
    readinessEvidence: [
      'strict_cross_school_representative_isolation',
      'client_spoofed_verification_status_rejection'
    ],
    state: 'ready'
  },
  {
    id: 'prembly_verification_webhook',
    description: 'Cryptographically signed (X-Prembly-Signature HMAC-SHA256), replay-protected, idempotent Prembly asynchronous verification reconciliation webhook.',
    routes: [
      { method: 'POST', path: exact('/webhooks/prembly/verification') }
    ],
    requiredRepositories: ['PostgresInstitutionalVerificationRepository', 'VerificationWebhookHandler'],
    requiredMigrations: [82],
    authentication: 'none',
    authorization: {
      rule: 'public',
      permissions: []
    },
    tenantContext: 'none',
    acceptanceTests: ['server/verification/institutionalVerification.test.ts'],
    readinessEvidence: [
      'hmac_sha256_timing_safe_webhook_signature_verification',
      'replay_window_and_idempotency_ledger_enforcement',
      'monotonic_timestamp_stale_callback_protection'
    ],
    state: 'ready'
  },
  {
    id: 'central_iam_customer_auth',
    description: 'Central IAM institutional customer authentication (registration, password login, and verified Google OIDC ID token sign-in) separated from platform super_admin and school-instance SIRAT.',
    routes: [
      {
        method: 'POST',
        path: exact('/customer/auth/register', '/customer/auth/login', '/customer/auth/google')
      }
    ],
    requiredRepositories: ['CustomerAuthAndOnboardingService'],
    requiredMigrations: [86],
    authentication: 'none',
    authorization: { rule: 'public', permissions: [] },
    tenantContext: 'none',
    acceptanceTests: ['server/fourUnitPlatformIntegration.test.ts'],
    readinessEvidence: [
      'migration_086_central_customer_identities_forced_rls',
      'distinct_central_customer_jwt_scope_isolated_from_super_admin_and_sirat'
    ],
    state: 'ready'
  },
  {
    id: 'customer_onboarding_iiape_commercial',
    description: 'Authenticated institutional customer onboarding save/resume, durable versioned IIAPE profile evaluation/revision, Authoritative Price Book commercial proposals/agreement acceptance, and fail-closed entitlement payment initialization/independent settlement verification (BILLING_PAYMENTS_LIVE_ENABLED=false until live PSP commissioning).',
    routes: [
      { method: 'GET', path: exact('/customer/onboarding/applications') },
      { method: 'POST', path: exact('/customer/onboarding/applications', '/customer/onboarding/applications/submit', '/customer/iiape/evaluate', '/customer/commercial/proposals') },
      { method: 'GET', path: new RegExp(`^/customer/onboarding/applications/${uuid}$`, 'i') },
      { method: 'POST', path: new RegExp(`^/customer/onboarding/applications/${uuid}/submit$`, 'i') },
      { method: 'POST', path: new RegExp(`^/customer/iiape/profiles/${uuid}/(?:request|revise)$`, 'i') },
      { method: 'GET', path: new RegExp(`^/customer/commercial/entitlements/${uuid}(?:/payment-status)?$`, 'i') },
      { method: 'POST', path: new RegExp(`^/customer/commercial/entitlements/${uuid}/accept$`, 'i') },
      { method: 'POST', path: new RegExp(`^/customer/commercial/entitlements/${uuid}/payments/(?:initialize|verify)$`, 'i') }
    ],
    requiredRepositories: [
      'CustomerAuthAndOnboardingService',
      'DurableIiapeService',
      'CommercialEntitlementService',
      'CommercialPlatformEngine',
      'BillingRemediationEngine'
    ],
    requiredMigrations: [86],
    authentication: 'central_customer_session',
    authorization: {
      rule: 'verified_central_customer_ownership',
      permissions: ['customer.onboarding.manage', 'customer.iiape.manage', 'customer.commercial.accept']
    },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: [
      'server/fourUnitPlatformIntegration.test.ts',
      'server/commercial/endToEndCommercialBillingAndProvisioning.test.ts'
    ],
    readinessEvidence: [
      'durable_save_and_resume_onboarding_applications',
      'versioned_iiape_profiles_shared_supabase_vs_dedicated_cloud_sql',
      'published_price_book_only_commercial_entitlements',
      'independent_settlement_verification_and_snapshot_hash_enforcement',
      'live_psp_execution_disabled_until_commissioned_billing_payments_live_enabled_false'
    ],
    state: 'ready'
  },
  {
    id: 'customer_commercial_payment_webhooks',
    description: 'HMAC-SHA512/HMAC-SHA256 signature-verified Paystack and Flutterwave commercial onboarding payment settlement webhooks with idempotent replay protection and fail-closed entitlement reconciliation (BILLING_PAYMENTS_LIVE_ENABLED=false until live PSP commissioning).',
    routes: [
      { method: 'POST', path: /^\/customer\/commercial\/webhooks\/(?:paystack|flutterwave)$/i }
    ],
    requiredRepositories: [
      'CommercialEntitlementService',
      'BillingRemediationEngine'
    ],
    requiredMigrations: [86],
    authentication: 'none',
    authorization: { rule: 'public', permissions: [] },
    tenantContext: 'none',
    acceptanceTests: ['server/commercial/endToEndCommercialBillingAndProvisioning.test.ts'],
    readinessEvidence: [
      'hmac_verified_commercial_psp_webhook_reconciliation',
      'idempotent_webhook_replay_protection_and_entitlement_activation'
    ],
    state: 'ready'
  },
  {
    id: 'platform_onboarding_iiape_commercial_governance',
    description: 'Platform administrator approval gates for institutional verification outcomes, IIAPE architecture profile approvals, zero-payment commercial authorizations, entitlement governance suspension/revocation/reinstatement, refunds, and auditable CS-TAME to CS-IIME capacity recommendations.',
    routes: [
      { method: 'GET', path: exact('/server/admin/traffic/capacity-recommendations') },
      { method: 'POST', path: exact('/server/admin/traffic/capacity-recommendations') },
      { method: 'POST', path: new RegExp(`^/platform/onboarding/applications/${uuid}/verification-outcome$`, 'i') },
      { method: 'POST', path: new RegExp(`^/platform/iiape/profiles/${uuid}/approve$`, 'i') },
      { method: 'POST', path: new RegExp(`^/platform/commercial/entitlements/${uuid}/authorize-zero-payment$`, 'i') },
      { method: 'POST', path: new RegExp(`^/platform/commercial/entitlements/${uuid}/(?:governance|refund)$`, 'i') },
      { method: 'POST', path: new RegExp(`^/csiime/capacity-recommendations/${uuid}/review$`, 'i') }
    ],
    requiredRepositories: [
      'CustomerAuthAndOnboardingService',
      'DurableIiapeService',
      'CommercialEntitlementService',
      'BillingRemediationEngine',
      'CsTameToCsIimeCapacityHandoffService'
    ],
    requiredMigrations: [86],
    authentication: 'platform_administrator',
    authorization: { rule: 'verified_platform_administrator', permissions: [] },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: [
      'server/fourUnitPlatformIntegration.test.ts',
      'server/commercial/endToEndCommercialBillingAndProvisioning.test.ts'
    ],
    readinessEvidence: [
      'platform_admin_only_iiape_and_zero_payment_approval_gates',
      'platform_admin_only_entitlement_governance_and_refund_controls',
      'auditable_cstame_to_csiime_5d_capacity_recommendation_handoff'
    ],
    state: 'ready'
  },
  {
    id: 'student_transcript_and_transfer_boundary',
    description: 'Principal-approved student official transcript workflow for authenticated students and verified parents/guardians, plus permanent 410 rejection of interschool student transfers.',
    routes: [
      { method: 'GET', path: exact('/schools/me/transcripts') },
      { method: 'POST', path: exact('/schools/me/transcripts') },
      { method: 'POST', path: new RegExp(`^/schools/me/transcripts/${uuid}/(?:review|principal-decision)$`, 'i') },
      { method: 'GET', path: new RegExp(`^/schools/me/transcripts/${uuid}/download$`, 'i') },
      { method: 'GET', path: /^\/schools\/me\/students\/transfers(?:\/.*)?$/i },
      { method: 'POST', path: /^\/schools\/me\/students\/transfers(?:\/.*)?$/i }
    ],
    requiredRepositories: ['StudentTranscriptService', 'SchoolAdministrationRepository'],
    requiredMigrations: [9, 34, 86],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'student_or_verified_guardian_applicant_and_principal_approval',
      permissions: ['students.transcripts.apply', 'students.transcripts.approve']
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/fourUnitPlatformIntegration.test.ts'],
    readinessEvidence: [
      'principal_only_transcript_approval_and_signed_downloadable_output',
      'interschool_student_transfer_permanently_rejected_with_410'
    ],
    state: 'ready'
  },
  {
    id: 'commercial_public_catalog',
    description: 'Public sanitized commercial catalog, deterministic quote calculator, and server-side checkout plan selection validator backed exclusively by approved, published Authoritative Price Book versions.',
    routes: [
      { method: 'GET', path: exact('/commercial/catalog/active') },
      { method: 'POST', path: exact('/commercial/checkout/validate-selection', '/commercial/quotes/calculate') }
    ],
    requiredRepositories: [
      'CommercialPlatformEngine',
      'CommercialPriceBookPostgresStore',
      'DurableEngineStateRepository'
    ],
    requiredMigrations: [69, 83, 84],
    authentication: 'none',
    authorization: { rule: 'public', permissions: [] },
    tenantContext: 'none',
    acceptanceTests: [
      'server/commercial/authoritativePriceBookConsolidation.test.ts',
      'server/commercial/commercialProductionPersistenceAndAuth.test.ts'
    ],
    readinessEvidence: [
      'published_only_public_commercial_catalog_sanitization',
      'postgresql_durable_price_book_and_relational_recovery',
      'server_side_checkout_price_tampering_and_stale_version_enforcement'
    ],
    state: 'ready'
  },
  {
    id: 'commercial_price_book_platform_admin',
    description: 'Platform administrator Authoritative Price Book versioning, maker-checker approval, atomic publication, tax/promo/overage governance, billing readiness, and PAYG administration protected by Central IAM SSO cookies/Bearer JWTs and CSRF checks.',
    routes: [
      {
        method: 'GET',
        path: exact(
          '/admin/commercial/price-book',
          '/admin/commercial/price-book/review-report',
          '/admin/commercial/audit-logs',
          '/admin/commercial/financial-reporting',
          '/admin/commercial/billing/overview',
          '/admin/commercial/billing/readiness',
          '/admin/commercial/payg/overview'
        )
      },
      {
        method: 'POST',
        path: exact(
          '/admin/commercial/price-book/versions',
          '/admin/commercial/billing/recurring-cycle/run',
          '/admin/commercial/billing/lease-delinquencies/evaluate',
          '/admin/commercial/billing/refunds',
          '/admin/commercial/payg/consumption/sms',
          '/admin/commercial/payg/consumption/whatsapp',
          '/admin/commercial/payg/invoices/consolidate',
          '/admin/commercial/payg/jobs/run'
        )
      },
      { method: 'POST', path: /^\/admin\/commercial\/price-book\/versions\/[^/]+\/(?:submit|approve|reject|publish)$/ },
      { method: 'POST', path: /^\/admin\/commercial\/price-book\/items\/[^/]+\/approve$/ },
      { method: 'POST', path: /^\/admin\/commercial\/student-overages\/[^/]+\/approve-exception$/ },
      { method: 'POST', path: /^\/admin\/commercial\/wht-credits\/[^/]+\/reconcile$/ },
      { method: 'POST', path: /^\/admin\/commercial\/billing\/subscriptions\/[^/]+\/payment-failure$/ },
      { method: 'POST', path: /^\/admin\/commercial\/payg\/consumption\/[^/]+\/reverse$/ },
      { method: 'POST', path: /^\/admin\/commercial\/payg\/jobs\/[^/]+\/recover$/ },
      {
        method: 'PUT',
        path: exact(
          '/admin/commercial/price-book/items',
          '/admin/commercial/tax-rules',
          '/admin/commercial/promos',
          '/admin/commercial/payg/tariffs'
        )
      },
      {
        method: 'PATCH',
        path: exact(
          '/admin/commercial/price-book/schedule-policy',
          '/admin/commercial/student-overage-policy'
        )
      },
      { method: 'DELETE', path: /^\/admin\/commercial\/price-book\/items\/[^/]+$/ },
      { method: 'DELETE', path: /^\/admin\/commercial\/promos\/[^/]+$/ }
    ],
    requiredRepositories: [
      'CommercialPlatformEngine',
      'CommercialPriceBookPostgresStore',
      'DurableEngineStateRepository',
      'BillingRemediationEngine',
      'PaygServiceBillingEngine'
    ],
    requiredMigrations: [69, 73, 74, 83, 84],
    authentication: 'platform_administrator',
    authorization: {
      rule: 'verified_platform_administrator_central_iam',
      permissions: []
    },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: [
      'server/commercial/authoritativePriceBookConsolidation.test.ts',
      'server/commercial/commercialProductionPersistenceAndAuth.test.ts',
      'server/commercial/commercialPlatform.test.ts'
    ],
    readinessEvidence: [
      'central_iam_sso_cookie_and_bearer_jwt_admin_auth',
      'csrf_origin_and_custom_header_enforcement',
      'maker_checker_dual_approval_and_atomic_publish_supersession',
      'postgresql_durable_snapshot_and_normalized_billing_tables'
    ],
    state: 'ready'
  },
  {
    id: 'commercial_school_billing',
    description: 'Tenant-isolated school commercial agreements, software acquisitions, subscriptions, prepaid wallets, usage billing, fail-closed payment initialization/verification, and PAYG domain/tracking endpoints.',
    routes: [
      { method: 'GET', path: /^\/commercial\/tenants\/[^/]+\/profile$/ },
      { method: 'GET', path: /^\/commercial\/billing\/tenants\/[^/]+\/summary$/ },
      { method: 'GET', path: /^\/commercial\/billing\/receipts\/[^/]+$/ },
      { method: 'GET', path: /^\/commercial\/payg\/tenants\/[^/]+\/dashboard$/ },
      {
        method: 'POST',
        path: exact(
          '/commercial/acquisitions',
          '/commercial/subscriptions',
          '/commercial/invoices/standalone',
          '/commercial/wht-credits',
          '/commercial/continuous-services',
          '/commercial/wallets/topup',
          '/commercial/usage/events',
          '/commercial/usage/statements/invoice',
          '/commercial/student-capacity/evaluate',
          '/commercial/billing/acquisitions/one-time',
          '/commercial/billing/acquisitions/lease-to-own',
          '/commercial/billing/subscriptions',
          '/commercial/billing/continuous-services',
          '/commercial/billing/payments/initialize',
          '/commercial/billing/payments/checkout-return',
          '/commercial/billing/payments/verify',
          '/commercial/payg/domains/register',
          '/commercial/payg/tracking/subscriptions'
        )
      },
      { method: 'POST', path: /^\/commercial\/acquisitions\/[^/]+\/payments$/ },
      { method: 'POST', path: /^\/commercial\/billing\/acquisitions\/[^/]+\/(?:schedule|early-settlement)$/ },
      { method: 'POST', path: /^\/commercial\/billing\/acquisitions\/[^/]+\/installments\/[0-9]+\/obligation$/ },
      { method: 'POST', path: /^\/commercial\/billing\/subscriptions\/[^/]+\/(?:plan-change|cancel)$/ },
      { method: 'POST', path: /^\/commercial\/payg\/domains\/[^/]+\/(?:auto-charge|execute-registration|execute-renewal)$/ },
      { method: 'POST', path: /^\/commercial\/payg\/tracking\/subscriptions\/[^/]+\/cancel$/ }
    ],
    requiredRepositories: [
      'CommercialPlatformEngine',
      'BillingRemediationEngine',
      'PaygServiceBillingEngine',
      'AuthorizationRepository'
    ],
    requiredMigrations: [69, 73, 74, 83, 84],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'verified_tenant_session_and_tenant_isolation',
      permissions: ['commercial.billing.read', 'commercial.billing.manage']
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: [
      'server/commercial/authoritativePriceBookConsolidation.test.ts',
      'server/commercial/commercialProductionPersistenceAndAuth.test.ts',
      'server/commercial/commercialPlatform.test.ts',
      'server/commercial/endToEndCommercialBillingAndProvisioning.test.ts'
    ],
    readinessEvidence: [
      'verified_tenant_jwt_and_active_session_authorization',
      'strict_cross_tenant_commercial_isolation',
      'fail_closed_psp_payment_execution_gate',
      'live_psp_execution_disabled_until_commissioned_billing_payments_live_enabled_false'
    ],
    state: 'ready'
  },
  {
    id: 'cfipre_provisioning_intelligence_layer',
    description: 'Authenticated CFIPRE AI Provisioning Intelligence Layer (CFIPRE-AIL) conversational requirement discovery, OPEX advisory, 8-stage commercial lifecycle separation (OPEX estimate approval never equals payment settlement), fail-closed commercial entitlement verification, and human-in-the-loop provisioning handoff with PostgreSQL durable session persistence.',
    routes: [
      { method: 'GET', path: exact('/cfipre/ail/catalog') },
      { method: 'POST', path: exact('/cfipre/ail/sessions') },
      { method: 'GET', path: /^\/cfipre\/ail\/sessions\/[A-Za-z0-9_-]+(?:\/status)?$/ },
      { method: 'POST', path: /^\/cfipre\/ail\/sessions\/[A-Za-z0-9_-]+\/(?:messages|select-option|approval|submit|internal-approval|diagnose)$/ }
    ],
    requiredRepositories: [
      'CfipreAiIntelligenceService',
      'DurableEngineStateRepository',
      'CustomerAuthAndOnboardingService',
      'CommercialEntitlementService'
    ],
    requiredMigrations: [83, 86],
    authentication: 'central_customer_session',
    authorization: {
      rule: 'verified_customer_tenant_or_platform_admin_isolation',
      permissions: ['customer.onboarding.manage', 'cfipre.ail.session']
    },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: [
      'server/cfipre/cfipreAil.test.ts',
      'server/criticalBlockersResolution.test.ts',
      'server/commercial/endToEndCommercialBillingAndProvisioning.test.ts'
    ],
    readinessEvidence: [
      'durable_engine_state_postgresql_persistence_fail_closed',
      'cross_tenant_session_isolation_and_prompt_injection_guard',
      'explicit_snapshot_bound_ui_billing_approval_and_human_gate',
      'fail_closed_commercial_entitlement_required_before_provisioning_handoff'
    ],
    state: 'ready'
  },
  {
    id: 'cfipre_readiness_and_provisioning_api',
    description: 'CFIPRE application/feature/template discovery, composition validation, readiness evaluation, SIL readiness verification, durable provisioning requests/contracts/runs, and platform-admin-only controlled scripts and migrations.',
    routes: [
      { method: 'GET', path: exact('/cfipre/applications', '/cfipre/features', '/cfipre/templates', '/cfipre/readiness/blockers', '/cfipre/readiness/suites', '/cfipre/shared-services/readiness', '/cfipre/coverage/migrations', '/cfipre/coverage/apis', '/cfipre/scripts', '/cfipre/migrations/status') },
      { method: 'GET', path: /^\/cfipre\/applications\/[A-Za-z0-9_-]+(?:\/templates)?$/ },
      { method: 'GET', path: /^\/cfipre\/features\/[A-Za-z0-9_-]+(?:\/(?:dependencies|compatibility))?$/ },
      { method: 'GET', path: /^\/cfipre\/readiness\/(?:assessments|evidence)\/[A-Za-z0-9_-]+$/ },
      { method: 'GET', path: /^\/cfipre\/sil\/readiness\/[A-Za-z0-9_-]+$/ },
      { method: 'GET', path: /^\/cfipre\/provisioning\/requests\/[A-Za-z0-9_-]+(?:\/plan)?$/ },
      { method: 'GET', path: /^\/cfipre\/provisioning\/runs\/[A-Za-z0-9_-]+$/ },
      { method: 'GET', path: /^\/cfipre\/scripts\/(?:executions\/)?[A-Za-z0-9_-]+$/ },
      { method: 'GET', path: /^\/cfipre\/migrations\/executions\/[A-Za-z0-9_-]+$/ },
      { method: 'POST', path: exact('/cfipre/features/discover', '/cfipre/compositions/resolve', '/cfipre/compositions/validate', '/cfipre/compositions/compatibility-check', '/cfipre/compositions/dry-run', '/cfipre/dependencies/dry-run', '/cfipre/templates/resolve', '/cfipre/templates/validate', '/cfipre/readiness/evaluate', '/cfipre/readiness/dry-run', '/cfipre/readiness/suites/evaluate', '/cfipre/sil/readiness/verify', '/cfipre/provisioning/requests', '/cfipre/provisioning/plan/dry-run', '/cfipre/configurations/preview/dry-run', '/cfipre/migrations/plan', '/cfipre/migrations/plan/dry-run', '/cfipre/migrations/validate', '/cfipre/migrations/dry-run', '/cfipre/migrations/execute') },
      { method: 'POST', path: /^\/cfipre\/provisioning\/requests\/[A-Za-z0-9_-]+\/(?:plan|submit)$/ },
      { method: 'POST', path: /^\/cfipre\/provisioning\/runs\/[A-Za-z0-9_-]+\/reconcile$/ },
      { method: 'POST', path: /^\/cfipre\/scripts\/executions\/[A-Za-z0-9_-]+\/reconcile$/ },
      { method: 'POST', path: /^\/cfipre\/scripts\/[A-Za-z0-9_-]+\/(?:validate|plan|execute)$/ },
      { method: 'POST', path: /^\/cfipre\/migrations\/executions\/[A-Za-z0-9_-]+\/reconcile$/ }
    ],
    requiredRepositories: [
      'CfipreProvisioningEngine',
      'DurableEngineStateRepository',
      'AuthorizationRepository'
    ],
    requiredMigrations: [8, 10, 47, 83],
    authentication: 'platform_administrator',
    authorization: {
      rule: 'authenticated_cfipre_caller_with_platform_admin_for_scripts_and_migrations',
      permissions: []
    },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: [
      'server/cfipre/cfipreAcceptance.test.ts',
      'server/criticalBlockersResolution.test.ts'
    ],
    readinessEvidence: [
      'durable_engine_state_postgresql_persistence_fail_closed',
      'platform_admin_enforcement_for_scripts_and_migrations',
      'canonical_15_feature_composition_and_readiness_verification'
    ],
    state: 'ready'
  },
  {
    id: 'scme_cs_iam_governance',
    description: 'Embedded CS-IAM universal human identity (CSUID), RBAC/ABAC/ReBAC policy governance, PIAM institutional custody, and service-to-service OIDC token/assertion endpoints inside SCME.',
    routes: [
      {
        method: 'GET',
        path: /^\/scme\/cs-iam\/(?:identities\/csuid_[0-9a-f]{32}|custody\/[^/]+|audit|alerts)$/i
      },
      {
        method: 'POST',
        path: /^\/scme\/cs-iam\/(?:identities(?:\/csuid_[0-9a-f]{32}\/(?:suspend|reactivate))?|policies(?:\/[^/]+\/revoke)?|custody\/(?:claim|delegate|transfer|recover)|migration\/plan|service\/(?:authorize|policy-assertion|tokens\/(?:issue|verify|revoke)|link-proof|link))$/i
      }
    ],
    requiredRepositories: [
      'CsIamIdentityService',
      'PostgresCsIamRepository',
      'ScmeService'
    ],
    requiredMigrations: [100, 106],
    authentication: 'platform_administrator',
    authorization: {
      rule: 'verified_platform_administrator_or_internal_oidc_workload',
      permissions: []
    },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: [
      'server/scme/universalIdentityArchitecture.test.ts',
      'server/scme/f0SiratScmeSecurityBoundary.test.ts',
      'server/scme/csIamEndToEndIntegration.test.ts'
    ],
    readinessEvidence: [
      'migration_106_forced_rls_csiam_governance_tables',
      'opaque_csprng_csuid_human_only_registry',
      'strict_oidc_workload_only_internal_service_routes',
      'fail_closed_rbac_abac_rebac_policy_evaluation',
      'redacted_unified_identity_audit_and_alerts'
    ],
    state: 'ready'
  },
  {
    id: 'legacy_data_migration_engine',
    description: 'F20 School Legacy Data Migration & Historical Records Onboarding Engine (SLDM-HROE): school-local multiformat source document onboarding, Vertex AI advisory extraction, field mapping profiles, formal validation, duplicate reconciliation, Principal/Proprietor approval governance, controlled idempotent historical imports into F1/F2/F3/F4/F10/F11, and immutable audit traceability.',
    routes: [
      {
        method: 'GET',
        path: exact(
          '/legacy-migration/overview',
          '/legacy-migration/projects',
          '/legacy-migration/mapping-profiles',
          '/legacy-migration/settings',
          '/legacy-migration/audit-logs'
        )
      },
      {
        method: 'POST',
        path: exact(
          '/legacy-migration/projects',
          '/legacy-migration/mapping-profiles'
        )
      },
      {
        method: 'PATCH',
        path: exact('/legacy-migration/settings')
      },
      {
        method: 'GET',
        path: new RegExp(`^/legacy-migration/projects/${uuid}(?:/(?:documents|extraction-jobs|staging-records|validation-report|preview|approvals|batches|record-links|reconciliation|audit-logs))?$`, 'i')
      },
      {
        method: 'POST',
        path: new RegExp(`^/legacy-migration/projects/${uuid}/(?:documents|extract|apply-mapping|validate|preview|submit-approval|approve|reject|execute|retry-batch)$`, 'i')
      },
      {
        method: 'PATCH',
        path: new RegExp(`^/legacy-migration/projects/${uuid}/staging-records/${uuid}$`, 'i')
      },
      {
        method: 'GET',
        path: new RegExp(`^/legacy-migration/projects/${uuid}/documents/${uuid}/content$`, 'i')
      }
    ],
    requiredRepositories: [
      'PostgresLegacyMigrationRepository',
      'LegacyMigrationService',
      'VertexAiMultimodalExtractionProvider',
      'DomainMigrationAdapterRegistry'
    ],
    requiredMigrations: [8, 10, 34, 121],
    authentication: 'tenant_user_session',
    authorization: {
      rule: 'tenant_school_legacy_migration_rbac_and_sod',
      permissions: [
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
      ]
    },
    tenantContext: 'transaction_local_tenant',
    acceptanceTests: ['server/legacyMigration/f20LegacyMigrationComprehensive.test.ts'],
    readinessEvidence: [
      'migration_121_forced_rls_and_immutable_evidence_audit_triggers',
      'principal_proprietor_vs_ict_separation_of_duties_enforced',
      'vertex_ai_advisory_only_extraction_with_provenance',
      'idempotent_historical_domain_import_adapters',
      'f11_school_finance_canonical_code_reconciled'
    ],
    state: 'ready'
  }
];

export const LEGACY_API_CAPABILITIES: readonly CapabilityRegistration[] = [
  {
    id: 'legacy_liveness',
    description: 'Legacy public liveness endpoint.',
    routes: [{ method: 'GET', path: exact('/health') }],
    requiredRepositories: [],
    requiredMigrations: [],
    authentication: 'none',
    authorization: { rule: 'public', permissions: [] },
    tenantContext: 'none',
    acceptanceTests: ['server/authorization/schoolAdministrationGuards.test.ts'],
    readinessEvidence: ['static_health_handler'],
    state: 'ready'
  },
  {
    id: 'cs_iime_infrastructure_execution',
    description: 'Platform-administrator infrastructure discovery, reconciliation, script intelligence, immutable execution planning, durable execution engine, authoritative migration coordination, project authorizations, IAM change register, and hash-chained audit evidence.',
    routes: [
      {
        method: 'GET',
        path: exact(
          '/csiime/inventory',
          '/csiime/scripts',
          '/csiime/audit-events',
          '/csiime/migrations/status',
          '/csiime/project-authorizations',
          '/csiime/iam-changes'
        )
      },
      {
        method: 'POST',
        path: exact(
          '/csiime/discovery',
          '/csiime/reconcile',
          '/csiime/plans',
          '/csiime/executions',
          '/csiime/migrations/plan',
          '/csiime/migrations/execute',
          '/csiime/project-authorizations',
          '/csiime/iam-changes'
        )
      },
      {
        method: 'GET',
        path: /^\/csiime\/scripts\/[A-Za-z0-9_-]+(?:\/analysis)?$/
      },
      {
        method: 'POST',
        path: /^\/csiime\/scripts\/[A-Za-z0-9_-]+\/validate$/
      },
      {
        method: 'GET',
        path: new RegExp(`^/csiime/plans/${uuid}$`, 'i')
      },
      {
        method: 'POST',
        path: new RegExp(`^/csiime/plans/${uuid}/(?:validate|approve|cancel)$`, 'i')
      },
      {
        method: 'GET',
        path: new RegExp(`^/csiime/executions/${uuid}(?:/(?:steps|evidence))?$`, 'i')
      },
      {
        method: 'POST',
        path: new RegExp(`^/csiime/executions/${uuid}/(?:retry|reconcile|rollback|cancel|verify)$`, 'i')
      },
      {
        method: 'POST',
        path: new RegExp(`^/csiime/project-authorizations/${uuid}/revoke$`, 'i')
      }
    ],
    requiredRepositories: [
      'PostgresCsIimeLedgerRepository',
      'CsIimeExecutionEngine',
      'CsIimeAuthorizationGovernance',
      'CsIimeProviderAdapterRegistry'
    ],
    requiredMigrations: [21, 22, 23, 47, 57, 58],
    authentication: 'platform_administrator',
    authorization: {
      rule: 'verified_platform_administrator_and_piam',
      permissions: []
    },
    tenantContext: 'control_plane_transaction',
    acceptanceTests: ['server/csiime/csiimeAcceptance.test.ts'],
    readinessEvidence: [
      'migration_058_forced_rls_and_immutable_audit_triggers',
      'deterministic_dag_execution_planner_and_immutability_lock',
      'fail_closed_gcp_rest_migration_dns_and_script_adapters',
      'mandatory_independent_verification_before_completion',
      'piam_project_authorization_and_least_privilege_iam_gates'
    ],
    state: 'ready'
  }
];

/** Reasons a registration may not be served even if marked enabled. */
export function capabilityActivationProblems(capability: CapabilityRegistration): string[] {
  const problems: string[] = [];
  if (capability.state !== 'ready') problems.push(`capability state is '${capability.state}'`);
  if (capability.acceptanceTests.length === 0) problems.push('no acceptance tests declared');
  if (capability.readinessEvidence.length === 0) problems.push('operational readiness evidence is missing');
  if (capability.routes.length === 0) problems.push('no routes declared');
  if (!capability.authorization.rule.trim()) problems.push('authorization rule is missing');
  if (capability.authentication !== 'none' && capability.requiredRepositories.length === 0) {
    problems.push('authenticated capability declares no required repositories');
  }
  if (capability.authentication !== 'none' && capability.requiredMigrations.length === 0) {
    problems.push('authenticated capability declares no required migrations');
  }
  if (capability.requiredRepositories.some(repository => !repository.trim())) {
    problems.push('required repository declaration is invalid');
  }
  if (capability.requiredMigrations.some(migration =>
    !Number.isInteger(migration) || migration < 1
  )) {
    problems.push('required migration declaration is invalid');
  }
  const publicRules = ['public', 'public_reference_data'];
  if (capability.authentication !== 'none' && publicRules.includes(capability.authorization.rule)) {
    problems.push('authenticated capability declares public authorization');
  }
  if (capability.authentication === 'none' && !publicRules.includes(capability.authorization.rule)) {
    problems.push('unauthenticated capability declares non-public authorization');
  }
  if (capability.authentication === 'tenant_user_session' &&
      (capability.tenantContext !== 'transaction_local_tenant' || capability.authorization.permissions.length === 0)) {
    problems.push('tenant capability lacks tenant-context transaction or permissions');
  }
  if (capability.authentication === 'platform_administrator' &&
      capability.tenantContext !== 'control_plane_transaction') {
    problems.push('platform capability lacks a control-plane transaction context');
  }
  return problems;
}

export type CapabilityGateDecision =
  | { allowed: true; capabilityId: string }
  | { allowed: false; reason: 'unknown_route' | 'capability_not_ready'; capabilityId?: string; problems?: string[] };

export function evaluateProductionCapabilityGate(
  method: string,
  path: string,
  registry: readonly CapabilityRegistration[] = PRODUCTION_CAPABILITIES
): CapabilityGateDecision {
  const matches = registry.filter(capability =>
    capability.routes.some(route => route.method === method.toUpperCase() && route.path.test(path))
  );
  if (matches.length === 0) return { allowed: false, reason: 'unknown_route' };
  const blocked = matches
    .map(capability => ({ capability, problems: capabilityActivationProblems(capability) }))
    .find(match => match.problems.length > 0);
  if (blocked) {
    return {
      allowed: false,
      reason: 'capability_not_ready',
      capabilityId: blocked.capability.id,
      problems: blocked.problems
    };
  }
  return { allowed: true, capabilityId: matches[0].id };
}
