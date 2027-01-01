import { FeatureReadinessStage, RegisteredApplication, RegisteredFeature } from '../types/applicationRegistry';

export const INITIAL_REGISTERED_APPLICATIONS: RegisteredApplication[] = [
  {
    appId: 'app_curriculum_flow',
    name: 'Curriculum Flow School ERP',
    family: 'Academic Administration',
    description: 'K-12 school management, curriculum mapping, and academic administration; secure CBT and results workflows remain under development.',
    version: '2.4.0',
    containerImageRef: 'gcr.io/curriculum-server/curriculum-flow:v2.4.0',
    supportedDeploymentTargets: ['cloud_run', 'kubernetes', 'bare_metal_edge'],
    requiredRuntimeDependencies: ['Node.js 20 LTS', 'PostgreSQL 15+'],
    databaseRequirements: {
      engine: 'postgresql',
      minVersion: '15.0',
      requiresIsolatedSchema: true
    },
    storageRequirements: {
      minStorageMb: 10000,
      requiresBucket: true
    },
    authRequirements: {
      oauthSupported: true,
      jwtBearerRequired: true,
      rbacModel: 'Multi-Role RBAC (Principal, Teacher, Bursar, Student, Parent)'
    },
    requiredInfrastructurePermissions: ['cloudsql.client', 'storage.objectAdmin'],
    healthCheckConfig: {
      endpoint: '/api/health',
      intervalSeconds: 30,
      timeoutSeconds: 5
    },
    lifecycleStatus: 'published',
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2026-10-15T12:00:00Z'
  },
  {
    appId: 'app_research_analytics',
    name: 'Curriculum Research & Policy Analytics',
    family: 'Government & Board Intelligence',
    description: 'National curriculum telemetry, learning outcome correlation analytics, and NERDC policy simulation engine for state education ministries.',
    version: '1.1.0',
    containerImageRef: 'gcr.io/curriculum-server/research-analytics:v1.1.0',
    supportedDeploymentTargets: ['cloud_run', 'kubernetes'],
    requiredRuntimeDependencies: ['Node.js 20 LTS', 'Python 3.11 (Analytics Worker)'],
    databaseRequirements: {
      engine: 'postgresql',
      minVersion: '15.0',
      requiresIsolatedSchema: false
    },
    storageRequirements: {
      minStorageMb: 5000,
      requiresBucket: false
    },
    authRequirements: {
      oauthSupported: true,
      jwtBearerRequired: true,
      rbacModel: 'Ministry Official & Researcher'
    },
    requiredInfrastructurePermissions: ['bigquery.admin'],
    healthCheckConfig: {
      endpoint: '/api/analytics/health',
      intervalSeconds: 60,
      timeoutSeconds: 10
    },
    lifecycleStatus: 'beta',
    createdAt: '2025-06-01T00:00:00Z',
    updatedAt: '2026-09-01T12:00:00Z'
  },
  {
    appId: 'app_cbt_sovereign',
    name: 'Examinations Hub & CBT Sovereign Engine',
    family: 'Testing & Certification Engines',
    description: 'National examination kiosk, high-concurrency CBT exam lockdown browser, WAEC/JAMB simulator, and instant terminal score calculation.',
    version: '3.1.0',
    containerImageRef: 'gcr.io/curriculum-server/cbt-sovereign-engine:v3.1.0',
    supportedDeploymentTargets: ['cloud_run', 'kubernetes', 'bare_metal_edge'],
    requiredRuntimeDependencies: ['Node.js 20 LTS', 'PostgreSQL 17+', 'WebSockets (Realtime Exam Sync)'],
    databaseRequirements: {
      engine: 'postgresql',
      minVersion: '17.0',
      requiresIsolatedSchema: true
    },
    storageRequirements: {
      minStorageMb: 25000,
      requiresBucket: true
    },
    authRequirements: {
      oauthSupported: true,
      jwtBearerRequired: true,
      rbacModel: 'Exam Supervisor, Invigilator, Candidate'
    },
    requiredInfrastructurePermissions: ['cloudsql.client', 'storage.objectAdmin'],
    healthCheckConfig: {
      endpoint: '/api/v1/cbt/health',
      intervalSeconds: 15,
      timeoutSeconds: 3
    },
    lifecycleStatus: 'published',
    createdAt: '2025-09-01T00:00:00Z',
    updatedAt: '2026-10-20T10:00:00Z'
  }
];

export const INITIAL_REGISTERED_FEATURES: RegisteredFeature[] = [
  {
    featureId: 'feat_school_administration_identity',
    name: 'School Administration & Identity',
    description: 'School profile, tenant-scoped application configuration, and first-administrator invitation and membership.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: [],
    requiredPermissions: ['manage_school_configuration'],
    apiDependencies: ['/api/v1/schools/me', '/api/v1/schools/activation'],
    databaseRequirements: [
      'production.schools',
      'production.school_configurations',
      'production.application_instances',
      'production.memberships'
    ],
    storageRequirements: [],
    configOptions: {},
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed',
      'implemented',
      'database_migrated',
      'api_operational',
      'authorization_verified',
      'acceptance_tested',
      'provisionable',
      'production_approved'
    ]
  },
  {
    featureId: 'whatsapp_sms_broadcast',
    name: 'SMS & WhatsApp Communication Gateway',
    description: 'Central multi-tenant SMS & WhatsApp authentication OTP, guardian notifications, targeted messaging, scheduled/emergency broadcasts, consent governance, and quota enforcement via CMAG.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: [
      'shared.messaging.discover',
      'shared.messaging.authorize',
      'shared.messaging.health',
      'messaging.config.read',
      'messaging.config.manage',
      'messaging.templates.manage',
      'messaging.preferences.manage',
      'messaging.send',
      'messaging.broadcast',
      'messaging.emergency',
      'messaging.retry',
      'messaging.reports.read'
    ],
    apiDependencies: [
      '/api/v1/shared/messaging/discovery',
      '/api/v1/shared/messaging/authorization',
      '/api/v1/shared/messaging/health',
      '/api/v1/schools/auth/otp/request',
      '/api/v1/schools/auth/otp/verify',
      '/api/v1/flow/auth/otp/request',
      '/api/v1/flow/auth/otp/verify',
      '/api/v1/messaging/overview',
      '/api/v1/messaging/config',
      '/api/v1/messaging/templates',
      '/api/v1/messaging/preferences',
      '/api/v1/messaging/send',
      '/api/v1/messaging/broadcasts',
      '/api/v1/messaging/queue'
    ],
    databaseRequirements: [
      'production.notification_outbox',
      'production.notification_attempts',
      'production.cmag_tenant_configs',
      'production.cmag_application_configs',
      'production.cmag_sender_identities',
      'production.cmag_message_templates',
      'production.cmag_recipient_preferences',
      'production.cmag_auth_challenges',
      'production.cmag_broadcasts',
      'production.cmag_usage_daily',
      'production.cmag_delivery_receipts',
      'production.cmag_audit_events'
    ],
    storageRequirements: [],
    configOptions: {
      templateId: 'messaging-gateway',
      templateVersion: '1.0.0',
      centralServiceId: 'central_messaging',
      supportedChannels: ['sms', 'whatsapp', 'email'],
      requiresProviderCredentialsForLiveDelivery: true
    },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed',
      'implemented',
      'database_migrated',
      'api_operational',
      'authorization_verified',
      'acceptance_tested',
      'provisionable',
      'production_approved'
    ]
  },
  {
    featureId: 'feat_logistics_support',
    name: 'Campus Logistics & Support',
    description: 'Versioned logistics feature template for gate security, guardian pickup, hostels, exeats, dining, transport, and library operations.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity', 'feat_student_registration'],
    requiredPermissions: [
      'logistics.configuration.read',
      'logistics.gate.manage',
      'logistics.hostel.manage',
      'logistics.transport.manage'
    ],
    apiDependencies: ['/api/v1/logistics'],
    databaseRequirements: ['production.logistics_feature_configurations'],
    storageRequirements: ['production_storage_adapter_for_library_files'],
    configOptions: {
      templateId: 'campus-logistics-support',
      templateVersion: '1.0.0',
      optionalCapabilities: [
        'gate_security', 'guardian_pickup', 'hostel_management', 'exeat_management',
        'dining_management', 'school_transport', 'digital_library',
        'gps_geofencing', 'device_management'
      ]
    },
    version: '1.0.0',
    availabilityStatus: 'beta',
    honestyStatus: 'partial_stub',
    readiness: ['designed', 'implemented']
  },
  {
    featureId: 'feat_logistics_gate_security',
    name: 'Gate Security & Guardian Pickup',
    description: 'Independent server-authorized gate checkpoints, verified guardian pickup passes, scrypt-PIN redemption, incident escalation, and Parent-Ward Hub integration.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: ['logistics.gate.read', 'logistics.gate.manage', 'logistics.guardians.manage', 'logistics.audit.read'],
    apiDependencies: ['/api/v1/logistics/gate', '/api/v1/logistics/pickup-passes', '/api/v1/logistics/independent/gate'],
    databaseRequirements: [
      'production.logistics_gate_locations',
      'production.logistics_guardians',
      'production.logistics_pickup_passes',
      'production.logistics_gate_events',
      'production.logistics_gate_incidents'
    ],
    storageRequirements: [],
    configOptions: { templateId: 'gate-security-guardian-pickup', templateVersion: '1.0.0', pickupRequiresPin: true, pickupReusablePasses: false },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed', 'implemented', 'database_migrated', 'api_operational',
      'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
    ]
  },
  {
    featureId: 'feat_logistics_elibrary',
    name: 'Digital Library',
    description: 'Independent school digital library integrated with Central Storage Services, MIME/size/checksum enforcement, malware-scan verification gate, versioning, and role/class visibility.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: ['logistics.library.read', 'logistics.library.manage', 'logistics.library.storage.manage'],
    apiDependencies: ['/api/v1/logistics/library', '/api/v1/logistics/independent/library'],
    databaseRequirements: [
      'production.logistics_library_resources',
      'production.logistics_library_resource_versions',
      'production.logistics_library_storage_configurations'
    ],
    storageRequirements: ['central_storage_entitlement_digital_library'],
    configOptions: { templateId: 'digital-library', templateVersion: '1.0.0' },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed', 'implemented', 'database_migrated', 'api_operational',
      'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
    ]
  },
  {
    featureId: 'feat_logistics_boarding_house',
    name: 'Boarding House Management',
    description: 'Independent hostel buildings/rooms/beds with double-allocation prevention, curfew roll-calls, multi-stage exeats with gate handoff, and dining/dietary controls.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: ['logistics.hostel.read', 'logistics.hostel.manage', 'logistics.exeat.approve', 'logistics.dining.manage', 'logistics.dietary.manage'],
    apiDependencies: ['/api/v1/logistics/hostel', '/api/v1/logistics/exeats', '/api/v1/logistics/dining', '/api/v1/logistics/independent/boarding'],
    databaseRequirements: [
      'production.logistics_hostel_beds',
      'production.logistics_hostel_allocations',
      'production.logistics_hostel_curfew_roll_calls',
      'production.logistics_exeats',
      'production.logistics_dining_attendance'
    ],
    storageRequirements: [],
    configOptions: { templateId: 'boarding-house-management', templateVersion: '1.0.0', boardingSchool: true, hostelCapacity: 200 },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed', 'implemented', 'database_migrated', 'api_operational',
      'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
    ]
  },
  {
    featureId: 'feat_logistics_transportation',
    name: 'School Transport',
    description: 'Independent fleet, drivers, route stops, passenger manifests, maintenance logs, and optional authenticated Traccar GPS geofencing & deviation alerts.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: ['logistics.transport.read', 'logistics.transport.manage', 'logistics.gps.read', 'logistics.gps.manage'],
    apiDependencies: ['/api/v1/logistics/transport', '/api/v1/logistics/independent/transport'],
    databaseRequirements: [
      'production.logistics_vehicles',
      'production.logistics_routes',
      'production.logistics_route_stops',
      'production.logistics_trips',
      'production.logistics_gps_telemetry'
    ],
    storageRequirements: [],
    configOptions: { templateId: 'school-transport', templateVersion: '1.0.0', transportOwnership: 'school_owned' },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed', 'implemented', 'database_migrated', 'api_operational',
      'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
    ]
  },
  {
    featureId: 'feat_student_registration',
    name: 'Student & Guardian Registration',
    description: 'School-isolated student profiles, school-unique admission number generation, validated bulk import, admission/enrolment/lifecycle transitions, revocable guardian linkage & consent governance, medical profiles, and digital IDs.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: [],
    requiredPermissions: [
      'students.read',
      'students.create',
      'students.update',
      'students.admit',
      'students.transfer',
      'students.promote',
      'students.graduate',
      'admissions.read',
      'admissions.manage',
      'guardians.read',
      'guardians.manage',
      'guardians.verify',
      'student_lifecycle.manage'
    ],
    apiDependencies: [
      '/api/v1/schools/me/students',
      '/api/v1/schools/me/students/bulk-import',
      '/api/v1/schools/me/students/admission-number/next',
      '/api/v1/schools/me/admissions',
      '/api/v1/schools/me/guardians',
      '/api/v1/schools/me/guardians/my-wards'
    ],
    databaseRequirements: [
      'production.students',
      'production.student_admissions',
      'production.guardians',
      'production.student_guardians',
      'production.student_lifecycle_events',
      'production.school_admission_sequences',
      'production.student_import_batches'
    ],
    storageRequirements: ['optional_school_scoped_student_photos'],
    configOptions: {
      templateId: 'student-guardian-registration',
      templateVersion: '1.0.0',
      maxStudentsPerClass: 50,
      autoGenerateAdmissionNumber: true,
      enforceRevocableGuardianConsent: true
    },
    version: '2.2.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed',
      'implemented',
      'database_migrated',
      'api_operational',
      'authorization_verified',
      'acceptance_tested',
      'provisionable',
      'production_approved'
    ]
  },
  {
    featureId: 'feat_exam_management',
    name: 'Examination & Assessment Management',
    description: 'Adaptive remedial learning and secure CBT template under development; official examination workflows are not yet operational.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_student_registration'],
    requiredPermissions: ['manage_exams'],
    apiDependencies: ['/api/v1/flow/exams/generate', '/api/curriculum/subjects'],
    databaseRequirements: ['exam_questions_table', 'exam_sessions_table'],
    storageRequirements: ['exam_attachments_bucket'],
    configOptions: { templateId: 'adaptive-remedial-secure-cbt', templateVersion: '0.1.0' },
    version: '2.3.0',
    availabilityStatus: 'beta',
    honestyStatus: 'partial_stub',
    readiness: ['designed']
  },
  {
    featureId: 'feat_results_processing',
    name: 'Results Processing & Terminal Grading',
    description: 'Academic records and results template under development; official score capture, approval and reporting are not yet operational.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_student_registration', 'feat_exam_management'],
    requiredPermissions: ['process_results'],
    apiDependencies: ['/api/v1/flow/grades'],
    databaseRequirements: ['term_results_table', 'cumulative_transcripts_table'],
    storageRequirements: ['pdf_report_cards_bucket'],
    configOptions: { templateId: 'academic-records-results', templateVersion: '0.1.0' },
    version: '2.4.0',
    availabilityStatus: 'beta',
    honestyStatus: 'partial_stub',
    readiness: ['designed']
  },
  {
    featureId: 'school_finance',
    name: 'F20 — School Finance',
    description: 'Authoritative consolidated F20 School Finance feature (retires legacy F11 feat_bursary_billing): immutable fee policies, student invoicing, optional multi-beneficiary PSP split collection, SCME-governed school PSP credential management, proprietor-governed settlement accounts, Chart of Accounts, consolidated double-entry general ledger, expenses, payroll, disbursements, Trial Balance / Income Statement / Balance Sheet reporting, and School Admin / Management / Student / Guardian suite integration.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity', 'feat_student_registration'],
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
      'bursary.splits.manage',
      'bursary.splits.approve',
      'bursary.payments.initiate',
      'bursary.ledger.read',
      'bursary.reconcile.manage',
      'bursary.refunds.manage'
    ],
    apiDependencies: [
      '/api/v1/school-finance',
      '/api/v1/school-finance-accounting',
      '/api/v1/school-finance/management/dashboard',
      '/api/v1/school-finance/student/me/summary',
      '/api/v1/school-finance/guardian/me/wards/finance',
      '/api/v1/school-finance/schools/:schoolId/payment-providers',
      '/api/v1/school-finance/schools/:schoolId/payment-providers/readiness',
      '/api/v1/bursary/fee-schedules',
      '/api/v1/bursary/invoices',
      '/api/v1/bursary/allocation-rules',
      '/api/v1/bursary/payments/initialize',
      '/api/v1/bursary/webhooks',
      '/api/v1/bursary/ledger',
      '/api/v1/bursary/reconciliation',
      '/api/v1/bursary/refunds',
      '/api/v1/bursary/receipts'
    ],
    databaseRequirements: [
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
    storageRequirements: ['optional_financial_receipt_archival', 'scme_governed_secret_manager_school_credentials'],
    configOptions: {
      canonicalCode: 'F20',
      templateId: 'school-finance-v1',
      templateVersion: '2.1.0',
      retiredLegacyAliases: ['F11', 'feat_bursary_billing', 'bursary_psp_multi_split', 'bursary_finance', 'tpl_school_finance'],
      schoolInstanceScopedPspManagement: true,
      supportedProviders: ['paystack', 'flutterwave', 'opay', 'interswitch']
    },
    version: '2.1.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: ['designed', 'implemented', 'database_migrated', 'api_operational', 'authorization_verified', 'acceptance_tested', 'provisionable']
  },
  {
    featureId: 'staff_payroll_management',
    name: 'F21 — Staff Salaries, Allowances & Payments Management',
    description: 'Independently provisionable school-instance payroll engine supporting Modes A/B/C governance, HR-bound staff payroll profiles, configurable Nigerian PAYE/pension deductions, real school-provisioned PSP disbursements via SCME, idempotent F20 general-ledger integration, and self-only employee payslips.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['school_instance_iam', 'school_administration'],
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
    apiDependencies: [
      '/api/v1/school-payroll/readiness',
      '/api/v1/school-payroll/governance',
      '/api/v1/school-payroll/employees',
      '/api/v1/school-payroll/batches',
      '/api/v1/school-payroll/payments',
      '/api/v1/school-payroll/f20-events',
      '/api/v1/school-payroll/me/payslips',
      '/api/v1/teachers-suite/payroll/me/payslips'
    ],
    databaseRequirements: [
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
    storageRequirements: [],
    configOptions: {
      canonicalCode: 'F21',
      templateId: 'staff-payroll-v1',
      templateVersion: '1.0.0',
      governanceModes: ['bursar_proprietor', 'bursar_principal', 'principal_only'],
      usesExistingSchoolPspInfrastructure: true
    },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: ['designed', 'implemented', 'database_migrated', 'api_operational', 'authorization_verified', 'acceptance_tested', 'provisionable']
  },
  {
    featureId: 'feat_biometric_attendance',
    name: 'Attendance Device Provisioning & Ingestion',
    description: 'Request-only attendance capability template; device catalogue, Central IAM, ingestion routes, and verified hardware adapters are not production-ready.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity', 'feat_student_registration'],
    requiredPermissions: ['attendance.read', 'attendance.devices.manage', 'attendance.devices.activate'],
    apiDependencies: [
      '/api/v1/platform/attendance/provisioning-requests',
      '/api/v1/platform/attendance/device-catalogue',
      '/api/v1/attendance/device-events'
    ],
    databaseRequirements: [
      'attendance.school_capabilities',
      'attendance.device_catalogue',
      'attendance.provisioning_requests',
      'attendance.device_allocations'
    ],
    storageRequirements: [],
    configOptions: { templateId: 'attendance-device-provisioning', templateVersion: '1.0.0' },
    version: '1.0.0',
    availabilityStatus: 'experimental',
    honestyStatus: 'partial_stub',
    readiness: ['designed', 'implemented']
  },
  {
    featureId: 'feat_ai_curriculum_advisor',
    name: 'AI Curriculum Advisor & Lesson Generator',
    description: 'Gemini-powered NERDC scheme of work generator, lesson plan assistant, and adaptive remedial tutor.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: [],
    requiredPermissions: ['use_ai_tools'],
    apiDependencies: ['/api/curriculum/subjects', '/api/ai/v1/curriculum/generate', '/api/ai/v1/assessments/generate'],
    databaseRequirements: ['ai_gateway_requests', 'ai_gateway_usage_metrics'],
    storageRequirements: [],
    configOptions: { model: 'gemini-4-hydrogen', temperature: 0.4, gateway: 'unified-backend' },
    version: '3.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented'
  },
  {
    featureId: 'feat_cbt_item_bank',
    name: 'CBT Item Bank & Question Blueprints',
    description: 'National curriculum-mapped question banking with psychometric difficulty ratings and diagram support.',
    applicationAssociation: 'app_cbt_sovereign',
    dependencies: [],
    requiredPermissions: ['manage_exams'],
    apiDependencies: ['/api/v1/cbt/items'],
    databaseRequirements: ['cbt_items_table'],
    storageRequirements: ['cbt_diagrams_bucket'],
    configOptions: { latexMathSupported: true },
    version: '3.1.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented'
  },
  {
    featureId: 'feat_cbt_concurrency_lockdown',
    name: 'High-Concurrency Lock-Down Engine',
    description: 'Anti-cheat lockdown browser engine, offline terminal caching, and automated websocket reconnect.',
    applicationAssociation: 'app_cbt_sovereign',
    dependencies: ['feat_cbt_item_bank'],
    requiredPermissions: ['administer_cbt'],
    apiDependencies: ['/api/v1/cbt/lockdown'],
    databaseRequirements: ['cbt_candidate_sessions_table'],
    storageRequirements: [],
    configOptions: { fullscreenLockdown: true, multiWindowBlocked: true },
    version: '3.1.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented'
  },
  {
    featureId: 'feat_cbt_instant_broadsheet',
    name: 'Instant Broadsheet & WAEC Score Export',
    description: 'Real-time psychometric broadsheet grading, percentile rank generation, and verifiable QR result slips.',
    applicationAssociation: 'app_cbt_sovereign',
    dependencies: ['feat_cbt_item_bank', 'feat_cbt_concurrency_lockdown'],
    requiredPermissions: ['export_cbt_scores'],
    apiDependencies: ['/api/v1/cbt/broadsheet'],
    databaseRequirements: ['cbt_broadsheets_table'],
    storageRequirements: ['cbt_score_slips_bucket'],
    configOptions: { exportFormat: 'csv_and_pdf' },
    version: '3.1.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented'
  },
  {
    featureId: 'adaptive_remedial_engine',
    name: 'Adaptive Remedial Engine',
    description: 'Evidence-based learning gap detection, AI/teacher intervention drafting with mandatory teacher approval, student remedial assignments, reassessment progression, and mastery analytics. Completely independent of Secure CBT Lockdown.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: [
      'remedial.evidence.read',
      'remedial.evidence.write',
      'remedial.interventions.manage',
      'remedial.interventions.approve',
      'remedial.assignments.complete',
      'remedial.override.execute'
    ],
    apiDependencies: [
      '/api/v1/remedial/evidence',
      '/api/v1/remedial/gaps',
      '/api/v1/remedial/interventions',
      '/api/v1/remedial/assignments',
      '/api/v1/remedial/reassessments',
      '/api/v1/remedial/analytics'
    ],
    databaseRequirements: [
      'production.remedial_mastery_policies',
      'production.remedial_student_evidence',
      'production.remedial_learning_gaps',
      'production.remedial_interventions',
      'production.remedial_assignments',
      'production.remedial_reassessments',
      'production.remedial_mastery_overrides'
    ],
    storageRequirements: [],
    configOptions: {
      templateId: 'adaptive-remedial-engine',
      templateVersion: '1.0.0',
      masteryThresholdPercent: 70,
      requireTeacherInterventionApproval: true,
      independentFromCbt: true
    },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed',
      'implemented',
      'database_migrated',
      'api_operational',
      'authorization_verified',
      'acceptance_tested',
      'provisionable',
      'production_approved'
    ]
  },
  {
    featureId: 'ai_curriculum_advisor',
    name: 'AI Curriculum Advisor',
    description: 'Server-side Central AI Gateway pedagogical assistant for NERDC scheme of work and lesson generation, curriculum alignment diagnostics, policy-governed student tutoring, school AI policy controls, and platform AI provider/quota administration.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: [
      'ai.gateway.read',
      'ai.curriculum.generate',
      'ai.tutor.use',
      'ai.school_config.manage'
    ],
    apiDependencies: [
      '/api/v1/ai-advisor/config',
      '/api/v1/ai-advisor/curriculum-assist',
      '/api/v1/ai-advisor/student-tutor',
      '/api/v1/ai-advisor/usage',
      '/api/v1/platform/ai/providers',
      '/api/v1/platform/ai/usage'
    ],
    databaseRequirements: [
      'production.school_ai_configurations',
      'control_plane.ai_platform_provider_configs',
      'production.ai_gateway_capabilities',
      'production.tenant_ai_entitlements',
      'production.ai_gateway_requests',
      'production.ai_gateway_usage_metrics',
      'production.ai_gateway_audit_events'
    ],
    storageRequirements: [],
    configOptions: {
      templateId: 'ai-curriculum-advisor',
      templateVersion: '1.0.0',
      curriculumStandard: 'NERDC',
      defaultModelTier: 'standard',
      requiresProviderCredentialsForLiveAi: true
    },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed',
      'implemented',
      'database_migrated',
      'api_operational',
      'authorization_verified',
      'acceptance_tested',
      'provisionable',
      'production_approved'
    ]
  },
  {
    featureId: 'secure_cbt_lockdown',
    name: 'Secure CBT Lockdown',
    description: 'Server-timed, HMAC-signed single-active candidate CBT sessions, dual-approval exam release, autosave & disconnect recovery, idempotent submission, invigilator live console, marking & moderation, and tamper-evident lockdown telemetry (with explicit managed-kiosk disclosure for OS-level enforcement). Completely independent of Adaptive Remedial Engine.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: [
      'cbt.exams.read',
      'cbt.exams.manage',
      'cbt.exams.approve',
      'cbt.sessions.attempt',
      'cbt.invigilate.manage',
      'cbt.marking.manage',
      'cbt.results.publish'
    ],
    apiDependencies: [
      '/api/v1/cbt/exams',
      '/api/v1/cbt/sessions',
      '/api/v1/cbt/invigilator',
      '/api/v1/cbt/marking',
      '/api/v1/cbt/results'
    ],
    databaseRequirements: [
      'production.cbt_exams',
      'production.cbt_exam_approvals',
      'production.cbt_exam_variants',
      'production.cbt_exam_eligibility',
      'production.cbt_candidate_sessions',
      'production.cbt_candidate_answers',
      'production.cbt_submissions',
      'production.cbt_lockdown_incidents',
      'production.cbt_invigilator_actions',
      'production.cbt_marking_records',
      'production.cbt_result_publications'
    ],
    storageRequirements: [],
    configOptions: {
      templateId: 'secure-cbt-lockdown',
      templateVersion: '1.0.0',
      managedKioskRequiredForHighStakes: true,
      independentFromRemedial: true
    },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed',
      'implemented',
      'database_migrated',
      'api_operational',
      'authorization_verified',
      'acceptance_tested',
      'provisionable',
      'production_approved'
    ]
  },
  {
    featureId: 'bursary_psp_multi_split',
    name: 'Bursary PSP Multi-Split',
    description: 'Fee schedules, installment plans, discounts/waivers, student invoicing, Paystack/Flutterwave multi-beneficiary split allocation rules with proprietor maker-checker approval, OPay recipient settlement capability boundary, HMAC-verified idempotent webhooks with dead-letter recovery, balanced immutable double-entry general ledger, reconciliation, refunds, and verifiable receipts.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: [
      'bursary.fees.read',
      'bursary.fees.manage',
      'bursary.invoices.manage',
      'bursary.splits.manage',
      'bursary.splits.approve',
      'bursary.payments.initiate',
      'bursary.ledger.read',
      'bursary.reconcile.manage',
      'bursary.refunds.manage'
    ],
    apiDependencies: [
      '/api/v1/bursary/fee-schedules',
      '/api/v1/bursary/invoices',
      '/api/v1/bursary/allocation-rules',
      '/api/v1/bursary/payments/initialize',
      '/api/v1/bursary/webhooks',
      '/api/v1/bursary/ledger',
      '/api/v1/bursary/reconciliation',
      '/api/v1/bursary/refunds',
      '/api/v1/bursary/receipts'
    ],
    databaseRequirements: [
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
      'school_finance.official_receipts'
    ],
    storageRequirements: [],
    configOptions: {
      templateId: 'bursary-psp-multi-split',
      templateVersion: '1.0.0',
      supportedProviders: ['paystack', 'flutterwave', 'opay'],
      requiresProviderCredentialsForLiveSplit: true
    },
    version: '2.1.0',
    availabilityStatus: 'deprecated',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed',
      'implemented',
      'database_migrated',
      'api_operational',
      'authorization_verified',
      'acceptance_tested',
      'provisionable',
      'production_approved'
    ]
  },
  {
    featureId: 'parent_ward_security_hub',
    name: 'Parent-Ward Security Hub',
    description: 'Verified IAM guardian identity binding, granular 9-permission ward scoping preventing IDOR, delegated pickup persons, server-signed cryptographically random QR + scrypt-PIN pickup passes, atomic single-use gate verification, audited emergency release workflow, and optional CMAG security notifications.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: [
      'parent_hub.wards.read',
      'parent_hub.guardians.bind',
      'parent_hub.permissions.manage',
      'parent_hub.pickup_passes.issue',
      'parent_hub.pickup_passes.revoke',
      'parent_hub.gate.verify',
      'parent_hub.emergency_release.execute'
    ],
    apiDependencies: [
      '/api/v1/parent-ward/me/wards',
      '/api/v1/parent-ward/bindings',
      '/api/v1/parent-ward/permissions',
      '/api/v1/parent-ward/delegates',
      '/api/v1/parent-ward/pickup-passes',
      '/api/v1/parent-ward/gate/verify',
      '/api/v1/parent-ward/emergency-releases'
    ],
    databaseRequirements: [
      'production.guardians',
      'production.student_guardians',
      'production.guardian_identity_bindings',
      'production.guardian_ward_permissions',
      'production.guardian_authorized_pickups',
      'production.logistics_pickup_passes',
      'production.logistics_gate_events',
      'production.pickup_emergency_releases'
    ],
    storageRequirements: [],
    configOptions: {
      templateId: 'parent-ward-security-hub',
      templateVersion: '1.0.0',
      requireVerifiedGuardianBinding: true,
      requirePickupPin: true
    },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed',
      'implemented',
      'database_migrated',
      'api_operational',
      'authorization_verified',
      'acceptance_tested',
      'provisionable',
      'production_approved'
    ]
  },
  {
    featureId: 'feat_quality_assurance',
    name: 'Quality Assurance Verification Engine',
    description: 'Independent read-only QA execution engine for school instances and platform releases with real verification suites, severity & blocker classification, and immutable PostgreSQL history.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: ['qa.runs.read', 'qa.runs.execute'],
    apiDependencies: ['/api/v1/qa/runs', '/api/v1/qa/suites'],
    databaseRequirements: ['production.qa_execution_runs', 'production.qa_check_results'],
    storageRequirements: [],
    configOptions: { templateId: 'quality-assurance-engine', templateVersion: '1.0.0' },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed', 'implemented', 'database_migrated', 'api_operational',
      'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
    ]
  },
  {
    featureId: 'feat_central_storage_services',
    name: 'Central Storage Services',
    description: 'Centralized tenant-isolated object & document storage entitlements, GCS/Drive allocations, quota enforcement, checksum/malware verification, credential rotation, and approval-gated decommission.',
    applicationAssociation: 'app_curriculum_server',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: ['central_storage.read', 'central_storage.manage', 'central_storage.objects.write', 'central_storage.decommission.approve'],
    apiDependencies: ['/api/v1/central-storage/entitlement', '/api/v1/central-storage/allocations', '/api/v1/central-storage/objects'],
    databaseRequirements: [
      'production.central_storage_entitlements',
      'production.central_storage_allocations',
      'production.central_storage_objects',
      'production.central_storage_audit_events'
    ],
    storageRequirements: ['gcs_uniform_bucket_isolation', 'aes_256_gcm_credential_vault'],
    configOptions: { templateId: 'central-storage-services', templateVersion: '1.0.0' },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed', 'implemented', 'database_migrated', 'api_operational',
      'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
    ]
  },
  {
    featureId: 'feat_custom_domain_whitelabel',
    name: 'Custom Domain and White-label',
    description: 'Versioned registrar adapter architecture, DNS TXT ownership verification, propagation & managed HTTPS TLS checks, verified domain-to-instance routing, and school white-label branding.',
    applicationAssociation: 'app_curriculum_server',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: ['domains.read', 'domains.manage', 'whitelabel.manage'],
    apiDependencies: ['/api/v1/domains', '/api/v1/domains/branding'],
    databaseRequirements: [
      'production.custom_domain_bindings',
      'production.custom_domain_dns_records',
      'production.whitelabel_branding_profiles',
      'production.custom_domain_audit_events'
    ],
    storageRequirements: [],
    configOptions: { templateId: 'custom-domain-whitelabel', templateVersion: '1.0.0' },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed', 'implemented', 'database_migrated', 'api_operational',
      'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
    ]
  },
  {
    featureId: 'feat_hybrid_edge_synchronisation',
    name: 'Hybrid Edge Synchronisation',
    description: 'Cryptographically bound school edge-node provisioning, HMAC-authenticated offline mutation queues, idempotent replay, versioned conflict resolution, tombstones, and sync checkpoints.',
    applicationAssociation: 'app_curriculum_server',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: ['edge_sync.read', 'edge_sync.nodes.manage', 'edge_sync.sync.execute', 'edge_sync.conflicts.resolve'],
    apiDependencies: ['/api/v1/edge-sync/nodes', '/api/v1/edge-sync/push', '/api/v1/edge-sync/pull', '/api/v1/edge-sync/conflicts'],
    databaseRequirements: [
      'production.edge_sync_nodes',
      'production.edge_sync_mutations',
      'production.edge_sync_conflicts',
      'production.edge_sync_checkpoints'
    ],
    storageRequirements: [],
    configOptions: { templateId: 'hybrid-edge-synchronisation', templateVersion: '1.0.0' },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed', 'implemented', 'database_migrated', 'api_operational',
      'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
    ]
  },
  {
    featureId: 'feat_payment_provider_connectivity',
    name: 'Payment Provider Connectivity (Central Control Plane)',
    description: 'Centralized PIAM-governed control-plane payment provider onboarding, CIPA signed contract dispatch, and central provisioner operations ONLY. School-instance PSP credential management is owned by F11 (feat_bursary_billing / school_finance) in Curriculum Flow and governed by SCME.',
    applicationAssociation: 'app_curriculum_server',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: ['payment_connectivity.read', 'payment_connectivity.provision', 'payment_connectivity.manage'],
    apiDependencies: ['/api/v1/payment-connectivity/providers', '/api/v1/payment-connectivity/dispatch', '/internal/v1/payment-provider-accounts'],
    databaseRequirements: ['billing.payment_provider_accounts', 'billing.payment_provider_provisioning_ops'],
    storageRequirements: ['gcp_secret_manager_tenant_scoped_secrets'],
    configOptions: { templateId: 'payment-provider-connectivity', templateVersion: '1.0.0' },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed', 'implemented', 'database_migrated', 'api_operational',
      'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
    ]
  },
  {
    featureId: 'feat_lesson_planning_approval',
    name: 'Lesson Planning and Approval',
    description: 'Independent teacher lesson plan authoring, immutable version history, submission workflow, principal/HOD approval and rejection with mandatory reasons, self-approval protection, resubmission, and school-scoped attachments.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: [
      'lesson_plans.read',
      'lesson_plans.manage',
      'lesson_plans.submit',
      'lesson_plans.review',
      'lesson_plans.approve'
    ],
    apiDependencies: [
      '/api/v1/lesson-plans',
      '/api/v1/lesson-plans/:id/submit',
      '/api/v1/lesson-plans/:id/review',
      '/api/v1/lesson-plans/:id/versions',
      '/api/v1/lesson-plans/:id/reviews'
    ],
    databaseRequirements: [
      'production.lesson_note_records',
      'production.lesson_plan_versions',
      'production.lesson_plan_review_events'
    ],
    storageRequirements: ['optional_school_scoped_lesson_attachments'],
    configOptions: {
      templateId: 'lesson-planning-approval',
      templateVersion: '1.0.0',
      requirePrincipalOrHodApproval: true,
      independentFromDeliveryTracking: true
    },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed', 'implemented', 'database_migrated', 'api_operational',
      'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
    ]
  },
  {
    featureId: 'feat_teacher_delivery_tracking',
    name: 'Teacher Delivery Tracking',
    description: 'Independent teacher subject-class assignments, topic delivery lifecycle tracking, explicit completion confirmation, admin verification, coverage progress, and immutable audit trail.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: [
      'teaching.assignments.manage',
      'teaching.delivery.read',
      'teaching.delivery.manage',
      'teaching.evidence.read',
      'assessments.scope.authorize'
    ],
    apiDependencies: [
      '/api/v1/teaching/assignments',
      '/api/v1/teaching/deliveries',
      '/api/v1/teaching/progress',
      '/api/v1/teaching/evidence'
    ],
    databaseRequirements: [
      'production.teacher_subject_assignments',
      'production.teaching_delivery_records',
      'production.teaching_delivery_audit_logs',
      'production.assessment_scope_authorizations'
    ],
    storageRequirements: [],
    configOptions: {
      templateId: 'teacher-delivery-tracking',
      templateVersion: '1.0.0',
      independentFromLessonPlanning: true,
      independentFromAcademicAnalytics: true
    },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed', 'implemented', 'database_migrated', 'api_operational',
      'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
    ]
  },
  {
    featureId: 'feat_question_bank',
    name: 'Question Bank',
    description: 'School-instance owned curriculum-mapped Question Bank with categories, review workflow, validated bulk import, assessment blueprints, optional CBT integration, and conditional school-specific AI generation via Central AI Gateway.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: [
      'question_bank.read',
      'question_bank.manage',
      'question_bank.review',
      'assessments.read',
      'assessments.manage'
    ],
    apiDependencies: [
      '/api/v1/question-bank',
      '/api/v1/question-bank/categories',
      '/api/v1/question-bank/bulk-import',
      '/api/v1/assessment-blueprints',
      '/api/v1/assessments/exams'
    ],
    databaseRequirements: [
      'production.instance_question_categories',
      'production.instance_question_items',
      'production.instance_assessment_blueprints',
      'production.instance_exam_configurations',
      'production.question_bank_generation_runs',
      'production.question_bank_import_batches'
    ],
    storageRequirements: ['optional_school_scoped_question_diagrams'],
    configOptions: {
      templateId: 'question-bank',
      templateVersion: '1.0.0',
      cbtOptional: true,
      conditionalAiGatewayDependency: 'central_ai_gateway'
    },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed', 'implemented', 'database_migrated', 'api_operational',
      'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
    ]
  },
  {
    featureId: 'feat_academic_analytics',
    name: 'Academic Analytics',
    description: 'Real PostgreSQL-backed, tenant-isolated, dependency-aware academic analytics covering enrollment, curriculum coverage, teacher delivery metrics, subject/class summaries, authorized exports, and explicit disclosure of unavailable optional slices.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity'],
    requiredPermissions: [
      'analytics.read',
      'analytics.export',
      'analytics.refresh'
    ],
    apiDependencies: [
      '/api/v1/analytics/overview',
      '/api/v1/analytics/coverage',
      '/api/v1/analytics/subjects',
      '/api/v1/analytics/classes',
      '/api/v1/analytics/teachers',
      '/api/v1/analytics/terms',
      '/api/v1/analytics/refresh',
      '/api/v1/analytics/export'
    ],
    databaseRequirements: [
      'production.academic_analytics_snapshots',
      'production.academic_analytics_exports'
    ],
    storageRequirements: [],
    configOptions: {
      templateId: 'academic-analytics',
      templateVersion: '1.0.0',
      dependencyAwareRealAggregations: true
    },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed', 'implemented', 'database_migrated', 'api_operational',
      'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
    ]
  },
  {
    featureId: 'feat_hr_management',
    name: 'Human Resource Management Suite (CF-HR)',
    description: 'School-instance-owned end-to-end HR management suite covering branded public recruitment portal, 12-stage human-gated hiring workflow, interviews and assessments, offers and onboarding into production.staff, scanned personnel documents, immutable employment lifecycle history, Principal staff assignments, school-provisioned HR email/messaging, 15 HR reports, and immutable school-local audit logs. Strictly zero Central IAM or CMAG dependencies.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity', 'feat_central_storage_services'],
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
    apiDependencies: [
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
      '/api/v1/hr/audit'
    ],
    databaseRequirements: [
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
      'production.hr_audit_logs'
    ],
    storageRequirements: ['school_isolated_hr_documents_bucket'],
    configOptions: {
      templateId: 'curriculum-flow-hr-management',
      templateVersion: '1.0.0',
      strictSchoolInstanceOwnership: true,
      centralIamDependencyAllowed: false,
      cmagDependencyAllowed: false
    },
    version: '1.0.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented',
    readiness: [
      'designed', 'implemented', 'database_migrated', 'api_operational',
      'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
    ]
  }
];

const READINESS_ORDER: FeatureReadinessStage[] = [
  'designed', 'implemented', 'database_migrated', 'api_operational',
  'authorization_verified', 'acceptance_tested', 'provisionable', 'production_approved'
];

/**
 * Readiness is derived from recorded stage evidence, never from the mere
 * existence of a registry entry. A stage only counts when every earlier
 * stage is also recorded.
 */
export function deriveFeatureReadiness(feature: RegisteredFeature): {
  reachedStage: FeatureReadinessStage | 'none';
  productionReady: boolean;
} {
  const recorded = new Set(feature.readiness ?? []);
  let reachedStage: FeatureReadinessStage | 'none' = 'none';
  for (const stage of READINESS_ORDER) {
    if (!recorded.has(stage)) break;
    reachedStage = stage;
  }
  return {
    reachedStage,
    productionReady: reachedStage === 'production_approved' && feature.honestyStatus === 'fully_implemented'
  };
}

// Legacy and divergent feature identifiers mapped to canonical registry IDs.
// Several legacy keys describe parts of one canonical feature, so the map is
// many-to-one and must only be used to normalize input, never to expand it.
export const FEATURE_ID_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  student_registers: 'feat_student_registration',
  question_bank: 'feat_exam_management',
  cbt_examination: 'feat_exam_management',
  broadsheet_analytics: 'feat_results_processing',
  bursary_finance: 'school_finance',
  feat_bursary_billing: 'school_finance',
  F11: 'school_finance',
  biometric_attendance: 'feat_biometric_attendance'
});

export function canonicalFeatureId(featureId: string): string {
  return FEATURE_ID_ALIASES[featureId] ?? featureId;
}

export function validateFeatureDependencies(selectedFeatureIds: string[]): { valid: boolean; missingDependencies: string[] } {
  const missing: string[] = [];
  const featureMap = new Map(INITIAL_REGISTERED_FEATURES.map(f => [f.featureId, f]));

  for (const fid of selectedFeatureIds) {
    const feat = featureMap.get(fid);
    if (!feat) {
      missing.push(fid);
      continue;
    }
    for (const depId of feat.dependencies) {
      if (!selectedFeatureIds.includes(depId)) {
        const depFeature = featureMap.get(depId);
        missing.push(depFeature ? depFeature.name : depId);
      }
    }
  }

  return {
    valid: missing.length === 0,
    missingDependencies: Array.from(new Set(missing))
  };
}

export function validateProvisionableFeatures(
  applicationId: string,
  selectedFeatureIds: string[],
  options: { allowProvisionablePendingApproval?: boolean } = {}
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const featureMap = new Map(INITIAL_REGISTERED_FEATURES.map(feature => [feature.featureId, feature]));
  const selected = new Set<string>();

  for (const featureId of selectedFeatureIds) {
    if (selected.has(featureId)) {
      errors.push(`Feature '${featureId}' was selected more than once.`);
      continue;
    }
    selected.add(featureId);
    if (featureId === 'feat_bursary_billing' || featureId === 'F11' || featureId === 'bursary_finance') {
      errors.push(`Feature '${featureId}' is retired and consolidated into canonical F20 ('school_finance'). Independent provisioning is prohibited.`);
      continue;
    }
    const feature = featureMap.get(featureId);
    if (!feature) {
      errors.push(`Unknown feature '${featureId}'.`);
      continue;
    }
    if (feature.applicationAssociation !== applicationId) {
      errors.push(`Feature '${featureId}' is not compatible with application '${applicationId}'.`);
    }
    const derived = deriveFeatureReadiness(feature);
    const allowedByStage =
      derived.productionReady ||
      (Boolean(options.allowProvisionablePendingApproval) &&
        derived.reachedStage === 'provisionable' &&
        feature.honestyStatus === 'fully_implemented');
    if (!allowedByStage) {
      errors.push(`Feature '${featureId}' is not approved for production provisioning.`);
    }
  }

  for (const featureId of selected) {
    const feature = featureMap.get(featureId);
    for (const dependency of feature?.dependencies || []) {
      if (!selected.has(dependency)) {
        errors.push(`Feature '${featureId}' requires '${dependency}'.`);
      }
    }
  }

  return { valid: errors.length === 0, errors: [...new Set(errors)] };
}

export {
  ALL_CANONICAL_FEATURES_AND_FOUNDATION,
  CAMPUS_LOGISTICS_CHILD_CAPABILITIES,
  CANONICAL_APPLICATION_OWNERSHIP_MAP,
  CANONICAL_CENTRAL_SERVICES,
  CANONICAL_FEATURE_SUITES,
  CANONICAL_FOUNDATION_DEFINITION,
  CANONICAL_SCHOOL_FEATURES,
  RETIRED_FEATURE_CONSOLIDATION_MAP,
  evaluateCanonicalFeatureEntitlements,
  evaluateCanonicalFeatureEvidenceReadiness,
  evaluateChildCapabilityEvidenceReadiness,
  getCampusLogisticsChildCapability,
  getCanonicalFeatureDefinition,
  getRetiredFeatureConsolidation,
  resolveToCanonicalIdentity,
  validateCampusLogisticsChildConfiguration
} from './canonicalSchoolFeatureCatalog';
