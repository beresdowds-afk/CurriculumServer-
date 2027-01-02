/**
 * Authoritative Canonical Migration Dependency Registry (001–108)
 *
 * Single source of truth for:
 *  - Every historical SQL migration in src/db/migrations/ (001 through 108)
 *  - Exact ownership across Platform Foundation, F0–F15 canonical features,
 *    F15 Campus Logistics child capabilities, Central Shared Services, and Control Plane engines
 *  - Baseline vs feature-specific classification
 *  - Standalone-school-database applicability vs control-plane-only scope
 *  - Dependency ordering and PostgreSQL 17 compatibility metadata
 *
 * INVARIANT:
 *  Both src/data/canonicalSchoolFeatureCatalog.ts and server/cfipre/canonical15FeatureManifest.ts
 *  MUST derive their feature/child-capability migration arrays from this registry so zero divergence
 *  is structurally possible. Historical migration files 001–096 are NEVER edited.
 */

import type {
  CampusLogisticsCapabilityId,
  CanonicalCentralServiceId,
  CanonicalFeatureOrFoundationId
} from './canonicalSchoolFeatureArchitecture';

export type MigrationScope =
  | 'platform_foundation_baseline'
  | 'feature_specific'
  | 'child_capability_specific'
  | 'central_shared_service'
  | 'control_plane_governance';

export type MigrationDatabaseTarget =
  | 'both_control_plane_and_school_db'
  | 'school_tenant_db'
  | 'control_plane_central_db';

export interface CanonicalMigrationEntry {
  readonly version: number;
  readonly filename: string;
  readonly purpose: string;
  readonly scope: MigrationScope;
  readonly databaseTarget: MigrationDatabaseTarget;
  readonly baselineRequired: boolean;
  readonly standaloneSchoolSafe: boolean;
  readonly ownerDomain: string;
  readonly features: readonly CanonicalFeatureOrFoundationId[];
  readonly childCapabilities: readonly CampusLogisticsCapabilityId[];
  readonly centralServices: readonly CanonicalCentralServiceId[];
  readonly dependsOnVersions: readonly number[];
  readonly postgresql17Compatible: boolean;
}

export const CANONICAL_MIGRATION_REGISTRY_VERSION = '2027.01.02-m121';

export interface StandaloneScmeMigrationManifestEntry {
  readonly version: number;
  readonly filename: string;
  readonly targetDatabase: 'dedicated_scme_cloud_sql_db';
  readonly databaseName: 'curriculum_scme';
  readonly replacesOrExtendsHistoricalCentralVersions: readonly number[];
  readonly purpose: string;
}

/**
 * Authoritative manifest for the dedicated standalone SCME Cloud SQL database
 * (`curriculum_scme` under `src/db/scme-migrations/`).
 *
 * Explicitly reconciles historical central migrations (075, 078, 080, 099, 106
 * in `src/db/migrations/`) against the dedicated SCME deployment chain so SCME
 * migrations are NEVER mistaken for central platform database migrations.
 */
export const STANDALONE_SCME_MIGRATION_MANIFEST: readonly StandaloneScmeMigrationManifestEntry[] = Object.freeze([
  {
    version: 1,
    filename: '001_scme_foundation_and_auth_context.sql',
    targetDatabase: 'dedicated_scme_cloud_sql_db',
    databaseName: 'curriculum_scme',
    replacesOrExtendsHistoricalCentralVersions: [1, 5, 10],
    purpose: 'Dedicated SCME schemas, ledger, and transaction-local control-plane auth context primitives'
  },
  {
    version: 2,
    filename: '002_scme_core_tables_and_rls.sql',
    targetDatabase: 'dedicated_scme_cloud_sql_db',
    databaseName: 'curriculum_scme',
    replacesOrExtendsHistoricalCentralVersions: [75, 78],
    purpose: 'Core SCME credential, version, access policy, approval, alert, and audit tables with Forced RLS'
  },
  {
    version: 3,
    filename: '003_scme_outbox_and_role_hardening.sql',
    targetDatabase: 'dedicated_scme_cloud_sql_db',
    databaseName: 'curriculum_scme',
    replacesOrExtendsHistoricalCentralVersions: [80],
    purpose: 'SCME durable transactional outbox and least-privilege scme_runtime_user hardening'
  },
  {
    version: 4,
    filename: '004_f0_sirat_workload_bindings_and_policies.sql',
    targetDatabase: 'dedicated_scme_cloud_sql_db',
    databaseName: 'curriculum_scme',
    replacesOrExtendsHistoricalCentralVersions: [99],
    purpose: 'F0 SIRAT workload bindings and SCME access policies'
  },
  {
    version: 5,
    filename: '005_cs_iam_universal_identity_governance.sql',
    targetDatabase: 'dedicated_scme_cloud_sql_db',
    databaseName: 'curriculum_scme',
    replacesOrExtendsHistoricalCentralVersions: [106],
    purpose: 'CS-IAM universal identity governance tables inside dedicated SCME database'
  },
  {
    version: 6,
    filename: '006_school_payment_provider_credentials.sql',
    targetDatabase: 'dedicated_scme_cloud_sql_db',
    databaseName: 'curriculum_scme',
    replacesOrExtendsHistoricalCentralVersions: [],
    purpose: 'School-instance PSP credential registry, versioned encrypted payloads, webhook secrets, and append-only audit log'
  },
  {
    version: 7,
    filename: '007_scme_school_payment_secret_manager_broker.sql',
    targetDatabase: 'dedicated_scme_cloud_sql_db',
    databaseName: 'curriculum_scme',
    replacesOrExtendsHistoricalCentralVersions: [],
    purpose: 'SCME-governed Google Secret Manager broker resource references, school access policy/revocation state, and assertion JTI replay ledger'
  }
]);

export const CANONICAL_MIGRATION_REGISTRY: readonly CanonicalMigrationEntry[] = [
  {
    version: 1,
    filename: '001_initial_control_plane.sql',
    purpose: 'Initial control-plane schemas, schema_migrations ledger, and foundational tables',
    scope: 'platform_foundation_baseline',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_foundation',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [],
    postgresql17Compatible: true
  },
  {
    version: 2,
    filename: '002_durable_control_plane.sql',
    purpose: 'Durable control-plane operational tables and audit primitives',
    scope: 'platform_foundation_baseline',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_foundation',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [1],
    postgresql17Compatible: true
  },
  {
    version: 3,
    filename: '003_tenant_relationship_integrity.sql',
    purpose: 'Foreign-key and composite tenant relationship integrity constraints',
    scope: 'platform_foundation_baseline',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_foundation',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [1, 2],
    postgresql17Compatible: true
  },
  {
    version: 4,
    filename: '004_historical_record_provenance.sql',
    purpose: 'Historical record provenance and immutable audit metadata',
    scope: 'platform_foundation_baseline',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_foundation',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [1, 2, 3],
    postgresql17Compatible: true
  },
  {
    version: 5,
    filename: '005_production_tenant_boundary.sql',
    purpose: 'Production schema, tenants, organizations, memberships, instances, and Forced RLS baseline',
    scope: 'platform_foundation_baseline',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_foundation',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [1, 2, 3, 4],
    postgresql17Compatible: true
  },
  {
    version: 6,
    filename: '006_school_instance_provisioning.sql',
    purpose: 'Users, school configurations, application instances, school provisioning requests, admin invitations',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_administration',
    features: ['school_administration'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5],
    postgresql17Compatible: true
  },
  {
    version: 7,
    filename: '007_durable_school_application_provisioning.sql',
    purpose: 'Application instance configurations, school provisioning operations, commercial agreements, deployments',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_administration',
    features: ['school_administration'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 6],
    postgresql17Compatible: true
  },
  {
    version: 8,
    filename: '008_identity_authorization_foundation.sql',
    purpose: 'RBAC permissions, roles, role_permissions, membership_role_assignments, user_sessions',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_instance_iam',
    features: ['school_instance_iam'],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [5, 6],
    postgresql17Compatible: true
  },
  {
    version: 9,
    filename: '009_school_administration_domain.sql',
    purpose: 'School departments, staff appointments, student class assignments, student lifecycle events',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_administration',
    features: ['school_administration', 'student_guardian_management', 'cf_hr', 'academic_records_reporting'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 6, 8],
    postgresql17Compatible: true
  },
  {
    version: 10,
    filename: '010_verified_database_authorization_context.sql',
    purpose: 'Signed database authorization context verification and RLS tenant context enforcement',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_instance_iam',
    features: ['school_instance_iam'],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [5, 8],
    postgresql17Compatible: true
  },
  {
    version: 11,
    filename: '011_campus_logistics_foundation.sql',
    purpose: 'Campus logistics foundation: guardians, pickup passes, gate locations, hostels, transport, library core',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'campus_logistics',
    features: ['gate_security_pickup', 'campus_logistics'],
    childCapabilities: ['digital_library', 'boarding_hostel', 'school_transport', 'central_vehicle_tracking_integration'],
    centralServices: [],
    dependsOnVersions: [5, 9, 10],
    postgresql17Compatible: true
  },
  {
    version: 12,
    filename: '012_logistics_capacity_and_gate_idempotency.sql',
    purpose: 'Hostel bed capacity constraints and gate event idempotency enforcement',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'campus_logistics',
    features: ['gate_security_pickup'],
    childCapabilities: ['boarding_hostel'],
    centralServices: [],
    dependsOnVersions: [11],
    postgresql17Compatible: true
  },
  {
    version: 13,
    filename: '013_logistics_operational_workflows.sql',
    purpose: 'Dining entitlements, trip staff/passenger manifests, library catalog items and copies',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'campus_logistics',
    features: ['gate_security_pickup'],
    childCapabilities: ['digital_library', 'boarding_hostel', 'school_transport'],
    centralServices: [],
    dependsOnVersions: [11, 12],
    postgresql17Compatible: true
  },
  {
    version: 14,
    filename: '014_central_shared_services_foundation.sql',
    purpose: 'Application central shared service entitlements table',
    scope: 'central_shared_service',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'central_shared_services',
    features: ['curriculum_intelligence'],
    childCapabilities: [],
    centralServices: ['central_curriculum', 'central_textbooks', 'central_ai_gateway'],
    dependsOnVersions: [5, 7, 10],
    postgresql17Compatible: true
  },
  {
    version: 15,
    filename: '015_central_curriculum_and_textbooks.sql',
    purpose: 'Central NERDC curriculum hierarchy, subjects, topics, and approved textbooks catalog',
    scope: 'central_shared_service',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'central_curriculum',
    features: ['curriculum_intelligence'],
    childCapabilities: [],
    centralServices: ['central_curriculum', 'central_textbooks'],
    dependsOnVersions: [14],
    postgresql17Compatible: true
  },
  {
    version: 16,
    filename: '016_central_curriculum_and_textbook_domains.sql',
    purpose: 'Central curriculum source documents, competencies, textbook illustrations, glossaries, revisions',
    scope: 'central_shared_service',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'central_curriculum',
    features: ['curriculum_intelligence'],
    childCapabilities: [],
    centralServices: ['central_curriculum', 'central_textbooks'],
    dependsOnVersions: [15],
    postgresql17Compatible: true
  },
  {
    version: 17,
    filename: '017_central_ai_gateway.sql',
    purpose: 'Central AI Gateway capabilities, tenant AI entitlements, requests, usage metrics, audit events',
    scope: 'central_shared_service',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'central_ai_gateway',
    features: ['curriculum_intelligence'],
    childCapabilities: [],
    centralServices: ['central_ai_gateway'],
    dependsOnVersions: [14],
    postgresql17Compatible: true
  },
  {
    version: 18,
    filename: '018_invitation_role_and_assignment_lifecycle.sql',
    purpose: 'Invitation token expiry, revocation, and role assignment lifecycle constraints',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_instance_iam',
    features: ['school_instance_iam'],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [6, 8, 10],
    postgresql17Compatible: true
  },
  {
    version: 19,
    filename: '019_ai_gateway_execution_hardening.sql',
    purpose: 'AI Gateway execution quota, cost safety, and policy hardening constraints',
    scope: 'central_shared_service',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'central_ai_gateway',
    features: ['curriculum_intelligence'],
    childCapabilities: [],
    centralServices: ['central_ai_gateway'],
    dependsOnVersions: [17],
    postgresql17Compatible: true
  },
  {
    version: 20,
    filename: '020_billing_payments_and_cloud_billing.sql',
    purpose: 'Billing schema: payment obligations, invoices, transactions, receipts, webhooks, settlement records',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_finance',
    features: ['school_finance'],
    childCapabilities: [],
    centralServices: ['central_payment_connectivity'],
    dependsOnVersions: [5, 7, 10],
    postgresql17Compatible: true
  },
  {
    version: 21,
    filename: '021_tenant_database_storage_provisioning.sql',
    purpose: 'Tenant DB/storage provisioning operations, resources, attempts, and verification evidence',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_provisioning_piam',
    features: [],
    childCapabilities: [],
    centralServices: ['central_storage'],
    dependsOnVersions: [5, 7, 10],
    postgresql17Compatible: true
  },
  {
    version: 22,
    filename: '022_tenant_provisioning_authorization.sql',
    purpose: 'PIAM tenant provisioning authorization constraints',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_provisioning_piam',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [21],
    postgresql17Compatible: true
  },
  {
    version: 23,
    filename: '023_piam_verification_evidence.sql',
    purpose: 'PIAM authorization check records and cryptographic verification evidence',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_provisioning_piam',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [21, 22],
    postgresql17Compatible: true
  },
  {
    version: 24,
    filename: '024_project_approval_notifications.sql',
    purpose: 'GCP project approval requests and approval notification ledger',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_provisioning_piam',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [21, 23],
    postgresql17Compatible: true
  },
  {
    version: 25,
    filename: '025_teacher_academic_progress_authority.sql',
    purpose: 'Teacher subject assignments, lesson note records, teaching delivery records, assessment scope authorizations',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'lesson_planning_delivery',
    features: ['lesson_planning_delivery', 'question_bank_assessment', 'academic_records_reporting'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 9, 15],
    postgresql17Compatible: true
  },
  {
    version: 26,
    filename: '026_boarding_transport_workflows.sql',
    purpose: 'Boarding/hostel curfew, dietary restrictions, vehicle maintenance, transport incident workflows',
    scope: 'child_capability_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'campus_logistics',
    features: [],
    childCapabilities: ['boarding_hostel', 'school_transport', 'central_vehicle_tracking_integration'],
    centralServices: [],
    dependsOnVersions: [11, 13],
    postgresql17Compatible: true
  },
  {
    version: 27,
    filename: '027_notification_delivery.sql',
    purpose: 'Notification subscriptions, outbox, and delivery attempts',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_communications',
    features: ['school_communications'],
    childCapabilities: [],
    centralServices: ['central_messaging'],
    dependsOnVersions: [5, 10],
    postgresql17Compatible: true
  },
  {
    version: 28,
    filename: '028_logistics_verified_providers.sql',
    purpose: 'GPS device bindings/telemetry/events and digital library storage configurations/usage/access',
    scope: 'child_capability_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'campus_logistics',
    features: [],
    childCapabilities: ['digital_library', 'central_vehicle_tracking_integration'],
    centralServices: ['central_storage', 'central_vehicle_tracking'],
    dependsOnVersions: [11, 13, 26],
    postgresql17Compatible: true
  },
  {
    version: 29,
    filename: '029_school_finance_fee_policies.sql',
    purpose: 'School finance schema: fee policies and fee policy approval records',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_finance',
    features: ['school_finance'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 10, 20],
    postgresql17Compatible: true
  },
  {
    version: 30,
    filename: '030_school_settlement_account_requests.sql',
    purpose: 'School settlement account requests and dual-control approval workflows',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_finance',
    features: ['school_finance'],
    childCapabilities: [],
    centralServices: ['central_payment_connectivity'],
    dependsOnVersions: [20, 29],
    postgresql17Compatible: true
  },
  {
    version: 31,
    filename: '031_attendance_device_ingestion.sql',
    purpose: 'Attendance schema: devices, credentials, device events, event processing, attendance records',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'attendance_punctuality',
    features: ['attendance_punctuality'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 9, 10],
    postgresql17Compatible: true
  },
  {
    version: 32,
    filename: '032_attendance_device_provisioning.sql',
    purpose: 'Attendance device catalogue, adapters, school capabilities, locations, provisioning steps',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'attendance_punctuality',
    features: ['attendance_punctuality'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [31],
    postgresql17Compatible: true
  },
  {
    version: 33,
    filename: '033_attendance_candidate_models.sql',
    purpose: 'Attendance supported hardware candidate model catalogue entries',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'attendance_punctuality',
    features: ['attendance_punctuality'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [32],
    postgresql17Compatible: true
  },
  {
    version: 34,
    filename: '034_prompt1_school_admin_iam_provisioning.sql',
    purpose: 'School status history, academic sessions/terms, student admissions, medical profiles, digital IDs',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_administration',
    features: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [6, 8, 9, 10],
    postgresql17Compatible: true
  },
  {
    version: 35,
    filename: '035_question_bank_scoped_writes_hardening.sql',
    purpose: 'Question bank tenant-scoped write isolation and RLS hardening',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'question_bank_assessment',
    features: ['question_bank_assessment'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 10, 25],
    postgresql17Compatible: true
  },
  {
    version: 36,
    filename: '036_school_finance_fee_policy_lifecycle.sql',
    purpose: 'Fee policy supersession and immutable lifecycle history',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_finance',
    features: ['school_finance'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [29],
    postgresql17Compatible: true
  },
  {
    version: 37,
    filename: '037_school_finance_settlement_lifecycle.sql',
    purpose: 'School settlement account states and lifecycle audit events',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_finance',
    features: ['school_finance'],
    childCapabilities: [],
    centralServices: ['central_payment_connectivity'],
    dependsOnVersions: [30],
    postgresql17Compatible: true
  },
  {
    version: 38,
    filename: '038_logistics_complete_workflows.sql',
    purpose: 'Logistics notification dispatches and end-to-end logistics workflow completion',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'campus_logistics',
    features: ['gate_security_pickup', 'campus_logistics'],
    childCapabilities: ['digital_library', 'boarding_hostel', 'school_transport'],
    centralServices: [],
    dependsOnVersions: [11, 13, 26],
    postgresql17Compatible: true
  },
  {
    version: 39,
    filename: '039_attendance_complete_infrastructure.sql',
    purpose: 'Attendance catalogue audit events and device credential rotation history',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'attendance_punctuality',
    features: ['attendance_punctuality'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [31, 32, 33],
    postgresql17Compatible: true
  },
  {
    version: 40,
    filename: '040_central_messaging_and_auth_gateway.sql',
    purpose: 'CMAG platform/provider configs, health, sender identities, WhatsApp templates, school messaging outbox',
    scope: 'central_shared_service',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'central_messaging',
    features: ['parent_guardian_engagement', 'school_communications'],
    childCapabilities: [],
    centralServices: ['central_messaging'],
    dependsOnVersions: [5, 10, 27],
    postgresql17Compatible: true
  },
  {
    version: 41,
    filename: '041_reusable_features_registry_and_lifecycle.sql',
    purpose: 'Instance feature activation states and feature lifecycle event ledger',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'reusable_feature_lifecycle',
    features: ['secure_cbt', 'adaptive_learning_remedial'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 7, 10],
    postgresql17Compatible: true
  },
  {
    version: 42,
    filename: '042_adaptive_remedial_engine.sql',
    purpose: 'Remedial mastery policies, student evidence, learning gaps, interventions, assignments, reassessments',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'adaptive_learning_remedial',
    features: ['adaptive_learning_remedial'],
    childCapabilities: [],
    centralServices: ['central_ai_gateway'],
    dependsOnVersions: [9, 17, 41],
    postgresql17Compatible: true
  },
  {
    version: 43,
    filename: '043_ai_curriculum_advisor_governance.sql',
    purpose: 'School AI configurations and platform AI provider governance',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'curriculum_intelligence',
    features: ['curriculum_intelligence'],
    childCapabilities: [],
    centralServices: ['central_ai_gateway', 'central_curriculum'],
    dependsOnVersions: [15, 17, 19],
    postgresql17Compatible: true
  },
  {
    version: 44,
    filename: '044_secure_cbt_lockdown.sql',
    purpose: 'CBT exams, approvals, variants, eligibility, candidate lockdown sessions, candidate answers',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'secure_cbt',
    features: ['secure_cbt'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [9, 35, 41],
    postgresql17Compatible: true
  },
  {
    version: 45,
    filename: '045_bursary_psp_multi_split.sql',
    purpose: 'Fee schedules, installment plans, student invoices, line items, adjustments, PSP multi-split rules',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_finance',
    features: ['school_finance'],
    childCapabilities: [],
    centralServices: ['central_payment_connectivity'],
    dependsOnVersions: [20, 29, 30, 36, 37],
    postgresql17Compatible: true
  },
  {
    version: 46,
    filename: '046_parent_ward_security_hub.sql',
    purpose: 'Guardian identity bindings, ward permissions, authorized pickups, emergency pickup releases',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'parent_guardian_engagement',
    features: ['student_guardian_management', 'parent_guardian_engagement', 'gate_security_pickup'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [9, 11, 34],
    postgresql17Compatible: true
  },
  {
    version: 47,
    filename: '047_provisioning_readiness_and_central_storage.sql',
    purpose: 'Feature readiness evidence, provisioning runs, central storage entitlements, allocations, objects, audit',
    scope: 'central_shared_service',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'central_storage',
    features: [],
    childCapabilities: ['digital_library'],
    centralServices: ['central_storage'],
    dependsOnVersions: [5, 7, 14, 21],
    postgresql17Compatible: true
  },
  {
    version: 48,
    filename: '048_custom_domain_whitelabel_and_edge_sync.sql',
    purpose: 'Custom domain bindings, DNS records, whitelabel branding profiles, hybrid edge sync nodes/mutations',
    scope: 'central_shared_service',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'central_custom_domain_whitelabel',
    features: [],
    childCapabilities: [],
    centralServices: ['central_custom_domain_whitelabel', 'central_hybrid_edge_sync'],
    dependsOnVersions: [5, 7, 14],
    postgresql17Compatible: true
  },
  {
    version: 49,
    filename: '049_payment_connectivity_and_school_finance_accounting.sql',
    purpose: 'Payment provider accounts, chart of accounts, double-entry journal entries/lines, school expenses',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_finance',
    features: ['school_finance'],
    childCapabilities: [],
    centralServices: ['central_payment_connectivity'],
    dependsOnVersions: [20, 45],
    postgresql17Compatible: true
  },
  {
    version: 50,
    filename: '050_logistics_geofencing_and_qa_execution_engine.sql',
    purpose: 'Hostel curfew roll calls, transport telemetry nonces, QA execution runs and check results',
    scope: 'child_capability_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'campus_logistics',
    features: [],
    childCapabilities: ['boarding_hostel', 'central_vehicle_tracking_integration'],
    centralServices: ['central_vehicle_tracking'],
    dependsOnVersions: [11, 26, 28],
    postgresql17Compatible: true
  },
  {
    version: 51,
    filename: '051_seven_feature_provisioning_readiness.sql',
    purpose: 'Admission sequences, student imports, lesson plan versions/reviews, question bank generation/import batches',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'academic_operations',
    features: [
      'student_guardian_management',
      'lesson_planning_delivery',
      'question_bank_assessment',
      'academic_records_reporting'
    ],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [9, 25, 34, 35],
    postgresql17Compatible: true
  },
  {
    version: 52,
    filename: '052_school_instance_reusable_auth_template.sql',
    purpose: 'SIRAT school auth configurations, external identities, refresh tokens, recovery challenges, custom roles',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_instance_iam',
    features: ['school_instance_iam'],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [6, 8, 10, 18],
    postgresql17Compatible: true
  },
  {
    version: 53,
    filename: '053_curriculum_flow_hr_management_template.sql',
    purpose: 'CF-HR complete school-local HR suite: configurations, positions, recruitment, applicants, contracts, leave, audits',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'cf_hr',
    features: ['cf_hr'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 8, 9, 52],
    postgresql17Compatible: true
  },
  {
    version: 54,
    filename: '054_school_gemini_assessment_generation_engine.sql',
    purpose: 'Gemini assessment generation jobs/history, question versions, exposure history, reviews, exam snapshots',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'question_bank_assessment',
    features: ['question_bank_assessment'],
    childCapabilities: [],
    centralServices: ['central_ai_gateway'],
    dependsOnVersions: [15, 17, 25, 35, 51],
    postgresql17Compatible: true
  },
  {
    version: 55,
    filename: '055_textbook_generation_governance_control_plane.sql',
    purpose: 'Central textbook generation policies, versions, activation history, resolved contexts, governance audit',
    scope: 'central_shared_service',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'central_textbooks',
    features: ['curriculum_intelligence'],
    childCapabilities: [],
    centralServices: ['central_textbooks'],
    dependsOnVersions: [15, 16],
    postgresql17Compatible: true
  },
  {
    version: 56,
    filename: '056_central_iam_school_ownership_authority.sql',
    purpose: 'Central IAM school ownership records, versions, representatives, evidence, signed assertions, transfers',
    scope: 'feature_specific',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_instance_iam',
    features: ['school_instance_iam'],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [5, 8, 52],
    postgresql17Compatible: true
  },
  {
    version: 57,
    filename: '057_cfipre_unified_intelligence_and_orchestration.sql',
    purpose: 'CFIPRE application/feature definitions, aliases, engine registry, migration mappings, script registry, runs',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_cfipre',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 7, 47],
    postgresql17Compatible: true
  },
  {
    version: 58,
    filename: '058_cs_iime_execution_ledger_and_inventory.sql',
    purpose: 'CS-IIME project authorizations, execution plans/runs/steps/leases, resource inventory',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_csiime',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 21, 57],
    postgresql17Compatible: true
  },
  {
    version: 59,
    filename: '059_cs_iime_governed_execution_capacity_and_cost.sql',
    purpose: 'CS-IIME execution contracts, workflow runs, capacity snapshots, workload placements, cost attribution',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_csiime',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [58],
    postgresql17Compatible: true
  },
  {
    version: 60,
    filename: '060_cs_tame_traffic_governance.sql',
    purpose: 'CS-TAME traffic policies, distributed counters, concurrency leases, traffic consumption, capacity intelligence',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_cstame',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 58],
    postgresql17Compatible: true
  },
  {
    version: 61,
    filename: '061_cs_iime_durable_operation_ledger.sql',
    purpose: 'CS-IIME durable operation executions and recovery checkpoints',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_csiime',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [58, 59],
    postgresql17Compatible: true
  },
  {
    version: 62,
    filename: '062_cs_tame_distributed_governance_and_billing.sql',
    purpose: 'CS-TAME billing cost records, Cloud SQL telemetry snapshots, governance audit',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_cstame',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [60],
    postgresql17Compatible: true
  },
  {
    version: 63,
    filename: '063_p3_persistent_sync_and_piam_consumption.sql',
    purpose: 'PIAM approval consumption ledger and PWA offline sync mutations/checkpoints',
    scope: 'control_plane_governance',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_pwa_and_piam',
    features: [],
    childCapabilities: [],
    centralServices: ['central_hybrid_edge_sync'],
    dependsOnVersions: [23, 48],
    postgresql17Compatible: true
  },
  {
    version: 64,
    filename: '064_p1_pwa_instance_isolation_and_financial_audit.sql',
    purpose: 'PWA instance isolation audit logs and school finance payment integrity audit logs',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_finance',
    features: ['school_finance'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [20, 49, 63],
    postgresql17Compatible: true
  },
  {
    version: 65,
    filename: '065_platform_admin_google_sso.sql',
    purpose: 'Platform administrator Google OIDC SSO accounts, sessions, refresh tokens, auth audit',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_iam',
    features: [],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [5, 8],
    postgresql17Compatible: true
  },
  {
    version: 66,
    filename: '066_cross_surface_google_sso.sql',
    purpose: 'Cross-surface Google SSO handoff tokens for platform administrators',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_iam',
    features: [],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [65],
    postgresql17Compatible: true
  },
  {
    version: 67,
    filename: '067_examination_integrity_seed_import_and_snapshot_cbt.sql',
    purpose: 'Seed dataset installations, question import batches, exam print audits, snapshot CBT integrity',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'question_bank_assessment',
    features: ['question_bank_assessment', 'secure_cbt'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [35, 44, 54],
    postgresql17Compatible: true
  },
  {
    version: 68,
    filename: '068_question_bank_content_provisioning_and_school_textbooks.sql',
    purpose: 'Question bank provisioning configs, school-owned textbooks/versions, QB initialization jobs',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'question_bank_assessment',
    features: ['question_bank_assessment'],
    childCapabilities: [],
    centralServices: ['central_textbooks'],
    dependsOnVersions: [15, 54, 67],
    postgresql17Compatible: true
  },
  {
    version: 69,
    filename: '069_commercial_price_book_and_tax_policy.sql',
    purpose: 'Commercial price book versions/items, multi-suite discount rules, promotions, academic billing calendars',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_commercial_billing',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [20],
    postgresql17Compatible: true
  },
  {
    version: 70,
    filename: '070_software_acquisitions_subscriptions_and_tax_credits.sql',
    purpose: 'Software acquisitions, subscriptions, subscription suites, optional features, instalments, tax credits',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_commercial_billing',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [20, 69],
    postgresql17Compatible: true
  },
  {
    version: 71,
    filename: '071_unified_usage_metering_wallets_and_cmag_alignment.sql',
    purpose: 'Unified usage metering, CMAG daily usage, continuous service subscriptions, prepaid wallets',
    scope: 'control_plane_governance',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_commercial_billing',
    features: [],
    childCapabilities: [],
    centralServices: ['central_messaging'],
    dependsOnVersions: [40, 70],
    postgresql17Compatible: true
  },
  {
    version: 72,
    filename: '072_cost_reconciliation_and_entitlement_constraints.sql',
    purpose: 'Commercial cost reconciliation and entitlement integrity constraints',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_commercial_billing',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [70, 71],
    postgresql17Compatible: true
  },
  {
    version: 73,
    filename: '073_billing_engine_remediation_acquisitions_lto_subscriptions.sql',
    purpose: 'Lease-to-own installments, acquisition ownership records, subscription billing runs, payment retries',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_commercial_billing',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [70, 72],
    postgresql17Compatible: true
  },
  {
    version: 74,
    filename: '074_payg_service_billing_ledger_tariffs_domains_tracking_jobs.sql',
    purpose: 'PAYG service tariffs, domain billing registry/renewals, vehicle tracking billing periods, scheduled jobs',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_commercial_billing',
    features: [],
    childCapabilities: [],
    centralServices: ['central_custom_domain_whitelabel', 'central_vehicle_tracking'],
    dependsOnVersions: [48, 71, 73],
    postgresql17Compatible: true
  },
  {
    version: 75,
    filename: '075_cs_scme_central_secrets_management.sql',
    purpose: 'CS-SCME credential owners, rotation policies, integrations, credentials, versions, access policies',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: false,
    ownerDomain: 'control_plane_scme',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [1, 5],
    postgresql17Compatible: true
  },
  {
    version: 76,
    filename: '076_durable_central_audit_ledger.sql',
    purpose: 'Durable tamper-evident central audit chain head, events, and checkpoints',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_audit',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [1, 2],
    postgresql17Compatible: true
  },
  {
    version: 77,
    filename: '077_audit_signing_key_governance.sql',
    purpose: 'Central audit signing keys and rotation governance events',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_audit',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [76],
    postgresql17Compatible: true
  },
  {
    version: 78,
    filename: '078_cs_scme_core_persistence_and_hardening.sql',
    purpose: 'SCME credential dependencies, security alerts, and encrypted secret envelopes',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: false,
    ownerDomain: 'control_plane_scme',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [75],
    postgresql17Compatible: true
  },
  {
    version: 79,
    filename: '079_supabase_postgres_pgcrypto_and_rls_compatibility.sql',
    purpose: 'PostgreSQL 17 / Supabase pgcrypto extension and RLS compatibility baseline',
    scope: 'platform_foundation_baseline',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_foundation',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 10],
    postgresql17Compatible: true
  },
  {
    version: 80,
    filename: '080_cs_scme_durable_transactional_outbox.sql',
    purpose: 'SCME durable transactional outbox and dependency access deduplication',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: false,
    ownerDomain: 'control_plane_scme',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [75, 78],
    postgresql17Compatible: true
  },
  {
    version: 81,
    filename: '081_supabase_internal_schema_and_rls_lockdown.sql',
    purpose: 'Internal schema privilege lockdown and strict RLS policy hardening',
    scope: 'platform_foundation_baseline',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_foundation',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [79],
    postgresql17Compatible: true
  },
  {
    version: 82,
    filename: '082_institutional_legal_verification_and_prembly_kyc.sql',
    purpose: 'Legal entities, educational authorizations, institutional governance, verification transactions & webhooks',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_legal_verification',
    features: [],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [5, 56],
    postgresql17Compatible: true
  },
  {
    version: 83,
    filename: '083_durable_engine_state_and_idempotency.sql',
    purpose: 'Durable engine states and idempotency ledger across control-plane workflows',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_durability',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [1, 2],
    postgresql17Compatible: true
  },
  {
    version: 84,
    filename: '084_authoritative_price_book_lifecycle_and_public_plans.sql',
    purpose: 'Authoritative price book lifecycle enforcement and published public plan catalog',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_commercial_billing',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [69, 70],
    postgresql17Compatible: true
  },
  {
    version: 85,
    filename: '085_sirat_reconciliation_and_attestation_hardening.sql',
    purpose: 'SIRAT authentication reconciliation and cryptographic attestation hardening',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_instance_iam',
    features: ['school_instance_iam'],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [52, 56],
    postgresql17Compatible: true
  },
  {
    version: 86,
    filename: '086_four_unit_platform_integration.sql',
    purpose: 'Central customer identities, onboarding applications, IIAPE profiles, commercial entitlements, CS-TAME recommendations',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'control_plane_four_unit_integration',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [57, 60, 70, 82],
    postgresql17Compatible: true
  },
  {
    version: 87,
    filename: '087_tenant_database_resources_postgresql17_engine.sql',
    purpose: 'PostgreSQL 17 engine standardization for standalone school Cloud SQL and Supabase tenant database resources',
    scope: 'platform_foundation_baseline',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_foundation',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [21, 79],
    postgresql17Compatible: true
  },
  {
    version: 88,
    filename: '088_school_intelligence_layer.sql',
    purpose: 'Mandatory School Intelligence Layer (SIL) configurations, readiness assessments, audit events, usage ledger',
    scope: 'platform_foundation_baseline',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_intelligence_layer',
    features: [],
    childCapabilities: [],
    centralServices: ['central_ai_gateway'],
    dependsOnVersions: [5, 17, 52],
    postgresql17Compatible: true
  },
  {
    version: 89,
    filename: '089_domain_provisioning_reconciliation.sql',
    purpose: 'Authoritative domain provisioning reconciliation, DNS/TLS verification state, and webhook/certificate audit',
    scope: 'central_shared_service',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'central_custom_domain_whitelabel',
    features: [],
    childCapabilities: [],
    centralServices: ['central_custom_domain_whitelabel'],
    dependsOnVersions: [48, 74],
    postgresql17Compatible: true
  },
  {
    version: 90,
    filename: '090_textbook_generator_production_readiness.sql',
    purpose: 'Textbook generator durable job leasing, heartbeat, retry/dead-letter, citation/objective deduplication, and coverage manifest granularity',
    scope: 'central_shared_service',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'central_textbooks',
    features: ['curriculum_intelligence'],
    childCapabilities: [],
    centralServices: ['central_textbooks'],
    dependsOnVersions: [15, 16, 55],
    postgresql17Compatible: true
  },
  {
    version: 91,
    filename: '091_foundational_nerdc_curriculum_acquisition.sql',
    purpose: 'Foundational NERDC curriculum acquisition registry, immutable original documents, extracted artifacts, durable jobs, change records, editorial reviews, controlled school adoption, and consumer traceability',
    scope: 'central_shared_service',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'central_curriculum',
    features: ['curriculum_intelligence'],
    childCapabilities: [],
    centralServices: ['central_curriculum'],
    dependsOnVersions: [15, 16],
    postgresql17Compatible: true
  },
  {
    version: 92,
    filename: '092_rls_and_tenant_immutability_hardening.sql',
    purpose: 'Forward-only RLS coverage for 10 unprotected tables, verified context_kind=tenant policy hardening for 051, 057, 080, 51 logistics tables, 050, 052 custom roles, and 091 shared read policies, plus explicit 51-table allowlisted trigger rebinding',
    scope: 'platform_foundation_baseline',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'security_governance',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 10, 11, 13, 26, 28, 34, 38, 50, 51, 52, 57, 79, 80, 81, 91],
    postgresql17Compatible: true
  },
  {
    version: 93,
    filename: '093_reconcile_051_052_tenant_and_session_constraints.sql',
    purpose: 'Forward-only reconciliation of frozen Migration 051 tenant_id foreign keys to production.tenants(id) and frozen Migration 052 composite unique key on production.user_sessions(tenant_id, id) and session_refresh_tokens composite FK',
    scope: 'platform_foundation_baseline',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'security_governance',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 8, 51, 52, 92],
    postgresql17Compatible: true
  },
  {
    version: 94,
    filename: '094_approval_bound_database_provider_hardening.sql',
    purpose: 'Persist approval-bound database provider, isolation model, PostgreSQL version, resource allocation parameters, and expiration on production.tenant_provisioning_approvals (DB-03)',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_provisioning_piam',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [21, 22, 23, 87],
    postgresql17Compatible: true
  },
  {
    version: 95,
    filename: '095_unified_school_provisioning_composition_lifecycle.sql',
    purpose: 'Durable Mode A & Mode B school instance composition version ledger, unified 14-state provisioning lifecycle runs with atomic concurrency locks, and append-only transition audit events',
    scope: 'control_plane_governance',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'platform_provisioning_piam',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 8, 21, 22, 23, 86, 87, 92, 94],
    postgresql17Compatible: true
  },
  {
    version: 96,
    filename: '096_textbook_generator_integrity_hardening.sql',
    purpose: 'Textbook media asset SHA-256 & immutability lock triggers, generation job attempt bounds & terminal state protection, test-generation publication constraint, coverage bounds, and tenant RLS test-draft exclusion',
    scope: 'central_shared_service',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'central_textbooks',
    features: ['curriculum_intelligence'],
    childCapabilities: [],
    centralServices: ['central_textbooks'],
    dependsOnVersions: [15, 16, 55, 90],
    postgresql17Compatible: true
  },
  {
    version: 97,
    filename: '097_examination_production_readiness_hardening.sql',
    purpose: 'School-instance test & examination management production readiness hardening: unified question formats and lifecycle constraints on instance question bank items',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'question_bank_assessment',
    features: ['question_bank_assessment', 'secure_cbt'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 79, 92],
    postgresql17Compatible: true
  },
  {
    version: 98,
    filename: '098_central_ai_vertex_production_readiness.sql',
    purpose: 'Central Gemini / Vertex AI production readiness hardening: platform emergency shutdown, school AI activation caps, concurrency-safe quota reservation/settlement ledger, billing separation, and Forced RLS hardening',
    scope: 'central_shared_service',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: false,
    ownerDomain: 'central_ai_gateway',
    features: [],
    childCapabilities: [],
    centralServices: ['central_ai_gateway'],
    dependsOnVersions: [5, 79, 92],
    postgresql17Compatible: true
  },
  {
    version: 99,
    filename: '099_f0_sirat_scme_security_boundary.sql',
    purpose: 'F0/SIRAT and SCME security boundary integration: durable control-plane workload identity bindings and per-school commissioning state ledger prohibiting references to SCME dedicated database',
    scope: 'control_plane_governance',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'f0_scme_security_boundary',
    features: ['school_instance_iam'],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [5, 79, 92],
    postgresql17Compatible: true
  },
  {
    version: 100,
    filename: '100_csuid_and_teachers_suite_bridge.sql',
    purpose: 'Portable CSUID universal identity, school membership links, TRCN verification registry, 1:1 Teacher Suite ownership bridge & transfers, and F18 student lecture note publication tables with Forced RLS',
    scope: 'central_shared_service',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: false,
    ownerDomain: 'csuid_teachers_suite_bridge',
    features: ['school_instance_iam', 'lesson_planning_delivery'],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [5, 79, 92],
    postgresql17Compatible: true
  },
  {
    version: 101,
    filename: '101_f19_assignment_homework_management.sql',
    purpose: 'F19 curriculum-aware assignment & homework management tables with Forced RLS, isolated marking schemes, CMag WhatsApp delivery outbox, and immutable submission hashing',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'assignment_homework_management',
    features: ['question_bank_assessment', 'lesson_planning_delivery'],
    childCapabilities: [],
    centralServices: ['central_messaging'],
    dependsOnVersions: [5, 79, 92],
    postgresql17Compatible: true
  },
  {
    version: 102,
    filename: '102_asam_tdaa_staff_attendance.sql',
    purpose: 'Automated Staff Attendance Management (ASAM) & Twin-Device Attendance Assurance (TDAA): policy configs, multi-campus geofences, twin-device registry & pairings, signed event ledger, workstation sessions, exeats, and fraud signals',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'asam_tdaa_staff_attendance',
    features: ['cf_hr'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 31, 39, 79, 92],
    postgresql17Compatible: true
  },
  {
    version: 103,
    filename: '103_cmag_educational_content_distribution.sql',
    purpose: 'CMAG Educational Content Distribution (ECD): student/guardian destination registry, NDPA consent records, distribution batches, recipient jobs, hashed secure links, and revocation audit ledger with Forced RLS',
    scope: 'central_shared_service',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: false,
    ownerDomain: 'central_messaging',
    features: ['school_communications', 'parent_guardian_engagement'],
    childCapabilities: [],
    centralServices: ['central_messaging'],
    dependsOnVersions: [5, 79, 92],
    postgresql17Compatible: true
  },
  {
    version: 104,
    filename: '104_remediation_asam_outbox_trcn_and_teacher_school_association.sql',
    purpose: 'Control-plane teacher-school employment associations (FK to control_plane.csuid_identities) and TRCN verification evidence, plus shared-DB ASAM durable snapshots/nonces/outbox (superseded for standalone school DBs by Migration 114)',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: false,
    ownerDomain: 'asam_tdaa_staff_attendance',
    features: ['cf_hr'],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [5, 79, 92, 100, 102],
    postgresql17Compatible: true
  },
  {
    version: 105,
    filename: '105_durable_website_and_homepage_management.sql',
    purpose: 'Durable landing page & website management engine: website configurations, version records, approvals, audit logs, and media assets with Forced RLS and REVOKE ALL FROM PUBLIC',
    scope: 'central_shared_service',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'website_management',
    features: ['school_instance_iam'],
    childCapabilities: [],
    centralServices: ['central_custom_domain_whitelabel'],
    dependsOnVersions: [5, 79, 92],
    postgresql17Compatible: true
  },
  {
    version: 106,
    filename: '106_cs_iam_durable_governance_and_policy_store.sql',
    purpose: 'Universal CS-IAM durable governance & policy store: universal identities, domain links, identity policies, institutional custodies, revocation registry, and audit events restricted to verified control-plane context',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: false,
    ownerDomain: 'central_iam_governance',
    features: ['school_instance_iam'],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [5, 79, 92],
    postgresql17Compatible: true
  },
  {
    version: 107,
    filename: '107_school_admin_and_hr_production_readiness.sql',
    purpose: 'School Administration & HR production readiness: additive columns for school identity/branding/approvals and append-only production.staff_lifecycle_history with Forced RLS, prevent_tenant_column_change, and immutability trigger',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_administration_hr',
    features: ['school_administration', 'cf_hr'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 79, 92],
    postgresql17Compatible: true
  },
  {
    version: 108,
    filename: '108_asam_tdaa_device_onboarding_qr_commissioning_and_reconciliation.sql',
    purpose: 'ASAM/TDAA school-local automatic device onboarding, OTP references, explicit location consents, QR workstation commissioning transactions, and device reassignment ledger with Forced RLS and REVOKE ALL FROM PUBLIC',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'asam_tdaa_staff_attendance',
    features: ['cf_hr'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 79, 92, 102],
    postgresql17Compatible: true
  },
  {
    version: 109,
    filename: '109_school_payment_provider_runtime_and_feature_governance.sql',
    purpose: 'Durable PostgreSQL-backed SchoolPaymentRuntimeStore under school_finance.* (provisioning state, idempotency, locks, transaction verification snapshots, reconciliation checkpoints, append-only runtime audit) with Forced RLS on shared/central platform database',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_finance',
    features: ['school_finance'],
    childCapabilities: [],
    centralServices: ['central_payment_connectivity'],
    dependsOnVersions: [5, 10, 49, 79, 92],
    postgresql17Compatible: true
  },
  {
    version: 110,
    filename: '110_tenant_safe_domain_lifecycle_hardening.sql',
    purpose: 'Tenant-safe domain lifecycle persistence and schema hardening: additive columns on production.custom_domain_bindings, DB-level owner immutability trigger, idempotent DNS record & audit indexes, and custom_domain_job_checkpoints table (reconciled forward-only by Migration 119)',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: false,
    ownerDomain: 'domain_lifecycle_governance',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [48, 89],
    postgresql17Compatible: true
  },
  {
    version: 111,
    filename: '111_csiime_cloud_build_dispatch_metadata_and_atomic_transitions.sql',
    purpose: 'CS-IIME Stage 1 durable Cloud Build dispatch metadata columns (operation name, build ID, log URL, project, region, trigger, correlation, submission ambiguity) and supporting indexes on control_plane.cs_iime_github_workflow_runs',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: false,
    ownerDomain: 'csiime_governed_execution',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [59],
    postgresql17Compatible: true
  },
  {
    version: 112,
    filename: '112_central_ai_rls_and_application_hardening.sql',
    purpose: 'Central AI Gateway Forced RLS upgrade on request/usage/audit ledgers requiring verified tenant context kind, TEACHERS_SUITE CHECK constraint alignment, capability seeding, and REVOKE ALL FROM PUBLIC',
    scope: 'central_shared_service',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'central_ai_gateway',
    features: ['curriculum_intelligence', 'question_bank_assessment', 'lesson_planning_delivery', 'adaptive_learning_remedial'],
    childCapabilities: [],
    centralServices: ['central_ai_gateway'],
    dependsOnVersions: [17, 19, 43, 98],
    postgresql17Compatible: true
  },
  {
    version: 113,
    filename: '113_f20_school_finance_consolidation_and_suite_rbac.sql',
    purpose: 'F20 School Finance consolidation: authoritative GL source_reference_id deduplication index, Forced-RLS legacy F11-to-F20 migration audit ledger, student/guardian invoice & receipt indexes, and Management/Student/Guardian suite RBAC permissions',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_finance',
    features: ['school_finance'],
    childCapabilities: [],
    centralServices: ['central_payment_connectivity'],
    dependsOnVersions: [8, 20, 29, 45, 49, 109],
    postgresql17Compatible: true
  },
  {
    version: 114,
    filename: '114_asam_standalone_school_durable_persistence.sql',
    purpose: 'ASAM/TDAA standalone school-local durable persistence: idempotent creation of production.asam_durable_state_snapshots, production.asam_device_nonces, and production.asam_attendance_outbox_events with Forced RLS and REVOKE ALL FROM PUBLIC (zero control_plane dependencies)',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'asam_tdaa_staff_attendance',
    features: ['cf_hr'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 79, 92, 102],
    postgresql17Compatible: true
  },
  {
    version: 115,
    filename: '115_nerdc_production_execution_durable_tasks.sql',
    purpose: 'Durable PostgreSQL persistence for NERDC production execution tasks (Cloud Scheduler -> Cloud Tasks -> Worker leases, retries, dead-letter recovery) linked to Migration 091 central_curriculum tables with Forced RLS',
    scope: 'central_shared_service',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: false,
    ownerDomain: 'central_curriculum',
    features: [],
    childCapabilities: [],
    centralServices: ['central_curriculum'],
    dependsOnVersions: [79, 91, 92],
    postgresql17Compatible: true
  },
  {
    version: 116,
    filename: '116_trcn_dual_route_durable_completion.sql',
    purpose: 'Minimal additive completion of control_plane.teacher_trcn_verifications and control_plane.trcn_verification_evidence (public/partner/interim routes, idempotency, optimistic concurrency, reviewer metadata) plus Forced-RLS control_plane.trcn_webhook_events replay protection',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: false,
    ownerDomain: 'teachers_suite_trcn_verification',
    features: [],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [79, 92, 100, 104],
    postgresql17Compatible: true
  },
  {
    version: 117,
    filename: '117_f21_staff_payroll_management.sql',
    purpose: 'F21 Staff Salaries, Allowances & Payments Management: school_payroll schema with governance modes A/B/C, salary grades/history, allowances, statutory PAYE/pension deductions, immutable finalized payroll batches/lines, idempotent PSP payment instructions/reconciliations, employee payslips, F20 accounting outbox, Forced RLS, and SCHOOL_BURSAR/payroll.* RBAC seeds',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'staff_payroll_management',
    features: ['staff_payroll_management'],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [5, 8, 9, 52],
    postgresql17Compatible: true
  },
  {
    version: 118,
    filename: '118_csibpr_school_billing_payments_runtime.sql',
    purpose: 'Curriculum Server School Instance Billing & Payments Runtime (CSIBPR): school_finance.csibpr_* tables for F21.1 school service invoices, payment collection/disbursement/refund transactions, verified idempotent webhook events, provider/internal reconciliation entries, retryable F20 accounting outbox, and immutable audit trail with Forced RLS',
    scope: 'feature_specific',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'csibpr_school_billing_payments_runtime',
    features: [],
    childCapabilities: [],
    centralServices: ['central_payment_connectivity'],
    dependsOnVersions: [5, 10, 49, 109, 117],
    postgresql17Compatible: true
  },
  {
    version: 119,
    filename: '119_domain_lifecycle_schema_and_rls_reconciliation.sql',
    purpose: 'Forward-only reconciliation of Migration 089/110 domain lifecycle schema incompatibilities (separate DNS execution_state vs record_lifecycle_state, suspended_by_actor_id & placement_ref_id non-UUID compatibility) and verified Forced-RLS policy replacement on production.custom_domain_job_checkpoints',
    scope: 'control_plane_governance',
    databaseTarget: 'control_plane_central_db',
    baselineRequired: false,
    standaloneSchoolSafe: false,
    ownerDomain: 'domain_lifecycle_governance',
    features: [],
    childCapabilities: [],
    centralServices: [],
    dependsOnVersions: [48, 89, 92, 110],
    postgresql17Compatible: true
  },
  {
    version: 120,
    filename: '120_f0_ldpcm_unified_legal_privacy_and_consent.sql',
    purpose: 'F0-LDPCM Upgrade: Unified Legal Documentation, Data Privacy, User Agreements and Consent Management across Platform (control_plane.f0_legal_*) and Provisioned School Instances (production.school_legal_*) with Forced RLS, published-document immutability, and append-only acceptance/consent ledgers',
    scope: 'platform_foundation_baseline',
    databaseTarget: 'both_control_plane_and_school_db',
    baselineRequired: true,
    standaloneSchoolSafe: true,
    ownerDomain: 'f0_legal_privacy_and_consent',
    features: ['school_instance_iam'],
    childCapabilities: [],
    centralServices: ['central_iam'],
    dependsOnVersions: [5, 7, 10, 92],
    postgresql17Compatible: true
  },
  {
    version: 121,
    filename: '121_f20_school_legacy_data_migration_and_f11_finance_reconciliation.sql',
    purpose: 'F20 School Legacy Data Migration & Historical Records Onboarding Engine (SLDM-HROE): 11 Forced-RLS production.legacy_migration_* tables, immutable evidence/approval/link/audit triggers, 12 legacy_migration.* RBAC permission seeds, and non-destructive school_finance.f20_finance_code_retirement_audit restoring canonical F11 School Finance',
    scope: 'feature_specific',
    databaseTarget: 'school_tenant_db',
    baselineRequired: false,
    standaloneSchoolSafe: true,
    ownerDomain: 'school_legacy_data_migration',
    features: ['school_legacy_data_migration', 'school_finance'],
    childCapabilities: [],
    centralServices: ['central_ai_gateway', 'central_storage'],
    dependsOnVersions: [5, 7, 8, 9, 34, 92, 113],
    postgresql17Compatible: true
  }
];

const ENTRY_BY_VERSION = new Map<number, CanonicalMigrationEntry>(
  CANONICAL_MIGRATION_REGISTRY.map(entry => [entry.version, entry])
);

export function getCanonicalMigrationEntry(version: number): CanonicalMigrationEntry | undefined {
  return ENTRY_BY_VERSION.get(version);
}

/**
 * Baseline migrations required on every school environment regardless of optional suites.
 */
export const CANONICAL_BASELINE_MIGRATION_VERSIONS: readonly number[] = CANONICAL_MIGRATION_REGISTRY
  .filter(entry => entry.baselineRequired)
  .map(entry => entry.version)
  .sort((a, b) => a - b);

/**
 * Authoritative feature-specific migration lists derived solely from the
 * single Canonical Migration Registry.
 */
export function getCanonicalMigrationsForFeature(
  featureId: CanonicalFeatureOrFoundationId
): readonly number[] {
  return CANONICAL_MIGRATION_REGISTRY
    .filter(entry => entry.features.includes(featureId))
    .map(entry => entry.version)
    .sort((a, b) => a - b);
}

/**
 * Authoritative F15 Campus Logistics child-capability migration lists derived solely from
 * the single Canonical Migration Registry.
 */
export function getCanonicalMigrationsForChildCapability(
  capabilityId: CampusLogisticsCapabilityId
): readonly number[] {
  return CANONICAL_MIGRATION_REGISTRY
    .filter(entry => entry.childCapabilities.includes(capabilityId))
    .map(entry => entry.version)
    .sort((a, b) => a - b);
}

export function getCanonicalMigrationsForCentralService(
  serviceId: CanonicalCentralServiceId
): readonly number[] {
  return CANONICAL_MIGRATION_REGISTRY
    .filter(entry => entry.centralServices.includes(serviceId))
    .map(entry => entry.version)
    .sort((a, b) => a - b);
}

export interface BrokenStandaloneDependencyViolation {
  readonly migrationVersion: number;
  readonly excludedDependencyVersion: number;
}

export interface CanonicalMigrationClosure {
  readonly baselineMigrations: readonly number[];
  readonly featureSpecificMigrations: readonly number[];
  readonly transitiveDependencyMigrations: readonly number[];
  readonly orderedMigrations: readonly number[];
  readonly excludedControlPlaneOnlyMigrations: readonly number[];
  readonly brokenStandaloneDependencies: readonly BrokenStandaloneDependencyViolation[];
  readonly ownersByVersion: Readonly<Record<number, readonly string[]>>;
}

/**
 * Resolves the exact deduplicated, topologically/numerically ordered migration closure
 * for a requested set of canonical features + F15 child capabilities + deployment scope.
 * Never duplicates versions and excludes control-plane-only tables when targeting
 * an isolated standalone school database. Also verifies that no retained migration
 * depends on an excluded migration.
 */
export function resolveCanonicalMigrationClosure(input: {
  features: readonly CanonicalFeatureOrFoundationId[];
  childCapabilities?: readonly CampusLogisticsCapabilityId[];
  centralServices?: readonly CanonicalCentralServiceId[];
  standaloneSchoolDatabaseOnly?: boolean;
}): CanonicalMigrationClosure {
  const baselineSet = new Set<number>(CANONICAL_BASELINE_MIGRATION_VERSIONS);
  const directFeatureSet = new Set<number>();
  const owners = new Map<number, Set<string>>();

  const addOwner = (version: number, owner: string): void => {
    const set = owners.get(version) ?? new Set<string>();
    set.add(owner);
    owners.set(version, set);
  };

  for (const v of baselineSet) {
    addOwner(v, 'platform_foundation_baseline');
  }

  for (const featureId of input.features) {
    for (const v of getCanonicalMigrationsForFeature(featureId)) {
      directFeatureSet.add(v);
      addOwner(v, featureId);
    }
  }

  for (const childId of input.childCapabilities ?? []) {
    for (const v of getCanonicalMigrationsForChildCapability(childId)) {
      directFeatureSet.add(v);
      addOwner(v, `campus_logistics:${childId}`);
    }
  }

  for (const svcId of input.centralServices ?? []) {
    for (const v of getCanonicalMigrationsForCentralService(svcId)) {
      directFeatureSet.add(v);
      addOwner(v, `shared_service:${svcId}`);
    }
  }

  // Expand transitive migration dependencies deterministically
  const allNeeded = new Set<number>([...baselineSet, ...directFeatureSet]);
  const transitiveSet = new Set<number>();
  const queue = [...allNeeded];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const entry = ENTRY_BY_VERSION.get(current);
    if (!entry) continue;
    for (const dep of entry.dependsOnVersions) {
      if (!allNeeded.has(dep)) {
        allNeeded.add(dep);
        transitiveSet.add(dep);
        addOwner(dep, `dependency_of:${String(current).padStart(3, '0')}`);
        queue.push(dep);
      }
    }
  }

  const excludedControlPlaneOnly: number[] = [];
  const filtered: number[] = [];
  for (const version of [...allNeeded].sort((a, b) => a - b)) {
    const entry = ENTRY_BY_VERSION.get(version);
    if (input.standaloneSchoolDatabaseOnly && entry && !entry.standaloneSchoolSafe) {
      excludedControlPlaneOnly.push(version);
      continue;
    }
    filtered.push(version);
  }

  const excludedSet = new Set<number>(excludedControlPlaneOnly);
  const brokenStandaloneDependencies: BrokenStandaloneDependencyViolation[] = [];
  if (input.standaloneSchoolDatabaseOnly) {
    for (const version of filtered) {
      const entry = ENTRY_BY_VERSION.get(version);
      if (!entry) continue;
      for (const dep of entry.dependsOnVersions) {
        if (excludedSet.has(dep)) {
          brokenStandaloneDependencies.push({
            migrationVersion: version,
            excludedDependencyVersion: dep
          });
        }
      }
    }
  }

  const ownersRecord: Record<number, readonly string[]> = {};
  for (const version of filtered) {
    ownersRecord[version] = [...(owners.get(version) ?? [])].sort();
  }

  return {
    baselineMigrations: [...baselineSet].filter(v => filtered.includes(v)).sort((a, b) => a - b),
    featureSpecificMigrations: [...directFeatureSet]
      .filter(v => filtered.includes(v) && !baselineSet.has(v))
      .sort((a, b) => a - b),
    transitiveDependencyMigrations: [...transitiveSet]
      .filter(v => filtered.includes(v))
      .sort((a, b) => a - b),
    orderedMigrations: filtered,
    excludedControlPlaneOnlyMigrations: excludedControlPlaneOnly.sort((a, b) => a - b),
    brokenStandaloneDependencies,
    ownersByVersion: ownersRecord
  };
}
