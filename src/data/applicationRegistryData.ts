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
    requiredRuntimeDependencies: ['Node.js 20 LTS', 'PostgreSQL 16+', 'WebSockets (Realtime Exam Sync)'],
    databaseRequirements: {
      engine: 'postgresql',
      minVersion: '16.0',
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
    description: 'Server-authorized guardian pickup and gate event management.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity', 'feat_student_registration'],
    requiredPermissions: ['logistics.gate.manage', 'logistics.guardians.manage'],
    apiDependencies: ['/api/v1/logistics/gate', '/api/v1/logistics/pickup-passes'],
    databaseRequirements: ['production.logistics_guardians', 'production.logistics_gate_events'],
    storageRequirements: [],
    configOptions: { pickupRequiresPin: true, pickupReusablePasses: false },
    version: '1.0.0',
    availabilityStatus: 'beta',
    honestyStatus: 'partial_stub',
    readiness: ['designed', 'implemented']
  },
  {
    featureId: 'feat_logistics_elibrary',
    name: 'Digital Library',
    description: 'Durable school-owned resource metadata and review lifecycle; file delivery requires a storage adapter.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity', 'feat_student_registration'],
    requiredPermissions: ['logistics.library.read', 'logistics.library.manage'],
    apiDependencies: ['/api/v1/logistics/library'],
    databaseRequirements: ['production.logistics_library_resources'],
    storageRequirements: ['production_storage_adapter_for_library_files'],
    configOptions: {},
    version: '1.0.0',
    availabilityStatus: 'beta',
    honestyStatus: 'partial_stub',
    readiness: ['designed', 'implemented']
  },
  {
    featureId: 'feat_logistics_boarding_house',
    name: 'Boarding House Management',
    description: 'Hostel capacity, bed allocations, student movement, exeats, roll calls, and dining records.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity', 'feat_student_registration'],
    requiredPermissions: ['logistics.hostel.manage', 'logistics.exeat.approve', 'logistics.dining.manage'],
    apiDependencies: ['/api/v1/logistics/hostels', '/api/v1/logistics/exeats', '/api/v1/logistics/dining'],
    databaseRequirements: [
      'production.logistics_hostel_beds',
      'production.logistics_bed_allocations',
      'production.logistics_exeats',
      'production.logistics_dining_attendance'
    ],
    storageRequirements: [],
    configOptions: { boardingSchool: true, hostelCapacity: 0 },
    version: '1.0.0',
    availabilityStatus: 'beta',
    honestyStatus: 'partial_stub',
    readiness: ['designed', 'implemented']
  },
  {
    featureId: 'feat_logistics_transportation',
    name: 'School Transport',
    description: 'School-owned or outsourced vehicle, driver, route, trip, and passenger records.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_school_administration_identity', 'feat_student_registration'],
    requiredPermissions: ['logistics.transport.manage'],
    apiDependencies: ['/api/v1/logistics/transport', '/api/v1/logistics/trips'],
    databaseRequirements: ['production.logistics_vehicles', 'production.logistics_routes', 'production.logistics_trips'],
    storageRequirements: [],
    configOptions: { transportOwnership: 'outsourced' },
    version: '1.0.0',
    availabilityStatus: 'beta',
    honestyStatus: 'partial_stub',
    readiness: ['designed', 'implemented']
  },
  {
    featureId: 'feat_student_registration',
    name: 'Student & Guardian Registration',
    description: 'Enrolment records, guardian contact linkage, medical records, and demography tracking.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: [],
    requiredPermissions: ['manage_students'],
    apiDependencies: ['/api/v1/flow/students'],
    databaseRequirements: ['students_table', 'guardians_table'],
    storageRequirements: ['student_avatars_bucket'],
    configOptions: { maxStudentsPerClass: 60, enableBiometricSync: true },
    version: '2.1.0',
    availabilityStatus: 'available',
    honestyStatus: 'fully_implemented'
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
    featureId: 'feat_bursary_billing',
    name: 'Bursary & Fee Installment Management',
    description: 'School finance template under development; school payment and accounting workflows are not yet operational.',
    applicationAssociation: 'app_curriculum_flow',
    dependencies: ['feat_student_registration'],
    requiredPermissions: ['manage_bursary'],
    apiDependencies: ['/api/v1/bursary/invoices'],
    databaseRequirements: ['invoices_table', 'transactions_table'],
    storageRequirements: ['receipt_pdf_bucket'],
    configOptions: { templateId: 'school-finance', templateVersion: '0.1.0' },
    version: '2.0.0',
    availabilityStatus: 'beta',
    honestyStatus: 'partial_stub',
    readiness: ['designed', 'implemented']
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
  bursary_finance: 'feat_bursary_billing',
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
  selectedFeatureIds: string[]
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
    const feature = featureMap.get(featureId);
    if (!feature) {
      errors.push(`Unknown feature '${featureId}'.`);
      continue;
    }
    if (feature.applicationAssociation !== applicationId) {
      errors.push(`Feature '${featureId}' is not compatible with application '${applicationId}'.`);
    }
    if (!deriveFeatureReadiness(feature).productionReady) {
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
