// Canonical permission and role codes. Authoritative role -> permission
// mappings live in PostgreSQL (production.role_permissions, migration 008);
// these constants only name them for application code.
export const PERMISSIONS = {
  schoolProfileRead: 'school.profile.read',
  schoolProfileUpdate: 'school.profile.update',
  schoolConfigurationRead: 'school.configuration.read',
  schoolConfigurationManage: 'school.configuration.manage',
  membershipRead: 'membership.read',
  membershipRolesAssign: 'membership.roles.assign',
  studentsRead: 'students.read',
  studentsManage: 'students.manage',
  studentsCreate: 'students.create',
  studentsUpdate: 'students.update',
  studentsAdmit: 'students.admit',
  studentsTransfer: 'students.transfer',
  studentsPromote: 'students.promote',
  studentsGraduate: 'students.graduate',
  studentsMedicalRead: 'students.medical.read',
  studentsMedicalManage: 'students.medical.manage',
  admissionsRead: 'admissions.read',
  admissionsManage: 'admissions.manage',
  guardiansRead: 'guardians.read',
  guardiansManage: 'guardians.manage',
  guardiansVerify: 'guardians.verify',
  departmentsRead: 'departments.read',
  departmentsManage: 'departments.manage',
  sessionsRead: 'sessions.read',
  sessionsManage: 'sessions.manage',
  classesRead: 'classes.read',
  classesManage: 'classes.manage',
  classesCreate: 'classes.create',
  classesUpdate: 'classes.update',
  staffRead: 'staff.read',
  staffManage: 'staff.manage',
  staffCreate: 'staff.create',
  staffUpdate: 'staff.update',
  staffAppoint: 'staff.appoint',
  identityInvite: 'identity.invite',
  identityManage: 'identity.manage',
  identitySessionsManage: 'identity.sessions.manage',
  identityMfaManage: 'identity.mfa.manage',
  permissionsManage: 'permissions.manage',
  auditRead: 'audit.read',
  studentLifecycleManage: 'student_lifecycle.manage',
  questionBankRead: 'question_bank.read',
  questionBankManage: 'question_bank.manage',
  questionBankReview: 'question_bank.review',
  questionBankProvisioningRead: 'question_bank.provisioning.read',
  questionBankProvisioningManage: 'question_bank.provisioning.manage',
  questionBankTextbooksRead: 'question_bank.textbooks.read',
  questionBankTextbooksManage: 'question_bank.textbooks.manage',
  questionBankTextbooksReview: 'question_bank.textbooks.review',
  assessmentsRead: 'assessments.read',
  assessmentsManage: 'assessments.manage',
  assessmentsGenerate: 'assessments.generate',
  assessmentsReview: 'assessments.review',
  assessmentsPublish: 'assessments.publish',
  assessmentsMarkingSchemeRead: 'assessments.marking_scheme.read',
  assessmentsUsageRead: 'assessments.usage.read',
  assessmentsResultsApprove: 'assessments.results.approve',
  assessmentsResultsPublish: 'assessments.results.publish',
  assessmentsResultsReadOwn: 'assessments.results.read_own',
  assessmentsAppealsManage: 'assessments.appeals.manage',
  sharedCurriculumConsume: 'shared.curriculum.consume',
  sharedTextbooksConsume: 'shared.textbooks.consume',
  aiGatewayRead: 'ai.gateway.read',
  aiCurriculumGenerate: 'ai.curriculum.generate',
  aiAssessmentsGenerate: 'ai.assessments.generate',
  aiCbtGenerate: 'ai.cbt.generate',
  aiTutorUse: 'ai.tutor.use',
  teachingAssignmentsManage: 'teaching.assignments.manage',
  teachingDeliveryRead: 'teaching.delivery.read',
  teachingDeliveryManage: 'teaching.delivery.manage',
  teachingEvidenceRead: 'teaching.evidence.read',
  assessmentsScopeAuthorize: 'assessments.scope.authorize',
  schoolFinancePoliciesRead: 'school_finance.policies.read',
  schoolFinancePoliciesCreate: 'school_finance.policies.create',
  schoolFinancePoliciesApprove: 'school_finance.policies.approve',
  schoolFinancePoliciesSupersede: 'school_finance.policies.supersede',
  schoolFinanceSettlementRead: 'school_finance.settlement.read',
  schoolFinanceSettlementRequest: 'school_finance.settlement.request',
  schoolFinanceSettlementApprove: 'school_finance.settlement.approve',
  schoolFinanceSettlementVerify: 'school_finance.settlement.verify',
  schoolFinanceSettlementManage: 'school_finance.settlement.manage',
  logisticsConfigurationRead: 'logistics.configuration.read',
  logisticsConfigurationManage: 'logistics.configuration.manage',
  logisticsGateRead: 'logistics.gate.read',
  logisticsGateManage: 'logistics.gate.manage',
  logisticsGuardiansManage: 'logistics.guardians.manage',
  logisticsHostelRead: 'logistics.hostel.read',
  logisticsHostelManage: 'logistics.hostel.manage',
  logisticsExeatRead: 'logistics.exeat.read',
  logisticsExeatRequest: 'logistics.exeat.request',
  logisticsExeatApprove: 'logistics.exeat.approve',
  logisticsExeatDepart: 'logistics.exeat.depart',
  logisticsExeatReturn: 'logistics.exeat.return',
  logisticsMovementRead: 'logistics.movement.read',
  logisticsMovementRecord: 'logistics.movement.record',
  logisticsDiningRead: 'logistics.dining.read',
  logisticsDiningManage: 'logistics.dining.manage',
  logisticsDiningEntitlementManage: 'logistics.dining.entitlement.manage',
  logisticsDiningAttendanceRecord: 'logistics.dining.attendance.record',
  logisticsDietaryRead: 'logistics.dietary.read',
  logisticsDietaryManage: 'logistics.dietary.manage',
  logisticsDietaryException: 'logistics.dietary.exception',
  logisticsTransportRead: 'logistics.transport.read',
  logisticsTransportManage: 'logistics.transport.manage',
  logisticsTransportPassengersManage: 'logistics.transport.passengers.manage',
  logisticsGpsRead: 'logistics.gps.read',
  logisticsGpsManage: 'logistics.gps.manage',
  logisticsLibraryRead: 'logistics.library.read',
  logisticsLibraryManage: 'logistics.library.manage',
  logisticsLibraryStorageManage: 'logistics.library.storage.manage',
  logisticsAuditRead: 'logistics.audit.read',
  attendanceRead: 'attendance.read',
  attendanceAdjust: 'attendance.adjust',
  attendanceDevicesManage: 'attendance.devices.manage',
  attendanceDevicesActivate: 'attendance.devices.activate',
  attendanceDevicesSuspend: 'attendance.devices.suspend',
  attendanceDevicesRevoke: 'attendance.devices.revoke',
  attendanceCredentialsManage: 'attendance.credentials.manage',
  attendanceDevicesProvision: 'attendance.devices.provision',
  sharedMessagingDiscover: 'shared.messaging.discover',
  sharedMessagingAuthorize: 'shared.messaging.authorize',
  sharedMessagingHealth: 'shared.messaging.health',
  sharedMessagingConsume: 'shared.messaging.consume',
  messagingConfigRead: 'messaging.config.read',
  messagingConfigManage: 'messaging.config.manage',
  messagingSend: 'messaging.send',
  messagingBroadcast: 'messaging.broadcast',
  messagingEmergency: 'messaging.emergency',
  messagingTemplatesManage: 'messaging.templates.manage',
  messagingPreferencesManage: 'messaging.preferences.manage',
  messagingReportsRead: 'messaging.reports.read',
  messagingRetry: 'messaging.retry',
  messagingAuditRead: 'messaging.audit.read',

  // Reusable Feature Lifecycle
  featuresLifecycleRead: 'features.lifecycle.read',
  featuresLifecycleManage: 'features.lifecycle.manage',

  // 1. Adaptive Remedial Engine
  remedialEvidenceRead: 'remedial.evidence.read',
  remedialEvidenceWrite: 'remedial.evidence.write',
  remedialInterventionsManage: 'remedial.interventions.manage',
  remedialInterventionsApprove: 'remedial.interventions.approve',
  remedialAssignmentsComplete: 'remedial.assignments.complete',
  remedialOverrideExecute: 'remedial.override.execute',

  // 2. AI Curriculum Advisor, School Intelligence Layer (SIL) & Platform Admin
  aiSchoolConfigManage: 'ai.school_config.manage',
  aiPlatformAdminManage: 'ai.platform.manage',
  silUse: 'sil.use',
  silConfigRead: 'sil.config.read',
  silConfigManage: 'sil.config.manage',
  silReadinessRead: 'sil.readiness.read',
  silAuditRead: 'sil.audit.read',

  // 3. Secure CBT Lockdown
  cbtExamsRead: 'cbt.exams.read',
  cbtExamsManage: 'cbt.exams.manage',
  cbtExamsApprove: 'cbt.exams.approve',
  cbtSessionsAttempt: 'cbt.sessions.attempt',
  cbtInvigilateManage: 'cbt.invigilate.manage',
  cbtMarkingManage: 'cbt.marking.manage',
  cbtResultsPublish: 'cbt.results.publish',

  // 4. Bursary PSP Multi-Split
  bursaryFeesRead: 'bursary.fees.read',
  bursaryFeesManage: 'bursary.fees.manage',
  bursaryInvoicesManage: 'bursary.invoices.manage',
  bursarySplitsManage: 'bursary.splits.manage',
  bursarySplitsApprove: 'bursary.splits.approve',
  bursaryPaymentsInitiate: 'bursary.payments.initiate',
  bursaryLedgerRead: 'bursary.ledger.read',
  bursaryReconcileManage: 'bursary.reconcile.manage',
  bursaryRefundsManage: 'bursary.refunds.manage',

  // 5. Parent-Ward Security Hub
  parentHubWardsRead: 'parent_hub.wards.read',
  parentHubGuardiansBind: 'parent_hub.guardians.bind',
  parentHubPermissionsManage: 'parent_hub.permissions.manage',
  parentHubPickupPassesIssue: 'parent_hub.pickup_passes.issue',
  parentHubPickupPassesRevoke: 'parent_hub.pickup_passes.revoke',
  parentHubGateVerify: 'parent_hub.gate.verify',
  parentHubEmergencyReleaseExecute: 'parent_hub.emergency_release.execute',

  // Central Storage Services (Feature 35)
  centralStorageRead: 'central_storage.read',
  centralStorageManage: 'central_storage.manage',
  centralStorageObjectsWrite: 'central_storage.objects.write',
  centralStorageDecommissionApprove: 'central_storage.decommission.approve',

  // Custom Domain & White-label (Feature 33)
  domainsRead: 'domains.read',
  domainsManage: 'domains.manage',
  whitelabelManage: 'whitelabel.manage',

  // Hybrid Edge Synchronisation (Feature 34)
  edgeSyncRead: 'edge_sync.read',
  edgeSyncNodesManage: 'edge_sync.nodes.manage',
  edgeSyncExecute: 'edge_sync.sync.execute',
  edgeSyncConflictsResolve: 'edge_sync.conflicts.resolve',

  // Payment Provider Connectivity (Feature 36)
  paymentConnectivityRead: 'payment_connectivity.read',
  paymentConnectivityProvision: 'payment_connectivity.provision',
  paymentConnectivityManage: 'payment_connectivity.manage',

  // School Finance Accounting & 4-Suite Portals (Canonical F11)
  schoolFinanceAccountingRead: 'school_finance.accounting.read',
  schoolFinanceAccountingPost: 'school_finance.accounting.post',
  schoolFinanceExpensesManage: 'school_finance.expenses.manage',
  schoolFinanceExpensesApprove: 'school_finance.expenses.approve',
  schoolFinancePayrollManage: 'school_finance.payroll.manage',
  schoolFinancePayrollApprove: 'school_finance.payroll.approve',
  schoolFinanceStatementsRead: 'school_finance.statements.read',
  schoolFinanceManagementOverviewRead: 'school_finance.management.overview.read',
  schoolFinanceStudentSelfRead: 'school_finance.student.self.read',
  schoolFinanceGuardianWardRead: 'school_finance.guardian.ward.read',
  schoolFinanceGuardianWardPay: 'school_finance.guardian.ward.pay',

  // Quality Assurance Execution Engine (Feature 25)
  qaRunsRead: 'qa.runs.read',
  qaRunsExecute: 'qa.runs.execute',

  // Central AI Gateway Shared Service (Feature 30)
  sharedAiGatewayDiscover: 'shared.ai_gateway.discover',
  sharedAiGatewayAuthorize: 'shared.ai_gateway.authorize',
  sharedAiGatewayHealth: 'shared.ai_gateway.health',
  sharedAiGatewayConsume: 'shared.ai_gateway.consume',

  // Lesson Planning & Approval (Feature 6)
  lessonPlansRead: 'lesson_plans.read',
  lessonPlansManage: 'lesson_plans.manage',
  lessonPlansSubmit: 'lesson_plans.submit',
  lessonPlansReview: 'lesson_plans.review',
  lessonPlansApprove: 'lesson_plans.approve',

  // Academic Analytics (Feature 16)
  analyticsRead: 'analytics.read',
  analyticsExport: 'analytics.export',
  analyticsRefresh: 'analytics.refresh',

  // School Instance Reusable Authentication Template (SIRAT)
  authConfigRead: 'auth.config.read',
  authConfigManage: 'auth.config.manage',
  authRolesCustomManage: 'auth.roles.custom.manage',
  authCentralIamVerify: 'auth.central_iam.verify',
  authGoogleLink: 'auth.google.link',

  // Curriculum Flow Human Resource Management Suite (CF-HR — feat_hr_management)
  hrConfigRead: 'hr.config.read',
  hrConfigManage: 'hr.config.manage',
  hrRecruitmentRead: 'hr.recruitment.read',
  hrRecruitmentManage: 'hr.recruitment.manage',
  hrApplicantsRead: 'hr.applicants.read',
  hrApplicantsManage: 'hr.applicants.manage',
  hrInterviewsManage: 'hr.interviews.manage',
  hrInterviewsAssess: 'hr.interviews.assess',
  hrAppointmentsApprove: 'hr.appointments.approve',
  hrEmployeesRead: 'hr.employees.read',
  hrEmployeesManage: 'hr.employees.manage',
  hrDocumentsRead: 'hr.documents.read',
  hrDocumentsManage: 'hr.documents.manage',
  hrDocumentsVerify: 'hr.documents.verify',
  hrDocumentsDelete: 'hr.documents.delete',
  hrLifecycleManage: 'hr.lifecycle.manage',
  hrAssignmentsManage: 'hr.assignments.manage',
  hrAssignmentsApprove: 'hr.assignments.approve',
  hrConfidentialRead: 'hr.confidential.read',
  hrConfidentialManage: 'hr.confidential.manage',
  hrReportsRead: 'hr.reports.read',
  hrCommunicationsManage: 'hr.communications.manage',
  hrAuditRead: 'hr.audit.read',
  hrDirectoryRead: 'hr.directory.read',

  // CS-TAME Traffic Visibility (Tenant Read-Only; Platform Admin remains strictly super_admin)
  trafficSummaryRead: 'traffic.summary.read',
  trafficPoliciesRead: 'traffic.policies.read',

  // CMAG Educational Content Distribution (ECD)
  messagingEcdDistribute: 'messaging.ecd.distribute',
  messagingEcdMonitor: 'messaging.ecd.monitor',
  messagingEcdRevoke: 'messaging.ecd.revoke',
  messagingEcdConsentManage: 'messaging.ecd.consent.manage',

  // F21 — Staff Salaries, Allowances & Payments Management
  payrollView: 'payroll.view',
  payrollStaffManage: 'payroll.staff.manage',
  payrollCompensationManage: 'payroll.compensation.manage',
  payrollAllowancesManage: 'payroll.allowances.manage',
  payrollDeductionsManage: 'payroll.deductions.manage',
  payrollPrepare: 'payroll.prepare',
  payrollSubmit: 'payroll.submit',
  payrollReview: 'payroll.review',
  payrollFinalize: 'payroll.finalize',
  payrollPaymentAuthorize: 'payroll.payment.authorize',
  payrollPaymentInitiate: 'payroll.payment.initiate',
  payrollPaymentView: 'payroll.payment.view',
  payrollReconcile: 'payroll.reconcile',
  payrollReportsView: 'payroll.reports.view',
  payrollConfigurationManage: 'payroll.configuration.manage',
  payrollSelfRead: 'payroll.self.read',

  // F20 — School Legacy Data Migration & Historical Records Onboarding Engine (SLDM-HROE)
  legacyMigrationRead: 'legacy_migration.read',
  legacyMigrationProjectCreate: 'legacy_migration.project.create',
  legacyMigrationUpload: 'legacy_migration.upload',
  legacyMigrationExtract: 'legacy_migration.extract',
  legacyMigrationMappingManage: 'legacy_migration.mapping.manage',
  legacyMigrationValidationManage: 'legacy_migration.validation.manage',
  legacyMigrationPreview: 'legacy_migration.preview',
  legacyMigrationSubmit: 'legacy_migration.submit',
  legacyMigrationApprove: 'legacy_migration.approve',
  legacyMigrationExecute: 'legacy_migration.execute',
  legacyMigrationAuditRead: 'legacy_migration.audit.read',
  legacyMigrationSourcesManage: 'legacy_migration.sources.manage',

  // CS-SCME — Central Secrets & Credentials Management Engine (platform-only; never tenant-assignable)
  scmeDashboardRead: 'scme.dashboard.read',
  scmeCredentialsRead: 'scme.credentials.read',
  scmeCredentialsRegister: 'scme.credentials.register',
  scmeCredentialsManage: 'scme.credentials.manage',
  scmeCredentialsAccess: 'scme.credentials.access',
  scmeCredentialsRotate: 'scme.credentials.rotate',
  scmeCredentialsRevoke: 'scme.credentials.revoke',
  scmeCredentialsApprove: 'scme.credentials.approve',
  scmeApprovalsManage: 'scme.approvals.manage',
  scmePoliciesManage: 'scme.policies.manage',
  scmeAuditRead: 'scme.audit.read',
  scmeIntegrationsManage: 'scme.integrations.manage'
} as const;

export type PermissionCode = typeof PERMISSIONS[keyof typeof PERMISSIONS];

/**
 * Granular platform-level permissions for CS-SCME operations.
 * Strictly separated from tenant RBAC (`requirePermission`) and enforced exclusively
 * through platform-level administrator authentication (`requirePlatformPermission`).
 */
export const SCME_PLATFORM_PERMISSIONS = Object.freeze({
  dashboardRead: 'scme.dashboard.read',
  credentialsRegister: 'scme.credentials.register',
  credentialsRead: 'scme.credentials.read',
  credentialsManage: 'scme.credentials.manage',
  credentialsAccess: 'scme.credentials.access',
  credentialsRotate: 'scme.credentials.rotate',
  credentialsRevoke: 'scme.credentials.revoke',
  policiesManage: 'scme.policies.manage',
  approvalsManage: 'scme.approvals.manage',
  credentialsApprove: 'scme.credentials.approve',
  integrationsManage: 'scme.integrations.manage',
  auditRead: 'scme.audit.read'
} as const);

export type ScmePlatformPermissionCode =
  typeof SCME_PLATFORM_PERMISSIONS[keyof typeof SCME_PLATFORM_PERMISSIONS];

export const PLATFORM_PERMISSIONS = Object.freeze({
  adminAccess: 'platform.admin.access',
  iamRead: 'platform.iam.read',
  iamManage: 'platform.iam.manage',
  auditRead: 'platform.audit.read',
  tenantsRead: 'platform.tenants.read',
  tenantsProvision: 'platform.tenants.provision',
  controlPlaneAll: 'platform.control_plane.all',
  flowAdminAccess: 'flow.admin.access',
  flowProvisioningManage: 'flow.provisioning.manage',
  flowTenantsConfigure: 'flow.tenants.configure',
  flowFeaturesManage: 'flow.features.manage',
  flowMonitoringRead: 'flow.monitoring.read',
  scmeDashboardRead: SCME_PLATFORM_PERMISSIONS.dashboardRead,
  scmeCredentialsRegister: SCME_PLATFORM_PERMISSIONS.credentialsRegister,
  scmeCredentialsRead: SCME_PLATFORM_PERMISSIONS.credentialsRead,
  scmeCredentialsManage: SCME_PLATFORM_PERMISSIONS.credentialsManage,
  scmeCredentialsAccess: SCME_PLATFORM_PERMISSIONS.credentialsAccess,
  scmeCredentialsRotate: SCME_PLATFORM_PERMISSIONS.credentialsRotate,
  scmeCredentialsRevoke: SCME_PLATFORM_PERMISSIONS.credentialsRevoke,
  scmePoliciesManage: SCME_PLATFORM_PERMISSIONS.policiesManage,
  scmeApprovalsManage: SCME_PLATFORM_PERMISSIONS.approvalsManage,
  scmeCredentialsApprove: SCME_PLATFORM_PERMISSIONS.credentialsApprove,
  scmeIntegrationsManage: SCME_PLATFORM_PERMISSIONS.integrationsManage,
  scmeAuditRead: SCME_PLATFORM_PERMISSIONS.auditRead
} as const);

export type PlatformPermissionCode =
  typeof PLATFORM_PERMISSIONS[keyof typeof PLATFORM_PERMISSIONS];

const PLATFORM_ONLY_PERMISSION_PREFIXES = ['platform.', 'flow.', 'scme.'] as const;

/**
 * Returns true if the permission code belongs strictly to the platform administration
 * plane and must never be granted to or evaluated for tenant school users.
 */
export function isPlatformOnlyPermission(permission: string): boolean {
  if (typeof permission !== 'string') return false;
  const normalized = permission.trim().toLowerCase();
  return PLATFORM_ONLY_PERMISSION_PREFIXES.some(prefix => normalized.startsWith(prefix));
}

export const TENANT_ROLES = {
  tenantAdmin: 'tenant_admin',
  proprietor: 'proprietor',
  principal: 'principal',
  principalAdministrator: 'principal_administrator',
  vicePrincipalAcademic: 'vice_principal_academic',
  vicePrincipalAdministration: 'vice_principal_administration',
  academicCoordinator: 'academic_coordinator',
  administrativeAssistant: 'administrative_assistant',
  departmentHead: 'department_head',
  examinationOfficer: 'examination_officer',
  bursar: 'bursar',
  schoolBursar: 'school_bursar',
  deanStudentAffairs: 'dean_student_affairs',
  ictSystemAdministrator: 'ict_system_administrator',
  ictTechnician: 'ict_technician',
  teacher: 'teacher',
  subjectTeacher: 'subject_teacher',
  examiner: 'examiner',
  staff: 'staff',
  readOnly: 'read_only',
  student: 'student',
  parent: 'parent',
  securityOfficer: 'security_officer',
  housemaster: 'housemaster',
  hostelAssistant: 'hostel_assistant',
  diningOfficer: 'dining_officer',
  transportManager: 'transport_manager',
  libraryAdministrator: 'library_administrator',
  hrAdministrator: 'hr_administrator',
  hrOfficer: 'hr_officer',
  recruitmentOfficer: 'recruitment_officer',
  restrictedHrReviewer: 'restricted_hr_reviewer',
  interviewPanelMember: 'interview_panel_member',
  hrAuditor: 'hr_auditor',
  schoolAdmin: 'school_admin',
  nonTeachingStaff: 'non_teaching_staff',
  ictAdministrator: 'ict_administrator',
  academicAdministrator: 'academic_administrator',
  migrationAuditor: 'migration_auditor'
} as const;

export type TenantRoleCode = typeof TENANT_ROLES[keyof typeof TENANT_ROLES];

export const SCHOOL_ROLE_CODES: readonly TenantRoleCode[] = Object.values(TENANT_ROLES);

/**
 * Canonical 12-role School Administration, School Identity, and HR least-privilege
 * permission baseline. Authoritative runtime grants live in PostgreSQL
 * (production.role_permissions, migrations 008, 034, 053, 107).
 * No job title implicitly inherits administrative or confidential HR permissions,
 * and platform roles (super_admin) are explicitly excluded.
 */
export const CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX: Readonly<
  Record<
    | 'proprietor'
    | 'principal'
    | 'ict_system_administrator'
    | 'school_admin'
    | 'teacher'
    | 'non_teaching_staff'
    | 'parent'
    | 'student'
    | 'hr_administrator'
    | 'hr_officer'
    | 'recruitment_officer'
    | 'restricted_hr_reviewer',
    readonly PermissionCode[]
  >
> = Object.freeze({
  proprietor: [
    PERMISSIONS.schoolProfileRead,
    PERMISSIONS.schoolProfileUpdate,
    PERMISSIONS.schoolConfigurationRead,
    PERMISSIONS.schoolConfigurationManage,
    PERMISSIONS.membershipRead,
    PERMISSIONS.membershipRolesAssign,
    PERMISSIONS.departmentsRead,
    PERMISSIONS.departmentsManage,
    PERMISSIONS.sessionsRead,
    PERMISSIONS.sessionsManage,
    PERMISSIONS.classesRead,
    PERMISSIONS.classesManage,
    PERMISSIONS.studentsRead,
    PERMISSIONS.studentsManage,
    PERMISSIONS.staffRead,
    PERMISSIONS.staffManage,
    PERMISSIONS.staffCreate,
    PERMISSIONS.staffUpdate,
    PERMISSIONS.staffAppoint,
    PERMISSIONS.identityInvite,
    PERMISSIONS.identityManage,
    PERMISSIONS.identitySessionsManage,
    PERMISSIONS.permissionsManage,
    PERMISSIONS.auditRead,
    PERMISSIONS.studentLifecycleManage,
    PERMISSIONS.hrConfigRead,
    PERMISSIONS.hrConfigManage,
    PERMISSIONS.hrRecruitmentRead,
    PERMISSIONS.hrRecruitmentManage,
    PERMISSIONS.hrApplicantsRead,
    PERMISSIONS.hrApplicantsManage,
    PERMISSIONS.hrInterviewsManage,
    PERMISSIONS.hrInterviewsAssess,
    PERMISSIONS.hrAppointmentsApprove,
    PERMISSIONS.hrEmployeesRead,
    PERMISSIONS.hrEmployeesManage,
    PERMISSIONS.hrDocumentsRead,
    PERMISSIONS.hrDocumentsManage,
    PERMISSIONS.hrDocumentsVerify,
    PERMISSIONS.hrDocumentsDelete,
    PERMISSIONS.hrLifecycleManage,
    PERMISSIONS.hrAssignmentsManage,
    PERMISSIONS.hrAssignmentsApprove,
    PERMISSIONS.hrConfidentialRead,
    PERMISSIONS.hrConfidentialManage,
    PERMISSIONS.hrReportsRead,
    PERMISSIONS.hrCommunicationsManage,
    PERMISSIONS.hrAuditRead,
    PERMISSIONS.hrDirectoryRead
  ],
  principal: [
    PERMISSIONS.schoolProfileRead,
    PERMISSIONS.schoolProfileUpdate,
    PERMISSIONS.schoolConfigurationRead,
    PERMISSIONS.membershipRead,
    PERMISSIONS.membershipRolesAssign,
    PERMISSIONS.departmentsRead,
    PERMISSIONS.departmentsManage,
    PERMISSIONS.sessionsRead,
    PERMISSIONS.sessionsManage,
    PERMISSIONS.classesRead,
    PERMISSIONS.classesManage,
    PERMISSIONS.studentsRead,
    PERMISSIONS.studentsManage,
    PERMISSIONS.staffRead,
    PERMISSIONS.staffManage,
    PERMISSIONS.staffCreate,
    PERMISSIONS.staffUpdate,
    PERMISSIONS.staffAppoint,
    PERMISSIONS.identityInvite,
    PERMISSIONS.identityManage,
    PERMISSIONS.identitySessionsManage,
    PERMISSIONS.auditRead,
    PERMISSIONS.studentLifecycleManage,
    PERMISSIONS.hrConfigRead,
    PERMISSIONS.hrRecruitmentRead,
    PERMISSIONS.hrRecruitmentManage,
    PERMISSIONS.hrApplicantsRead,
    PERMISSIONS.hrApplicantsManage,
    PERMISSIONS.hrInterviewsManage,
    PERMISSIONS.hrInterviewsAssess,
    PERMISSIONS.hrAppointmentsApprove,
    PERMISSIONS.hrEmployeesRead,
    PERMISSIONS.hrEmployeesManage,
    PERMISSIONS.hrDocumentsRead,
    PERMISSIONS.hrDocumentsVerify,
    PERMISSIONS.hrLifecycleManage,
    PERMISSIONS.hrAssignmentsManage,
    PERMISSIONS.hrAssignmentsApprove,
    PERMISSIONS.hrConfidentialRead,
    PERMISSIONS.hrConfidentialManage,
    PERMISSIONS.hrReportsRead,
    PERMISSIONS.hrCommunicationsManage,
    PERMISSIONS.hrAuditRead,
    PERMISSIONS.hrDirectoryRead
  ],
  ict_system_administrator: [
    PERMISSIONS.schoolProfileRead,
    PERMISSIONS.schoolConfigurationRead,
    PERMISSIONS.schoolConfigurationManage,
    PERMISSIONS.membershipRead,
    PERMISSIONS.identityInvite,
    PERMISSIONS.identityManage,
    PERMISSIONS.identitySessionsManage,
    PERMISSIONS.identityMfaManage,
    PERMISSIONS.authConfigRead,
    PERMISSIONS.authConfigManage,
    PERMISSIONS.staffRead,
    PERMISSIONS.hrDirectoryRead,
    PERMISSIONS.auditRead
  ],
  school_admin: [
    PERMISSIONS.schoolProfileRead,
    PERMISSIONS.schoolProfileUpdate,
    PERMISSIONS.schoolConfigurationRead,
    PERMISSIONS.membershipRead,
    PERMISSIONS.membershipRolesAssign,
    PERMISSIONS.departmentsRead,
    PERMISSIONS.departmentsManage,
    PERMISSIONS.sessionsRead,
    PERMISSIONS.sessionsManage,
    PERMISSIONS.classesRead,
    PERMISSIONS.classesCreate,
    PERMISSIONS.classesUpdate,
    PERMISSIONS.studentsRead,
    PERMISSIONS.studentsCreate,
    PERMISSIONS.studentsUpdate,
    PERMISSIONS.admissionsRead,
    PERMISSIONS.admissionsManage,
    PERMISSIONS.guardiansRead,
    PERMISSIONS.guardiansManage,
    PERMISSIONS.guardiansVerify,
    PERMISSIONS.staffRead,
    PERMISSIONS.staffCreate,
    PERMISSIONS.staffUpdate,
    PERMISSIONS.identityInvite,
    PERMISSIONS.identityManage,
    PERMISSIONS.identitySessionsManage,
    PERMISSIONS.studentLifecycleManage,
    PERMISSIONS.hrDirectoryRead,
    PERMISSIONS.auditRead
  ],
  teacher: [
    PERMISSIONS.schoolProfileRead,
    PERMISSIONS.classesRead,
    PERMISSIONS.studentsRead,
    PERMISSIONS.hrDirectoryRead
  ],
  non_teaching_staff: [
    PERMISSIONS.schoolProfileRead,
    PERMISSIONS.hrDirectoryRead
  ],
  parent: [
    PERMISSIONS.schoolProfileRead,
    PERMISSIONS.guardiansRead
  ],
  student: [
    PERMISSIONS.schoolProfileRead,
    PERMISSIONS.assessmentsResultsReadOwn
  ],
  hr_administrator: [
    PERMISSIONS.schoolProfileRead,
    PERMISSIONS.staffRead,
    PERMISSIONS.staffCreate,
    PERMISSIONS.staffUpdate,
    PERMISSIONS.hrConfigRead,
    PERMISSIONS.hrConfigManage,
    PERMISSIONS.hrRecruitmentRead,
    PERMISSIONS.hrRecruitmentManage,
    PERMISSIONS.hrApplicantsRead,
    PERMISSIONS.hrApplicantsManage,
    PERMISSIONS.hrInterviewsManage,
    PERMISSIONS.hrInterviewsAssess,
    PERMISSIONS.hrEmployeesRead,
    PERMISSIONS.hrEmployeesManage,
    PERMISSIONS.hrDocumentsRead,
    PERMISSIONS.hrDocumentsManage,
    PERMISSIONS.hrDocumentsVerify,
    PERMISSIONS.hrDocumentsDelete,
    PERMISSIONS.hrLifecycleManage,
    PERMISSIONS.hrAssignmentsManage,
    PERMISSIONS.hrConfidentialRead,
    PERMISSIONS.hrConfidentialManage,
    PERMISSIONS.hrReportsRead,
    PERMISSIONS.hrCommunicationsManage,
    PERMISSIONS.hrAuditRead,
    PERMISSIONS.hrDirectoryRead
  ],
  hr_officer: [
    PERMISSIONS.schoolProfileRead,
    PERMISSIONS.staffRead,
    PERMISSIONS.hrRecruitmentRead,
    PERMISSIONS.hrRecruitmentManage,
    PERMISSIONS.hrApplicantsRead,
    PERMISSIONS.hrApplicantsManage,
    PERMISSIONS.hrInterviewsManage,
    PERMISSIONS.hrEmployeesRead,
    PERMISSIONS.hrDocumentsRead,
    PERMISSIONS.hrDocumentsManage,
    PERMISSIONS.hrCommunicationsManage,
    PERMISSIONS.hrDirectoryRead
  ],
  recruitment_officer: [
    PERMISSIONS.schoolProfileRead,
    PERMISSIONS.hrRecruitmentRead,
    PERMISSIONS.hrRecruitmentManage,
    PERMISSIONS.hrApplicantsRead,
    PERMISSIONS.hrApplicantsManage,
    PERMISSIONS.hrInterviewsManage,
    PERMISSIONS.hrDocumentsRead,
    PERMISSIONS.hrCommunicationsManage,
    PERMISSIONS.hrDirectoryRead
  ],
  restricted_hr_reviewer: [
    PERMISSIONS.schoolProfileRead,
    PERMISSIONS.hrApplicantsRead,
    PERMISSIONS.hrInterviewsAssess,
    PERMISSIONS.hrDirectoryRead
  ]
});

export const SCHOOL_BURSAR_ROLE = TENANT_ROLES.schoolBursar;

/**
 * Canonical F21 Staff Payroll least-privilege permission matrix.
 * Authoritative runtime grants live in PostgreSQL (production.role_permissions, migration 117).
 *
 * CRITICAL SECURITY INVARIANT:
 *   - `school_bursar` and `bursar` NEVER receive `payroll.finalize` or `payroll.payment.authorize`.
 *   - `teacher` and `non_teaching_staff` receive `payroll.self.read` ONLY.
 *   - Mode-specific finalization authority (Mode A Proprietor, Mode B Principal, Mode C Principal-only)
 *     is additionally enforced server-side in StaffPayrollService.
 */
export const CANONICAL_F21_PAYROLL_ROLE_MATRIX: Readonly<
  Record<
    | 'proprietor'
    | 'principal'
    | 'school_admin'
    | 'school_bursar'
    | 'bursar'
    | 'teacher'
    | 'non_teaching_staff',
    readonly PermissionCode[]
  >
> = Object.freeze({
  proprietor: [
    PERMISSIONS.payrollView,
    PERMISSIONS.payrollReview,
    PERMISSIONS.payrollFinalize,
    PERMISSIONS.payrollPaymentAuthorize,
    PERMISSIONS.payrollPaymentView,
    PERMISSIONS.payrollReportsView,
    PERMISSIONS.payrollConfigurationManage
  ],
  principal: [
    PERMISSIONS.payrollView,
    PERMISSIONS.payrollStaffManage,
    PERMISSIONS.payrollCompensationManage,
    PERMISSIONS.payrollAllowancesManage,
    PERMISSIONS.payrollDeductionsManage,
    PERMISSIONS.payrollPrepare,
    PERMISSIONS.payrollSubmit,
    PERMISSIONS.payrollReview,
    PERMISSIONS.payrollFinalize,
    PERMISSIONS.payrollPaymentAuthorize,
    PERMISSIONS.payrollPaymentInitiate,
    PERMISSIONS.payrollPaymentView,
    PERMISSIONS.payrollReconcile,
    PERMISSIONS.payrollReportsView,
    PERMISSIONS.payrollConfigurationManage,
    PERMISSIONS.payrollSelfRead
  ],
  school_admin: [
    PERMISSIONS.payrollView,
    PERMISSIONS.payrollPaymentView,
    PERMISSIONS.payrollReportsView,
    PERMISSIONS.payrollConfigurationManage
  ],
  school_bursar: [
    PERMISSIONS.payrollView,
    PERMISSIONS.payrollStaffManage,
    PERMISSIONS.payrollCompensationManage,
    PERMISSIONS.payrollAllowancesManage,
    PERMISSIONS.payrollDeductionsManage,
    PERMISSIONS.payrollPrepare,
    PERMISSIONS.payrollSubmit,
    PERMISSIONS.payrollReview,
    PERMISSIONS.payrollPaymentInitiate,
    PERMISSIONS.payrollPaymentView,
    PERMISSIONS.payrollReconcile,
    PERMISSIONS.payrollReportsView,
    PERMISSIONS.payrollSelfRead
  ],
  bursar: [
    PERMISSIONS.payrollView,
    PERMISSIONS.payrollStaffManage,
    PERMISSIONS.payrollCompensationManage,
    PERMISSIONS.payrollAllowancesManage,
    PERMISSIONS.payrollDeductionsManage,
    PERMISSIONS.payrollPrepare,
    PERMISSIONS.payrollSubmit,
    PERMISSIONS.payrollReview,
    PERMISSIONS.payrollPaymentInitiate,
    PERMISSIONS.payrollPaymentView,
    PERMISSIONS.payrollReconcile,
    PERMISSIONS.payrollReportsView,
    PERMISSIONS.payrollSelfRead
  ],
  teacher: [PERMISSIONS.payrollSelfRead],
  non_teaching_staff: [PERMISSIONS.payrollSelfRead]
});

/**
 * Canonical F20 School Legacy Data Migration (SLDM-HROE) least-privilege permission matrix.
 * Authoritative runtime grants live in PostgreSQL (production.role_permissions, migration 121).
 *
 * CRITICAL SECURITY INVARIANTS (Part 13):
 *   - ICT Administrator / ICT Technician NEVER receives `legacy_migration.approve` or
 *     `legacy_migration.execute`.
 *   - ICT cannot bypass domain-level confidential permissions (`hr.confidential.read`,
 *     `students.medical.read`, `school_finance.accounting.read`).
 *   - Only Proprietor / Principal / Tenant Admin hold `legacy_migration.approve` and
 *     `legacy_migration.execute`.
 *   - Control-plane / super_admin identities are strictly excluded from school-owned
 *     migration records.
 */
export const CANONICAL_F20_LEGACY_MIGRATION_ROLE_MATRIX: Readonly<
  Record<
    | 'proprietor'
    | 'principal'
    | 'tenant_admin'
    | 'school_admin'
    | 'ict_system_administrator'
    | 'ict_administrator'
    | 'ict_technician'
    | 'academic_administrator'
    | 'examination_officer'
    | 'bursar'
    | 'school_bursar'
    | 'hr_administrator'
    | 'migration_auditor',
    readonly PermissionCode[]
  >
> = Object.freeze({
  proprietor: [
    PERMISSIONS.legacyMigrationRead,
    PERMISSIONS.legacyMigrationProjectCreate,
    PERMISSIONS.legacyMigrationUpload,
    PERMISSIONS.legacyMigrationExtract,
    PERMISSIONS.legacyMigrationMappingManage,
    PERMISSIONS.legacyMigrationValidationManage,
    PERMISSIONS.legacyMigrationPreview,
    PERMISSIONS.legacyMigrationSubmit,
    PERMISSIONS.legacyMigrationApprove,
    PERMISSIONS.legacyMigrationExecute,
    PERMISSIONS.legacyMigrationAuditRead,
    PERMISSIONS.legacyMigrationSourcesManage
  ],
  principal: [
    PERMISSIONS.legacyMigrationRead,
    PERMISSIONS.legacyMigrationProjectCreate,
    PERMISSIONS.legacyMigrationUpload,
    PERMISSIONS.legacyMigrationExtract,
    PERMISSIONS.legacyMigrationMappingManage,
    PERMISSIONS.legacyMigrationValidationManage,
    PERMISSIONS.legacyMigrationPreview,
    PERMISSIONS.legacyMigrationSubmit,
    PERMISSIONS.legacyMigrationApprove,
    PERMISSIONS.legacyMigrationExecute,
    PERMISSIONS.legacyMigrationAuditRead,
    PERMISSIONS.legacyMigrationSourcesManage
  ],
  tenant_admin: [
    PERMISSIONS.legacyMigrationRead,
    PERMISSIONS.legacyMigrationProjectCreate,
    PERMISSIONS.legacyMigrationUpload,
    PERMISSIONS.legacyMigrationExtract,
    PERMISSIONS.legacyMigrationMappingManage,
    PERMISSIONS.legacyMigrationValidationManage,
    PERMISSIONS.legacyMigrationPreview,
    PERMISSIONS.legacyMigrationSubmit,
    PERMISSIONS.legacyMigrationApprove,
    PERMISSIONS.legacyMigrationExecute,
    PERMISSIONS.legacyMigrationAuditRead,
    PERMISSIONS.legacyMigrationSourcesManage
  ],
  school_admin: [
    PERMISSIONS.legacyMigrationRead,
    PERMISSIONS.legacyMigrationProjectCreate,
    PERMISSIONS.legacyMigrationUpload,
    PERMISSIONS.legacyMigrationExtract,
    PERMISSIONS.legacyMigrationMappingManage,
    PERMISSIONS.legacyMigrationValidationManage,
    PERMISSIONS.legacyMigrationPreview,
    PERMISSIONS.legacyMigrationSubmit,
    PERMISSIONS.legacyMigrationAuditRead,
    PERMISSIONS.legacyMigrationSourcesManage
  ],
  ict_system_administrator: [
    PERMISSIONS.legacyMigrationRead,
    PERMISSIONS.legacyMigrationProjectCreate,
    PERMISSIONS.legacyMigrationUpload,
    PERMISSIONS.legacyMigrationExtract,
    PERMISSIONS.legacyMigrationMappingManage,
    PERMISSIONS.legacyMigrationValidationManage,
    PERMISSIONS.legacyMigrationPreview,
    PERMISSIONS.legacyMigrationSubmit,
    PERMISSIONS.legacyMigrationSourcesManage
  ],
  ict_administrator: [
    PERMISSIONS.legacyMigrationRead,
    PERMISSIONS.legacyMigrationProjectCreate,
    PERMISSIONS.legacyMigrationUpload,
    PERMISSIONS.legacyMigrationExtract,
    PERMISSIONS.legacyMigrationMappingManage,
    PERMISSIONS.legacyMigrationValidationManage,
    PERMISSIONS.legacyMigrationPreview,
    PERMISSIONS.legacyMigrationSubmit,
    PERMISSIONS.legacyMigrationSourcesManage
  ],
  ict_technician: [
    PERMISSIONS.legacyMigrationRead,
    PERMISSIONS.legacyMigrationUpload,
    PERMISSIONS.legacyMigrationExtract,
    PERMISSIONS.legacyMigrationPreview
  ],
  academic_administrator: [
    PERMISSIONS.legacyMigrationRead,
    PERMISSIONS.legacyMigrationUpload,
    PERMISSIONS.legacyMigrationExtract,
    PERMISSIONS.legacyMigrationMappingManage,
    PERMISSIONS.legacyMigrationValidationManage,
    PERMISSIONS.legacyMigrationPreview,
    PERMISSIONS.legacyMigrationSubmit
  ],
  examination_officer: [
    PERMISSIONS.legacyMigrationRead,
    PERMISSIONS.legacyMigrationUpload,
    PERMISSIONS.legacyMigrationExtract,
    PERMISSIONS.legacyMigrationMappingManage,
    PERMISSIONS.legacyMigrationValidationManage,
    PERMISSIONS.legacyMigrationPreview,
    PERMISSIONS.legacyMigrationSubmit
  ],
  bursar: [
    PERMISSIONS.legacyMigrationRead,
    PERMISSIONS.legacyMigrationUpload,
    PERMISSIONS.legacyMigrationExtract,
    PERMISSIONS.legacyMigrationMappingManage,
    PERMISSIONS.legacyMigrationValidationManage,
    PERMISSIONS.legacyMigrationPreview,
    PERMISSIONS.legacyMigrationSubmit
  ],
  school_bursar: [
    PERMISSIONS.legacyMigrationRead,
    PERMISSIONS.legacyMigrationUpload,
    PERMISSIONS.legacyMigrationExtract,
    PERMISSIONS.legacyMigrationMappingManage,
    PERMISSIONS.legacyMigrationValidationManage,
    PERMISSIONS.legacyMigrationPreview,
    PERMISSIONS.legacyMigrationSubmit
  ],
  hr_administrator: [
    PERMISSIONS.legacyMigrationRead,
    PERMISSIONS.legacyMigrationUpload,
    PERMISSIONS.legacyMigrationExtract,
    PERMISSIONS.legacyMigrationMappingManage,
    PERMISSIONS.legacyMigrationValidationManage,
    PERMISSIONS.legacyMigrationPreview,
    PERMISSIONS.legacyMigrationSubmit
  ],
  migration_auditor: [
    PERMISSIONS.legacyMigrationRead,
    PERMISSIONS.legacyMigrationPreview,
    PERMISSIONS.legacyMigrationAuditRead
  ]
});

// Platform administration is deliberately not a tenant role.
export const PLATFORM_ADMIN_ROLE = 'super_admin';
