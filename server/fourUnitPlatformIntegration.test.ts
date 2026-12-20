import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import test from 'node:test';
import type { DatabaseClient, DatabasePool } from './db/postgres';
import type { TenantSecurityContext } from '../src/services/tenantSecurityContext';
import { createVerifiedTenantPrincipal, type VerifiedTenantPrincipal } from './db/tenantContext';
import { createAuthorizedPrincipal, type AuthorizedPrincipal } from './authorization/authorizedPrincipal';
import { PERMISSIONS } from './authorization/permissions';
import { CustomerAuthAndOnboardingService, CustomerOnboardingError } from './onboarding/customerAuthAndOnboardingService';
import { DurableIiapeService } from './iiape/durableIiapeService';
import { CommercialEntitlementService, CommercialEntitlementError } from './onboarding/commercialEntitlementService';
import { FeatureProvisioningOrchestrator, ProvisioningOrchestrationError } from './features/provisioningOrchestrator';
import { CsTameToCsIimeCapacityHandoffService } from './cstame/capacityHandoffService';
import { StudentTranscriptService, StudentTranscriptError } from './students/studentTranscriptService';
import { SchoolAdministrationRepository, SchoolAdministrationError } from './db/schoolAdministrationRepository';
import { HrManagementService, HrManagementError } from './hr/hrManagementService';
import { InterSchoolTransferManager } from './interSchoolTransferManager';
import {
  PRODUCTION_CAPABILITIES,
  capabilityActivationProblems,
  evaluateProductionCapabilityGate
} from './capabilities/productionCapabilityRegistry';
import { InMemoryCsIimeLedgerStore, sha256Hex } from './csiime/ledgerRepository';
import { CsIimeAuthorizationGovernance } from './csiime/authorizationGovernance';
import { CsIimeProviderAdapterRegistry } from './csiime/providerAdapters';
import { CsIimeExecutionEngine } from './csiime/executionEngine';
import type {
  CsIimePlanStepSpec,
  CsIimeProviderAdapter,
  CsIimeProviderAdapterContext,
  CsIimeProviderOperationResult,
  CsIimeProviderRollbackResult,
  CsIimeVerificationEvidence
} from '../packages/shared-types/src/csiime';
import type { PiamVerificationAdapter, PiamVerificationRequest, PiamVerificationResult } from './piamVerificationAdapter';

process.env.CONTROL_PLANE_SECRET =
  process.env.CONTROL_PLANE_SECRET || 'four-unit-acceptance-test-secret-key-2026-32bytes!';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const SCHOOL_ID = '22222222-2222-4222-8222-222222222222';
const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const PLATFORM_ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const PRINCIPAL_USER_ID = '55555555-5555-4555-8555-555555555555';
const HR_USER_ID = '66666666-6666-4666-8666-666666666666';
const STUDENT_ID = '77777777-7777-4777-8777-777777777777';
const STUDENT_USER_ID = '77777777-7777-4777-8777-777777777778';
const GUARDIAN_ID = '88888888-8888-4888-8888-888888888881';
const GUARDIAN_USER_ID = '88888888-8888-4888-8888-888888888882';
const UNVERIFIED_GUARDIAN_USER_ID = '88888888-8888-4888-8888-888888888889';
const TEACHER_RESIGN_STAFF_ID = '99999999-9999-4999-8999-999999999991';
const TEACHER_RESIGN_USER_ID = '99999999-9999-4999-8999-999999999992';
const TEACHER_RETIRE_STAFF_ID = '99999999-9999-4999-8999-999999999993';
const TEACHER_RETIRE_USER_ID = '99999999-9999-4999-8999-999999999994';
const PRINCIPAL_STAFF_ID = '99999999-9999-4999-8999-999999999995';

function makePrincipal(userId: string, role: string, tenantId = TENANT_ID): VerifiedTenantPrincipal {
  const now = Math.floor(Date.now() / 1000);
  const context: TenantSecurityContext = {
    tenantId,
    appId: `CF-${tenantId}`,
    schoolName: 'Greenfield International Academy',
    subscriptionTier: 'enterprise',
    status: 'ACTIVE',
    databaseName: `db_${tenantId.replace(/-/g, '_')}`,
    storageNamespace: `/storage/tenants/${tenantId}`,
    issuer: 'CurriculumServer-ControlPlane',
    audience: tenantId,
    role: role as TenantSecurityContext['role'],
    email: `${role}@greenfield.edu.ng`,
    userId,
    sessionId: randomUUID(),
    applicationInstanceId: INSTANCE_ID,
    issuedAt: now,
    expiresAt: now + 3600,
    tokenSignature: 'a'.repeat(64),
    permissions: ['read', 'write']
  };
  return createVerifiedTenantPrincipal({
    valid: true,
    context
  });
}

function makeAuthorizedActor(
  userId: string,
  roles: string[],
  permissions: string[],
  tenantId = TENANT_ID
): AuthorizedPrincipal {
  const tenant = makePrincipal(userId, roles[0] || 'teacher', tenantId);
  return createAuthorizedPrincipal({
    tenant,
    userId,
    sessionId: tenant.sessionId || randomUUID(),
    grants: (roles.length > 0 ? roles : ['teacher']).map(roleCode => ({
      roleCode,
      permissions,
      scopes: []
    }))
  });
}

/**
 * In-memory PostgreSQL table store covering Migration 086 + core tables for deterministic
 * automated E2E acceptance verification without mutating live databases or external clouds.
 */
class FourUnitInMemoryDb {
  customers: Record<string, unknown>[] = [];
  onboardingApps: Record<string, unknown>[] = [];
  iiapeProfiles: Record<string, unknown>[] = [];
  iiapeVersions: Record<string, unknown>[] = [];
  entitlements: Record<string, unknown>[] = [];
  provisioningRuns: Record<string, unknown>[] = [];
  capacityRecommendations: Record<string, unknown>[] = [];
  transcriptRequests: Record<string, unknown>[] = [];
  separationApps: Record<string, unknown>[] = [];
  separationRecords: Record<string, unknown>[] = [];
  employmentHistory: Record<string, unknown>[] = [];
  hrAuditLogs: Record<string, unknown>[] = [];
  auditEvents: Record<string, unknown>[] = [];
  schools: Record<string, unknown>[] = [
    { id: SCHOOL_ID, tenant_id: TENANT_ID, name: 'Greenfield International Academy' }
  ];
  applicationInstances: Record<string, unknown>[] = [
    { id: INSTANCE_ID, tenant_id: TENANT_ID, school_id: SCHOOL_ID, status: 'active' }
  ];
  students: Record<string, unknown>[] = [
    {
      id: STUDENT_ID,
      tenant_id: TENANT_ID,
      school_id: SCHOOL_ID,
      user_id: STUDENT_USER_ID,
      admission_number: 'GF/2026/0001',
      first_name: 'Adaeze',
      last_name: 'Okafor',
      lifecycle_status: 'active',
      academic_history_summary: { termsCompleted: 5, gpa: 3.92 }
    }
  ];
  guardians: Record<string, unknown>[] = [
    {
      id: GUARDIAN_ID,
      tenant_id: TENANT_ID,
      school_id: SCHOOL_ID,
      user_id: GUARDIAN_USER_ID,
      status: 'active',
      verification_status: 'verified'
    }
  ];
  studentGuardians: Record<string, unknown>[] = [
    {
      tenant_id: TENANT_ID,
      school_id: SCHOOL_ID,
      guardian_id: GUARDIAN_ID,
      student_id: STUDENT_ID,
      consent_granted: true,
      consent_revoked_at: null
    }
  ];
  staff: Record<string, unknown>[] = [
    {
      id: TEACHER_RESIGN_STAFF_ID,
      tenant_id: TENANT_ID,
      school_id: SCHOOL_ID,
      user_id: TEACHER_RESIGN_USER_ID,
      first_name: 'Chidi',
      last_name: 'Nwosu',
      designation: 'Senior Physics Teacher',
      status: 'active',
      separation_date: null,
      separation_reason: null
    },
    {
      id: TEACHER_RETIRE_STAFF_ID,
      tenant_id: TENANT_ID,
      school_id: SCHOOL_ID,
      user_id: TEACHER_RETIRE_USER_ID,
      first_name: 'Grace',
      last_name: 'Balogun',
      designation: 'Head of Mathematics',
      status: 'active',
      separation_date: null,
      separation_reason: null
    },
    {
      id: PRINCIPAL_STAFF_ID,
      tenant_id: TENANT_ID,
      school_id: SCHOOL_ID,
      user_id: PRINCIPAL_USER_ID,
      first_name: 'Dr. Ibrahim',
      last_name: 'Musa',
      designation: 'Principal',
      status: 'active',
      separation_date: null,
      separation_reason: null
    }
  ];
  userSessions: Record<string, unknown>[] = [
    { id: randomUUID(), tenant_id: TENANT_ID, user_id: TEACHER_RESIGN_USER_ID, revoked_at: null },
    { id: randomUUID(), tenant_id: TENANT_ID, user_id: TEACHER_RESIGN_USER_ID, revoked_at: null },
    { id: randomUUID(), tenant_id: TENANT_ID, user_id: TEACHER_RETIRE_USER_ID, revoked_at: null }
  ];
  refreshTokens: Record<string, unknown>[] = [
    { id: randomUUID(), tenant_id: TENANT_ID, user_id: TEACHER_RESIGN_USER_ID, revoked_at: null },
    { id: randomUUID(), tenant_id: TENANT_ID, user_id: TEACHER_RETIRE_USER_ID, revoked_at: null }
  ];
  memberships: Record<string, unknown>[] = [
    { id: randomUUID(), tenant_id: TENANT_ID, user_id: TEACHER_RESIGN_USER_ID, status: 'active', revoked_at: null },
    { id: randomUUID(), tenant_id: TENANT_ID, user_id: TEACHER_RETIRE_USER_ID, status: 'active', revoked_at: null }
  ];

  createPool(): DatabasePool {
    const query = async <T extends Record<string, unknown> = Record<string, unknown>>(
      text: string,
      params: unknown[] = []
    ): Promise<{ rows: T[]; rowCount: number }> => {
      const sql = text.replace(/\s+/g, ' ').trim();

      if (/^(?:BEGIN|COMMIT|ROLLBACK|SELECT set_config|SET LOCAL)/i.test(sql)) {
        return { rows: [] as T[], rowCount: 0 };
      }

      // --- central_customer_identities ---
      if (
        sql.includes('FROM production.central_customer_identities WHERE email = $1') ||
        sql.includes('FROM production.central_customer_identities WHERE lower(email) = lower($1)')
      ) {
        const target = String(params[0] || '').toLowerCase();
        const rows = this.customers.filter(c => String(c.email || '').toLowerCase() === target);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('FROM production.central_customer_identities WHERE google_sub = $1')) {
        const rows = this.customers.filter(c => c.google_sub === params[0]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('INSERT INTO production.central_customer_identities')) {
        const now = new Date().toISOString();
        const isGoogle = sql.includes("'google_oidc'");
        const row = isGoogle
          ? {
              id: params[0],
              email: params[1],
              full_name: params[2],
              phone: null,
              organization_role: 'Institutional Representative',
              auth_provider: 'google_oidc',
              google_sub: params[3],
              password_hash: null,
              email_verified: true,
              status: 'active',
              last_login_at: now,
              created_at: now,
              updated_at: now
            }
          : {
              id: params[0],
              email: params[1],
              full_name: params[2],
              phone: params[3],
              organization_role: params[4],
              auth_provider: 'password',
              google_sub: null,
              password_hash: params[5],
              email_verified: false,
              status: 'active',
              last_login_at: now,
              created_at: now,
              updated_at: now
            };
        this.customers.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.central_customer_identities')) {
        const row = this.customers.find(c => c.id === params[0]);
        if (row) {
          row.last_login_at = new Date().toISOString();
          if (params[1] && sql.includes('google_sub')) row.google_sub = params[1];
          if (sql.includes('email_verified = true')) row.email_verified = true;
          return { rows: [row as unknown as T], rowCount: 1 };
        }
        return { rows: [] as T[], rowCount: 0 };
      }

      // --- customer_onboarding_applications ---
      if (sql.includes('INSERT INTO production.customer_onboarding_applications')) {
        const now = new Date().toISOString();
        const row = {
          id: params[0],
          customer_id: params[1],
          tenant_id: null,
          application_instance_id: null,
          institution_name: params[2],
          institution_slug: params[3],
          school_type: params[4],
          country: params[5],
          state_province: params[6],
          city: params[7],
          official_email: params[8],
          official_phone: params[9],
          representative_name: params[10],
          representative_email: params[11],
          representative_role: params[12],
          application_family: params[13],
          selected_suites: Array.isArray(params[14]) ? params[14] : [],
          selected_features: Array.isArray(params[15]) ? params[15] : [],
          selected_child_capabilities: Array.isArray(params[16]) ? params[16] : [],
          canonical_composition_json: JSON.parse(String(params[17])),
          composition_hash: params[18],
          architecture_preferences_json: JSON.parse(String(params[19])),
          verification_case_id: null,
          verification_status: 'not_started',
          representative_kyc_grace_until: null,
          iiape_profile_id: null,
          iiape_profile_version: null,
          commercial_entitlement_id: null,
          provisioning_run_id: null,
          activation_status: 'pending_verification',
          current_step: params[20],
          draft_payload_json: JSON.parse(String(params[21])),
          created_at: now,
          updated_at: now
        };
        this.onboardingApps.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_onboarding_applications') && sql.includes('verification_case_id = $2')) {
        const row = this.onboardingApps.find(a => a.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.verification_case_id = params[1];
        row.verification_status = params[2];
        row.representative_kyc_grace_until = params[3];
        row.updated_at = new Date().toISOString();
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_onboarding_applications') && sql.includes('activation_status = CASE')) {
        const row = this.onboardingApps.find(a => a.id === params[0]);
        if (row && row.activation_status === 'registration_received') {
          row.activation_status = 'configuration_approved';
          row.updated_at = new Date().toISOString();
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('UPDATE production.customer_onboarding_applications') && sql.includes('activation_status = $2')) {
        const row = this.onboardingApps.find(a => a.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.activation_status = params[1];
        if (params[2]) row.provisioning_run_id = params[2];
        if (params[3]) row.tenant_id = params[3];
        if (params[4]) row.application_instance_id = params[4];
        row.updated_at = new Date().toISOString();
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_onboarding_applications') && sql.includes('iiape_profile_id = $2')) {
        const row = this.onboardingApps.find(a => a.id === params[0]);
        if (row) {
          row.iiape_profile_id = params[1];
          if (params[2] !== undefined) row.iiape_profile_version = params[2];
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('UPDATE production.customer_onboarding_applications') && sql.includes('commercial_entitlement_id = $2')) {
        const row = this.onboardingApps.find(a => a.id === params[0]);
        if (row) {
          row.commercial_entitlement_id = params[1];
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('UPDATE production.customer_onboarding_applications') && sql.includes('institution_name = $2')) {
        const row = this.onboardingApps.find(a => a.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.institution_name = params[1];
        row.institution_slug = params[2];
        row.school_type = params[3];
        row.country = params[4];
        row.state_province = params[5];
        row.city = params[6];
        row.official_email = params[7];
        row.official_phone = params[8];
        row.representative_name = params[9];
        row.representative_email = params[10];
        row.representative_role = params[11];
        row.application_family = params[12];
        row.selected_suites = Array.isArray(params[13]) ? params[13] : [];
        row.selected_features = Array.isArray(params[14]) ? params[14] : [];
        row.selected_child_capabilities = Array.isArray(params[15]) ? params[15] : [];
        row.canonical_composition_json = JSON.parse(String(params[16]));
        row.composition_hash = params[17];
        row.architecture_preferences_json = JSON.parse(String(params[18]));
        row.current_step = params[19];
        row.draft_payload_json = JSON.parse(String(params[20]));
        row.updated_at = new Date().toISOString();
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('FROM production.customer_onboarding_applications WHERE id = $1 AND customer_id = $2')) {
        const rows = this.onboardingApps.filter(a => a.id === params[0] && a.customer_id === params[1]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('FROM production.customer_onboarding_applications WHERE id = $1')) {
        const rows = this.onboardingApps.filter(a => a.id === params[0]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('FROM production.customer_onboarding_applications WHERE customer_id = $1')) {
        const rows = this.onboardingApps.filter(a => a.customer_id === params[0]);
        return { rows: rows as T[], rowCount: rows.length };
      }

      // --- iiape_architecture_profiles & versions ---
      if (sql.includes('INSERT INTO production.iiape_architecture_profiles')) {
        const now = new Date().toISOString();
        const row = {
          id: params[0],
          onboarding_application_id: params[1],
          tenant_id: null,
          customer_id: params[2],
          institution_name: params[3],
          instance_type: params[4],
          application_family: params[5],
          current_version: 1,
          lifecycle_state: 'system_recommended',
          deployment_target: params[6],
          database_provider: params[7],
          database_isolation_model: params[8],
          connection_budget: params[9],
          composition_hash: params[10],
          profile_snapshot_json: JSON.parse(String(params[11])),
          approved_by: null,
          approved_at: null,
          provisioned_at: null,
          created_at: now,
          updated_at: now
        };
        this.iiapeProfiles.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO production.iiape_profile_versions')) {
        const isInitial = sql.includes("'system_recommended'");
        const row = isInitial
          ? {
              id: randomUUID(),
              profile_id: params[0],
              version_number: 1,
              lifecycle_state: 'system_recommended',
              database_provider: params[1],
              database_isolation_model: params[2],
              composition_hash: params[3],
              profile_snapshot_json: JSON.parse(String(params[4])),
              change_reason: params[5],
              actor_identity: params[6],
              created_at: new Date().toISOString()
            }
          : {
              id: randomUUID(),
              profile_id: params[0],
              version_number: params[1],
              lifecycle_state: sql.includes("'revised'") ? 'revised' : sql.includes("'admin_approved'") ? 'admin_approved' : 'customer_requested',
              database_provider: params[2],
              database_isolation_model: params[3],
              composition_hash: params[4],
              profile_snapshot_json: JSON.parse(String(params[5])),
              change_reason: params[6],
              actor_identity: params[7],
              created_at: new Date().toISOString()
            };
        this.iiapeVersions.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('FROM production.iiape_architecture_profiles WHERE id = $1')) {
        const rows = this.iiapeProfiles.filter(p => p.id === params[0]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('UPDATE production.iiape_architecture_profiles') && sql.includes("lifecycle_state = 'customer_requested'")) {
        const row = this.iiapeProfiles.find(p => p.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.lifecycle_state = 'customer_requested';
        row.updated_at = new Date().toISOString();
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.iiape_architecture_profiles') && sql.includes("lifecycle_state = 'admin_approved'")) {
        const row = this.iiapeProfiles.find(p => p.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.lifecycle_state = 'admin_approved';
        row.approved_by = params[1];
        row.approved_at = new Date().toISOString();
        row.updated_at = new Date().toISOString();
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.iiape_architecture_profiles') && sql.includes("lifecycle_state = 'revised'")) {
        const row = this.iiapeProfiles.find(p => p.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.current_version = params[1];
        row.lifecycle_state = 'revised';
        row.deployment_target = params[2];
        row.database_provider = params[3];
        row.database_isolation_model = params[4];
        row.connection_budget = params[5];
        row.composition_hash = params[6];
        row.profile_snapshot_json = JSON.parse(String(params[7]));
        row.approved_by = null;
        row.approved_at = null;
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.iiape_architecture_profiles') && sql.includes("lifecycle_state = 'provisioned'")) {
        const row = this.iiapeProfiles.find(p => p.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.lifecycle_state = 'provisioned';
        row.tenant_id = params[1] ?? row.tenant_id;
        row.provisioned_at = new Date().toISOString();
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_onboarding_applications') && sql.includes('iiape_profile_version = $2')) {
        const row = this.onboardingApps.find(a => a.id === params[0]);
        if (row) {
          row.iiape_profile_version = params[1];
          row.composition_hash = params[2];
          row.canonical_composition_json = JSON.parse(String(params[3]));
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }

      // --- customer_commercial_entitlements ---
      if (sql.includes('INSERT INTO production.customer_commercial_entitlements')) {
        const now = new Date().toISOString();
        const row = {
          id: params[0],
          onboarding_application_id: params[1],
          customer_id: params[2],
          tenant_id: null,
          iiape_profile_id: params[3],
          iiape_profile_version: params[4],
          composition_hash: params[5],
          price_book_version_code: params[6],
          currency: params[7],
          billing_period: params[8],
          setup_amount_minor: params[9],
          recurring_amount_minor: params[10],
          tax_amount_minor: params[11],
          discount_amount_minor: params[12],
          total_due_minor: params[13],
          proposal_json: JSON.parse(String(params[14])),
          agreement_status: 'proposed',
          agreement_accepted_at: null,
          agreement_accepted_by: null,
          payment_mode: params[15],
          invoice_reference: params[16],
          settlement_status: 'unpaid',
          payment_provider: null,
          payment_reference: null,
          settlement_verified_at: null,
          settlement_expires_at: null,
          zero_payment_authorized_by: null,
          zero_payment_reason: null,
          entitlement_status: 'pending',
          created_at: now,
          updated_at: now
        };
        this.entitlements.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('FROM production.customer_commercial_entitlements e JOIN production.customer_onboarding_applications a') && sql.includes('JOIN production.iiape_architecture_profiles p')) {
        const e = this.entitlements.find(x => x.id === params[0]);
        if (!e) return { rows: [] as T[], rowCount: 0 };
        const a = this.onboardingApps.find(x => x.id === e.onboarding_application_id);
        const p = this.iiapeProfiles.find(x => x.id === e.iiape_profile_id);
        return {
          rows: [
            {
              ...e,
              verification_status: a?.verification_status ?? 'not_started',
              app_composition_hash: a?.composition_hash ?? null,
              profile_current_version: p?.current_version ?? 1,
              profile_lifecycle_state: p?.lifecycle_state ?? 'draft',
              profile_composition_hash: p?.composition_hash ?? null
            } as unknown as T
          ],
          rowCount: 1
        };
      }
      if (sql.includes('FROM production.customer_commercial_entitlements e JOIN production.customer_onboarding_applications a')) {
        const e = this.entitlements.find(x => x.id === params[0]);
        if (!e) return { rows: [] as T[], rowCount: 0 };
        const a = this.onboardingApps.find(x => x.id === e.onboarding_application_id);
        return {
          rows: [{ ...e, official_email: a?.official_email ?? '', official_phone: a?.official_phone ?? null } as unknown as T],
          rowCount: 1
        };
      }
      if (sql.includes('FROM production.customer_commercial_entitlements') && sql.includes('WHERE payment_reference = $1 AND id <> $2')) {
        const rows = this.entitlements.filter(e => e.payment_reference === params[0] && e.id !== params[1]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('FROM production.customer_commercial_entitlements WHERE id = $1')) {
        const rows = this.entitlements.filter(e => e.id === params[0]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes("agreement_status = 'superseded'")) {
        this.entitlements
          .filter(e =>
            sql.includes('onboarding_application_id = $1')
              ? e.onboarding_application_id === params[0] && e.agreement_status === 'proposed'
              : e.iiape_profile_id === params[0] && Number(e.iiape_profile_version) < Number(params[1]) && e.entitlement_status !== 'revoked'
          )
          .forEach(e => {
            e.agreement_status = 'superseded';
            e.entitlement_status = 'superseded';
          });
        return { rows: [] as T[], rowCount: 0 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes("agreement_status = 'accepted'")) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.agreement_status = 'accepted';
        row.agreement_accepted_by = params[1];
        row.agreement_accepted_at = new Date().toISOString();
        if (params[2]) row.invoice_reference = params[2];
        if (params[3]) row.proposal_json = JSON.parse(String(params[3]));
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes("settlement_status = 'verified'")) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.payment_reference = params[1];
        row.payment_provider = params[2];
        row.settlement_status = 'verified';
        row.settlement_verified_at = new Date().toISOString();
        row.settlement_expires_at = params[3] ? new Date(String(params[3])).toISOString() : null;
        row.entitlement_status = 'active';
        if (params[4]) row.proposal_json = JSON.parse(String(params[4]));
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes("settlement_status = 'pending'")) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (row) {
          row.payment_reference = params[1];
          row.payment_provider = params[2];
          row.settlement_status = 'pending';
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes('settlement_status = $4')) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (row) {
          row.payment_reference = params[1];
          row.payment_provider = params[2];
          row.settlement_status = params[3];
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes("settlement_status = 'zero_payment_authorized'")) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.payment_mode = 'authorized_zero_payment';
        row.settlement_status = 'zero_payment_authorized';
        row.settlement_verified_at = new Date().toISOString();
        row.zero_payment_authorized_by = params[1];
        row.zero_payment_reason = params[2];
        if (params[3]) row.settlement_expires_at = new Date(String(params[3])).toISOString();
        row.entitlement_status = 'active';
        if (params[4]) row.proposal_json = JSON.parse(String(params[4]));
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes('bound_provisioning_run_id = NULL')) {
        const row = this.entitlements.find(e => e.id === params[0] && e.bound_provisioning_run_id === params[1]);
        if (row) row.bound_provisioning_run_id = null;
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('UPDATE production.customer_commercial_entitlements') && sql.includes('bound_provisioning_run_id = $2')) {
        const row = this.entitlements.find(e => e.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.bound_provisioning_run_id = params[1];
        return { rows: [row as unknown as T], rowCount: 1 };
      }

      // --- feature_provisioning_runs ---
      if (sql.includes('FROM production.feature_provisioning_runs WHERE tenant_id = $1 AND idempotency_key = $2')) {
        const rows = this.provisioningRuns.filter(r => r.tenant_id === params[0] && r.idempotency_key === params[1]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('INSERT INTO production.feature_provisioning_runs')) {
        const existing = this.provisioningRuns.find(r => r.tenant_id === params[0] && r.idempotency_key === params[4]);
        if (existing) {
          existing.lifecycle_state = params[6];
          existing.failure_reason = params[9];
          existing.verification_checks_json = JSON.parse(String(params[18]));
          existing.retry_count = (Number(existing.retry_count) || 0) + 1;
          return { rows: [existing as T], rowCount: 1 };
        }
        const row = {
          tenant_id: params[0],
          id: params[1],
          application_instance_id: params[2],
          school_id: params[3],
          idempotency_key: params[4],
          requested_features: params[5],
          lifecycle_state: params[6],
          requires_human_approval: params[7],
          approval_status: params[8],
          failure_reason: params[9],
          onboarding_application_id: params[10],
          iiape_profile_id: params[11],
          iiape_profile_version: params[12],
          commercial_entitlement_id: params[13],
          payment_reference: params[14],
          database_provider: params[15],
          database_isolation_model: params[16],
          canonical_composition_json: JSON.parse(String(params[17])),
          verification_checks_json: JSON.parse(String(params[18])),
          retry_count: 0,
          created_by: params[19]
        };
        this.provisioningRuns.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.feature_provisioning_runs')) {
        const row = this.provisioningRuns.find(r => r.tenant_id === params[0] && r.id === params[1]);
        if (row) {
          row.lifecycle_state = params[2];
          row.failure_reason = params[3];
          row.verification_checks_json = JSON.parse(String(params[4]));
          row.retry_count = (Number(row.retry_count) || 0) + 1;
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }

      // --- cstame_capacity_recommendations ---
      if (sql.includes('INSERT INTO production.cstame_capacity_recommendations')) {
        const now = new Date().toISOString();
        const row = {
          id: params[0],
          platform_id: params[1],
          tenant_id: params[2],
          application_instance_id: params[3],
          service_id: params[4],
          capability_id: params[5],
          recommendation_type: params[6],
          severity: params[7],
          rationale: params[8],
          observed_metrics_json: JSON.parse(String(params[9])),
          recommended_action_json: JSON.parse(String(params[10])),
          handoff_status: 'pending_csiime_review',
          csiime_plan_id: null,
          reviewed_by: null,
          reviewed_at: null,
          created_at: now,
          updated_at: now
        };
        this.capacityRecommendations.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.cstame_capacity_recommendations')) {
        const row = this.capacityRecommendations.find(r => r.id === params[0]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.handoff_status = params[1];
        row.csiime_plan_id = params[2] ?? row.csiime_plan_id;
        row.reviewed_by = params[3];
        row.reviewed_at = new Date().toISOString();
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('FROM production.cstame_capacity_recommendations')) {
        return { rows: this.capacityRecommendations as T[], rowCount: this.capacityRecommendations.length };
      }

      // --- students, guardians, student_transcript_requests ---
      if (sql.includes('FROM production.students WHERE tenant_id = $1 AND school_id = $2 AND id = $3')) {
        const rows = this.students.filter(s => s.tenant_id === params[0] && s.school_id === params[1] && s.id === params[2]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('FROM production.guardians g JOIN production.student_guardians sg')) {
        const g = this.guardians.find(
          x =>
            x.tenant_id === params[0] &&
            x.school_id === params[1] &&
            x.user_id === params[2] &&
            x.status === 'active' &&
            x.verification_status === 'verified'
        );
        const link = g
          ? this.studentGuardians.find(
              sg => sg.guardian_id === g.id && sg.student_id === params[3] && sg.consent_granted && !sg.consent_revoked_at
            )
          : null;
        return { rows: link && g ? ([{ guardian_id: g.id }] as unknown as T[]) : ([] as T[]), rowCount: link ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO production.student_transcript_requests')) {
        const now = new Date().toISOString();
        const row = {
          id: params[0],
          tenant_id: params[1],
          school_id: params[2],
          application_instance_id: params[3],
          student_id: params[4],
          applicant_user_id: params[5],
          applicant_type: params[6],
          guardian_id: params[7],
          guardian_relationship_verified: params[8],
          student_identity_verified: params[9],
          reason: params[10],
          delivery_format: params[11],
          status: 'submitted',
          reviewed_by_user_id: null,
          reviewed_at: null,
          review_notes: null,
          principal_decided_by_user_id: null,
          principal_decided_at: null,
          principal_decision_notes: null,
          transcript_document_number: null,
          transcript_payload_json: null,
          transcript_sha256: null,
          generated_at: null,
          download_count: 0,
          last_downloaded_at: null,
          created_at: now,
          updated_at: now
        };
        this.transcriptRequests.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.student_transcript_requests') && sql.includes("status = 'under_review'")) {
        const row = this.transcriptRequests.find(
          r => r.tenant_id === params[0] && r.school_id === params[1] && r.id === params[2] && r.status === 'submitted'
        );
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.status = 'under_review';
        row.reviewed_by_user_id = params[3];
        row.reviewed_at = new Date().toISOString();
        row.review_notes = params[4];
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('FROM production.student_transcript_requests r JOIN production.students s')) {
        const r = this.transcriptRequests.find(x => x.tenant_id === params[0] && x.school_id === params[1] && x.id === params[2]);
        if (!r) return { rows: [] as T[], rowCount: 0 };
        const s = this.students.find(x => x.id === r.student_id)!;
        const sch = this.schools.find(x => x.id === r.school_id)!;
        return {
          rows: [
            {
              ...r,
              admission_number: s.admission_number,
              first_name: s.first_name,
              last_name: s.last_name,
              lifecycle_status: s.lifecycle_status,
              academic_history_summary: s.academic_history_summary,
              school_name: sch.name
            } as unknown as T
          ],
          rowCount: 1
        };
      }
      if (sql.includes('UPDATE production.student_transcript_requests') && sql.includes("status = 'transcript_generated'")) {
        const row = this.transcriptRequests.find(r => r.tenant_id === params[0] && r.school_id === params[1] && r.id === params[2]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.status = 'transcript_generated';
        row.principal_decided_by_user_id = params[3];
        row.principal_decided_at = new Date().toISOString();
        row.principal_decision_notes = params[4];
        row.transcript_document_number = params[5];
        row.transcript_payload_json = JSON.parse(String(params[6]));
        row.transcript_sha256 = params[7];
        row.generated_at = new Date().toISOString();
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('FROM production.student_transcript_requests WHERE tenant_id = $1 AND school_id = $2 AND id = $3')) {
        const rows = this.transcriptRequests.filter(r => r.tenant_id === params[0] && r.school_id === params[1] && r.id === params[2]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('UPDATE production.student_transcript_requests SET download_count = download_count + 1')) {
        const row = this.transcriptRequests.find(r => r.tenant_id === params[0] && r.school_id === params[1] && r.id === params[2]);
        if (row) {
          row.download_count = (Number(row.download_count) || 0) + 1;
          row.last_downloaded_at = new Date().toISOString();
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }

      // --- HR separation applications (Unit 4.3) ---
      if (sql.includes('FROM production.application_instances ai JOIN production.schools s')) {
        const inst = this.applicationInstances.find(i => i.tenant_id === params[0] && i.id === params[1]);
        if (!inst) return { rows: [] as T[], rowCount: 0 };
        const sch = this.schools.find(s => s.tenant_id === params[0] && s.id === inst.school_id);
        return {
          rows: [{ school_id: inst.school_id, school_name: sch?.name ?? 'School' } as unknown as T],
          rowCount: 1
        };
      }
      if (sql.includes('FROM production.application_instances WHERE tenant_id = $1 AND id = $2')) {
        const rows = this.applicationInstances.filter(i => i.tenant_id === params[0] && i.id === params[1]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('FROM production.staff WHERE tenant_id = $1 AND school_id = $2 AND id = $3')) {
        const rows = this.staff.filter(s => s.tenant_id === params[0] && s.school_id === params[1] && s.id === params[2]);
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('INSERT INTO production.hr_separation_applications')) {
        const now = new Date().toISOString();
        const row = {
          id: params[0],
          tenant_id: params[1],
          school_id: params[2],
          application_instance_id: params[3],
          staff_id: params[4],
          submitted_by_user_id: params[5],
          separation_route: params[6],
          proposed_effective_date: params[7],
          reason: params[8],
          notice_period_days: params[9],
          clearance_checklist_json: {},
          handover_summary: params[10],
          benefits_settlement_notes: null,
          status: 'submitted',
          hr_processed_by_user_id: null,
          hr_processed_at: null,
          hr_processing_notes: null,
          principal_decided_by_user_id: null,
          principal_decided_at: null,
          principal_decision_notes: null,
          separation_record_id: null,
          access_revocation_scheduled_for: null,
          access_revoked_at: null,
          created_at: now,
          updated_at: now
        };
        this.separationApps.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.hr_separation_applications') && sql.includes('clearance_checklist_json = $4')) {
        const row = this.separationApps.find(
          a => a.tenant_id === params[0] && a.school_id === params[1] && a.application_instance_id === params[2] && a.id === params[9]
        );
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.clearance_checklist_json = JSON.parse(String(params[3]));
        row.handover_summary = params[4] ?? row.handover_summary;
        row.benefits_settlement_notes = params[5] ?? row.benefits_settlement_notes;
        row.hr_processed_by_user_id = params[6];
        row.hr_processed_at = new Date().toISOString();
        row.hr_processing_notes = params[7];
        row.status = params[8];
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('FROM production.hr_separation_applications WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 AND id = $4')) {
        const rows = this.separationApps.filter(
          a => a.tenant_id === params[0] && a.school_id === params[1] && a.application_instance_id === params[2] && a.id === params[3]
        );
        return { rows: rows as T[], rowCount: rows.length };
      }
      if (sql.includes('UPDATE production.staff SET status = $4')) {
        const row = this.staff.find(s => s.tenant_id === params[0] && s.school_id === params[1] && s.id === params[2]);
        if (row) {
          row.status = params[3];
          row.separation_date = params[4];
          row.separation_reason = params[5];
        }
        return { rows: row ? [row as T] : ([] as T[]), rowCount: row ? 1 : 0 };
      }
      if (sql.includes('UPDATE production.user_sessions')) {
        const matching = this.userSessions.filter(s => s.tenant_id === params[0] && s.user_id === params[1] && !s.revoked_at);
        matching.forEach(s => { s.revoked_at = new Date().toISOString(); });
        return { rows: [] as T[], rowCount: matching.length };
      }
      if (sql.includes('UPDATE production.session_refresh_tokens')) {
        const matching = this.refreshTokens.filter(s => s.tenant_id === params[0] && s.user_id === params[1] && !s.revoked_at);
        matching.forEach(s => { s.revoked_at = new Date().toISOString(); });
        return { rows: [] as T[], rowCount: matching.length };
      }
      if (sql.includes('UPDATE production.memberships')) {
        const matching = this.memberships.filter(m => m.tenant_id === params[0] && m.user_id === params[1] && !m.revoked_at);
        matching.forEach(m => {
          m.status = 'revoked';
          m.revoked_at = new Date().toISOString();
        });
        return { rows: [] as T[], rowCount: matching.length };
      }
      if (sql.includes('INSERT INTO production.hr_separation_records')) {
        const id = randomUUID();
        this.separationRecords.push({
          id,
          tenant_id: params[0],
          school_id: params[1],
          application_instance_id: params[2],
          staff_id: params[3],
          separation_type: params[4],
          effective_date: params[5],
          reason: params[6],
          access_revoked: params[7],
          approved_by: params[9]
        });
        return { rows: [{ id } as unknown as T], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO production.hr_employment_history')) {
        const id = randomUUID();
        const row = {
          id,
          tenant_id: params[0],
          school_id: params[1],
          application_instance_id: params[2],
          staff_id: params[3],
          event_type: params[4],
          effective_date: params[5],
          previous_state_json: JSON.parse(String(params[6])),
          new_state_json: JSON.parse(String(params[7])),
          reason: params[8],
          recorded_by: params[9],
          recorded_at: new Date().toISOString()
        };
        this.employmentHistory.push(row);
        return { rows: [row as unknown as T], rowCount: 1 };
      }
      if (sql.includes('UPDATE production.hr_separation_applications') && sql.includes("status = 'principal_approved'")) {
        const row = this.separationApps.find(a => a.tenant_id === params[0] && a.school_id === params[1] && a.id === params[2]);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        row.status = 'principal_approved';
        row.principal_decided_by_user_id = params[3];
        row.principal_decided_at = new Date().toISOString();
        row.principal_decision_notes = params[4];
        row.separation_record_id = params[5];
        row.access_revocation_scheduled_for = params[6];
        row.access_revoked_at = params[7] ? new Date().toISOString() : null;
        return { rows: [row as T], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO production.hr_audit_logs')) {
        this.hrAuditLogs.push({ action: params[5], target_id: params[7], details: params[8] });
        return { rows: [] as T[], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO production.audit_events')) {
        this.auditEvents.push({ tenant_id: params[0], actor: params[1], action: sql, details: params[2] });
        return { rows: [] as T[], rowCount: 1 };
      }

      throw new Error(`Unhandled SQL in FourUnitInMemoryDb: ${sql}`);
    };

    const client = {
      query,
      release: () => undefined
    } as unknown as DatabaseClient;

    return {
      query,
      connect: async () => client,
      end: async () => undefined,
      on: () => undefined
    } as unknown as DatabasePool;
  }
}

/**
 * Real CsIimeExecutionEngine wired with an in-memory ledger and an explicit verification-enforcing
 * provider adapter so orchestrator calls go through genuine CS-IIME planning, validation, approval,
 * execution, and independent verification — never simulation bypasses.
 */
async function buildTestCsIimeEngine(options?: { failStep?: boolean }): Promise<CsIimeExecutionEngine> {
  const ledger = new InMemoryCsIimeLedgerStore();
  const piamAdapter: PiamVerificationAdapter = {
    async verifyAndConsume(req: PiamVerificationRequest): Promise<PiamVerificationResult> {
      if (req.approvalId !== 'PIAM-APPR-2026-7788') {
        return { status: 'rejected', verifier: 'test-piam', reason: 'UNRECOGNIZED_APPROVAL_ID' };
      }
      return {
        status: 'verified',
        verifier: 'test-piam',
        approvalId: req.approvalId,
        contractHash: req.contractHash,
        tenantId: req.contract.tenantId,
        applicationInstanceId: req.contract.applicationInstanceId,
        operation: req.operation,
        targetProjectId: req.contract.customerProjectId ?? null,
        approverIdentity: 'security-officer@curriculumserver.com.ng',
        authenticationAssurance: 'mfa_verified',
        requesterApproverSeparated: true,
        consumed: true,
        evidenceReference: `piam://approvals/${req.approvalId}`,
        evidenceHash: sha256Hex({ approvalId: req.approvalId, contractHash: req.contractHash })
      };
    }
  };
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter });
  await governance.registerProjectAuthorization({
    projectId: 'curious-subject-477114-e4',
    projectNumber: '797788066041',
    ownershipScope: 'platform',
    approvedOperations: ['configure', 'create', 'update', 'verify'],
    approvedResourceTypes: ['cloud_run_service', 'cloud_sql_instance', 'storage_bucket'],
    billingConstraint: 'platform-budget-cap',
    approvedBy: 'platform-admin@curriculumserver.com.ng',
    expiresAt: new Date(Date.now() + 86_400_000 * 30).toISOString()
  });

  const gcpAdapter: CsIimeProviderAdapter = {
    providerId: 'gcp',
    adapterVersion: '1.0.0-four-unit-test',
    supportedResourceTypes: ['cloud_run_service', 'cloud_sql_instance', 'storage_bucket'] as const,
    async discover() {
      return [];
    },
    async validate() {
      return { valid: true, errors: [] };
    },
    async plan(step: CsIimePlanStepSpec) {
      return {
        action: 'create' as const,
        summary: `Plan ${step.stepKey}`,
        expectedConfigHash: sha256Hex(step.expectedConfiguration),
        rollbackSupported: step.rollbackSupported
      };
    },
    async execute(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext): Promise<CsIimeProviderOperationResult> {
      if (options?.failStep) {
        return {
          status: 'FAILED',
          providerOperationId: null,
          providerResourceId: null,
          outputReference: null,
          retryable: false,
          errorCode: 'GCP_TEST_FAILURE',
          errorMessage: 'Simulated GCP adapter error',
          metadata: {}
        };
      }
      return {
        status: 'PROVIDER_ACCEPTED',
        providerOperationId: `op-${context.executionId}-${step.stepKey}`,
        providerResourceId: step.resourceIdentifier,
        outputReference: `gcp://${context.projectId}/${step.resourceType}/${step.resourceIdentifier}`,
        retryable: false,
        metadata: { verifiedTarget: true }
      };
    },
    async verify(step: CsIimePlanStepSpec): Promise<CsIimeVerificationEvidence> {
      const verifiedAt = new Date().toISOString();
      const ok = !options?.failStep;
      return {
        verified: ok,
        verifier: '1.0.0-four-unit-test',
        verifiedAt,
        resourceIdentifier: step.resourceIdentifier,
        providerResourceId: ok ? step.resourceIdentifier : null,
        verificationLevel: ok ? 'independently_verified' : 'provider_observed',
        checks: [
          {
            check: 'independent_runtime_check',
            passed: ok,
            detail: ok ? `Verified ${step.resourceIdentifier}` : `Failed ${step.resourceIdentifier}`
          }
        ],
        observedConfigHash: ok ? sha256Hex(step.expectedConfiguration) : null,
        evidenceHash: sha256Hex({ stepKey: step.stepKey, ok, verifiedAt })
      };
    },
    async reconcile(step: CsIimePlanStepSpec) {
      const verifiedAt = new Date().toISOString();
      return {
        outcome: 'succeeded' as const,
        observedResource: null,
        verification: {
          verified: true,
          verifier: '1.0.0-four-unit-test',
          verifiedAt,
          resourceIdentifier: step.resourceIdentifier,
          providerResourceId: step.resourceIdentifier,
          verificationLevel: 'independently_verified' as const,
          checks: [{ check: 'reconcile_probe', passed: true, detail: 'Verified live state.' }],
          observedConfigHash: sha256Hex(step.expectedConfiguration),
          evidenceHash: sha256Hex({ reconcile: true, verifiedAt })
        },
        detail: 'Reconciled'
      };
    },
    async rollback(step: CsIimePlanStepSpec): Promise<CsIimeProviderRollbackResult> {
      return {
        supported: true,
        rolledBack: true,
        providerOperationId: `rb-${step.resourceIdentifier}`,
        status: 'ROLLED_BACK',
        detail: 'Rolled back.',
        forwardRecoveryProcedure: 'Re-run idempotent deployment.'
      };
    },
    async getOperationStatus(input: { providerOperationId: string }) {
      return { providerOperationId: input.providerOperationId, state: 'DONE' as const };
    }
  };

  return new CsIimeExecutionEngine(ledger, governance, new CsIimeProviderAdapterRegistry([gcpAdapter]));
}

// =========================================================================
// SCENARIO A: Shared School Deployment (21-step End-to-End Flow)
// =========================================================================
test('Scenario A: Shared school deployment completes full 21-step onboarding, IIAPE, Price Book, CS-IIME, Supabase/RLS, CS-TAME, SIRAT, and CMAG flow', async () => {
  const db = new FourUnitInMemoryDb();
  const pool = db.createPool();
  const cmagEvents: Array<{ eventType: string; emailProvider: string; smsWhatsappProvider: string }> = [];

  const authService = new CustomerAuthAndOnboardingService(pool, {
    notifier: {
      notify: async ev => {
        cmagEvents.push({
          eventType: ev.eventType,
          emailProvider: ev.emailProvider,
          smsWhatsappProvider: ev.smsWhatsappProvider
        });
      }
    }
  });

  // 1-2. Customer registers & signs in via Central IAM Customer Auth (distinct from super_admin & SIRAT)
  const regSession = await authService.registerCustomerAccount({
    email: 'director@greenfield.edu.ng',
    fullName: 'Mrs. Folake Adeyemi',
    password: 'StrongInstitutionalPassword#2026',
    phone: '+2348091112233',
    organizationRole: 'Board Director'
  });
  assert.equal(regSession.customer.email, 'director@greenfield.edu.ng');
  const verifiedCustomer = authService.verifyCustomerToken(regSession.accessToken);
  assert.equal(verifiedCustomer.customerId, regSession.customer.id);

  // 3. Save & resume customer onboarding application
  const draft = await authService.saveOnboardingApplication(regSession.customer.id, {
    institutionName: 'Greenfield International Academy',
    schoolType: 'secondary',
    country: 'Nigeria',
    stateProvince: 'Lagos',
    city: 'Lekki',
    officialEmail: 'info@greenfield.edu.ng',
    representativeName: 'Mrs. Folake Adeyemi',
    representativeEmail: 'director@greenfield.edu.ng',
    selectedSuites: ['administration', 'accounts_billing'],
    currentStep: 2,
    draftPayload: { stageNote: 'Saved before verification' }
  });
  const resumed = await authService.getOnboardingApplicationForCustomer(regSession.customer.id, draft.id);
  assert.equal(resumed.currentStep, 2);
  assert.equal(resumed.institutionName, 'Greenfield International Academy');

  // 4. Institutional verification approved with 6-month individual representative KYC grace period
  const verifiedApp = await authService.recordInstitutionalVerificationOutcome({
    applicationId: draft.id,
    verificationCaseId: 'ver-case-001',
    institutionApproved: true,
    representativeKycCompleted: false,
    actorIdentity: 'compliance@curriculumserver.com.ng'
  });
  assert.equal(verifiedApp.verificationStatus, 'approved_with_kyc_grace');
  assert.ok(verifiedApp.representativeKycGraceUntil, '6-calendar-month KYC grace deadline must be recorded');

  // 5-6. Durable IIAPE evaluation: Shared school MUST use Supabase PostgreSQL + Forced RLS, NEVER Cloud SQL or separate GCP project
  const iiapeService = new DurableIiapeService(pool);
  const evalResult = await iiapeService.evaluateAndCreateProfile({
    onboardingApplicationId: draft.id,
    customerId: regSession.customer.id,
    customerName: 'Greenfield International Academy',
    instanceType: 'full_school_management',
    applicationFamily: 'app_curriculum_flow',
    selectedSuites: ['administration', 'accounts_billing'],
    expectedStudents: 650,
    expectedFaculty: 45,
    expectedConcurrentUsers: 110,
    dataVolumeGb: 25,
    availabilitySla: '99.5',
    requiresDedicatedDatabase: false,
    requiresCustomDomain: false,
    securityTier: 'standard',
    budgetPreference: 'balanced',
    actorIdentity: 'director@greenfield.edu.ng'
  });
  assert.equal(evalResult.profile.deploymentTarget, 'shared_application_infrastructure');
  assert.equal(evalResult.profile.databaseProvider, 'supabase_postgresql');
  assert.equal(evalResult.profile.databaseIsolationModel, 'shared_database_rls');
  assert.equal(evalResult.profile.profileSnapshot.createProject, false);
  assert.ok(evalResult.composition.resolvedInstallOrder.includes('school_administration'));

  // 7. Customer requests & Platform Admin approves IIAPE profile
  await iiapeService.markCustomerRequested(evalResult.profile.id, regSession.customer.id);
  const approvedProfile = await iiapeService.approveProfile(
    evalResult.profile.id,
    'superadmin@curriculumserver.com.ng'
  );
  assert.equal(approvedProfile.lifecycleState, 'admin_approved');

  // 8-10. Published Authoritative Price Book proposal -> Customer accepts -> Server-verified payment
  const commercialService = new CommercialEntitlementService(pool, {
    notifier: {
      notify: async ev => {
        cmagEvents.push({
          eventType: ev.eventType,
          emailProvider: ev.emailProvider,
          smsWhatsappProvider: ev.smsWhatsappProvider
        });
      }
    }
  });
  const proposal = await commercialService.createCommercialProposal({
    onboardingApplicationId: draft.id,
    customerId: regSession.customer.id,
    iiapeProfileId: approvedProfile.id,
    iiapeProfileVersion: approvedProfile.currentVersion,
    priceBookVersionCode: 'PB-2026-Q4-PUB',
    priceBookPublished: true,
    currency: 'NGN',
    billingPeriod: 'annual',
    setupAmountMinor: 15000000,
    recurringAmountMinor: 120000000,
    taxAmountMinor: 10125000,
    discountAmountMinor: 0,
    termsSummary: 'Published Authoritative Price Book PB-2026-Q4-PUB Annual Subscription'
  });
  await commercialService.acceptCommercialAgreement(
    proposal.id,
    regSession.customer.id,
    'director@greenfield.edu.ng'
  );
  const paidEntitlement = await commercialService.verifyPaymentAndActivateEntitlement(
    {
      entitlementId: proposal.id,
      customerId: regSession.customer.id,
      provider: 'paystack',
      paymentReference: 'PSK-VERIFIED-2026-001'
    },
    {
      verifySettlement: async req => ({
        verified: true,
        status: 'verified',
        settledAmountMinor: req.expectedAmountMinor,
        currency: req.expectedCurrency
      })
    }
  );
  assert.equal(paidEntitlement.entitlementStatus, 'active');
  assert.equal(paidEntitlement.settlementStatus, 'verified');

  // 11-21. FeatureProvisioningOrchestrator coordinates CFIPRE, real CS-IIME, Supabase DB, Postgres migrations, RLS, Storage, Domain, CS-TAME 5-D, Health/SIRAT, CMAG
  const orchestrator = new FeatureProvisioningOrchestrator(pool, { NODE_ENV: 'staging' }, {
    csiimeEngine: await buildTestCsIimeEngine()
  });
  const platformAdmin = makePrincipal(PLATFORM_ADMIN_ID, 'super_admin');
  const stageOrder: string[] = [];

  const provResult = await orchestrator.executeCoordinatedSchoolProvisioning(platformAdmin, {
    idempotencyKey: 'shared-school-e2e-001',
    onboardingApplicationId: draft.id,
    customerId: regSession.customer.id,
    schoolId: SCHOOL_ID,
    applicationInstanceId: INSTANCE_ID,
    institutionalVerificationStatus: verifiedApp.verificationStatus,
    iiapeProfile: {
      id: approvedProfile.id,
      version: approvedProfile.currentVersion,
      lifecycleState: approvedProfile.lifecycleState,
      deploymentTarget: approvedProfile.deploymentTarget,
      databaseProvider: approvedProfile.databaseProvider,
      databaseIsolationModel: approvedProfile.databaseIsolationModel,
      createProject: Boolean(approvedProfile.profileSnapshot.createProject),
      compositionHash: approvedProfile.compositionHash,
      connectionBudget: approvedProfile.connectionBudget
    },
    commercialEntitlement: {
      id: paidEntitlement.id,
      customerId: paidEntitlement.customerId,
      onboardingApplicationId: paidEntitlement.onboardingApplicationId,
      iiapeProfileId: paidEntitlement.iiapeProfileId,
      iiapeProfileVersion: paidEntitlement.iiapeProfileVersion,
      compositionHash: paidEntitlement.compositionHash,
      agreementStatus: paidEntitlement.agreementStatus,
      settlementStatus: paidEntitlement.settlementStatus,
      entitlementStatus: paidEntitlement.entitlementStatus,
      paymentReference: paidEntitlement.paymentReference,
      zeroPaymentAuthorizedBy: paidEntitlement.zeroPaymentAuthorizedBy
    },
    requestedFeatures: evalResult.composition.resolvedInstallOrder,
    callbacks: {
      verifyCfipreReadiness: async () => {
        stageOrder.push('cfipre');
        return { ready: true };
      },
      provisionDatabaseResource: async spec => {
        stageOrder.push(`db_provision:${spec.databaseProvider}`);
        assert.equal(spec.databaseProvider, 'supabase_postgresql');
        return { provisioned: true, provider: spec.databaseProvider };
      },
      runPostgresMigrations: async () => {
        stageOrder.push('postgres_migrations');
        return { migrated: true, highestVersion: 86 };
      },
      verifyTenantIsolation: async () => {
        stageOrder.push('rls_isolation');
        return { isolated: true };
      },
      verifyCentralStorage: async () => {
        stageOrder.push('central_storage');
        return { ready: true };
      },
      verifyCustomDomain: async () => {
        stageOrder.push('custom_domain');
        return { status: 'verified' as const };
      },
      allocateCsTameQuotas: async spec => {
        stageOrder.push('cs_tame_5d');
        const key = `${spec.platformId}:${spec.tenantId}:${spec.applicationInstanceId}:${spec.serviceId}:${spec.capabilityId}`;
        return { allocated: true, enforcementKey: key };
      },
      verifySiratAndHealth: async () => {
        stageOrder.push('sirat_and_health');
        return { healthy: true, siratReady: true, adminInvitationAccepted: true };
      },
      sendCmagNotification: async ev => {
        stageOrder.push('cmag_notify');
        cmagEvents.push({
          eventType: ev.eventType,
          emailProvider: ev.emailProvider,
          smsWhatsappProvider: ev.smsWhatsappProvider
        });
      }
    }
  });

  assert.equal(provResult.lifecycleState, 'ACTIVATE');
  assert.equal(provResult.activationStatus, 'active');
  assert.equal(provResult.databaseProvider, 'supabase_postgresql');
  assert.ok(provResult.csTameEnforcementKey?.includes(`curriculum_server:${TENANT_ID}:${INSTANCE_ID}:`));
  assert.deepEqual(stageOrder, [
    'cfipre',
    'db_provision:supabase_postgresql',
    'postgres_migrations',
    'rls_isolation',
    'central_storage',
    'custom_domain',
    'cs_tame_5d',
    'sirat_and_health',
    'cmag_notify'
  ]);
  assert.ok(cmagEvents.some(e => e.emailProvider === 'resend' && e.smsWhatsappProvider === 'sendchamp'));

  // Auditable CS-TAME -> CS-IIME capacity recommendation contract
  const handoff = new CsTameToCsIimeCapacityHandoffService(pool);
  const rec = await handoff.emitCapacityRecommendation({
    tenantId: TENANT_ID,
    applicationInstanceId: INSTANCE_ID,
    serviceId: 'curriculum-flow-school',
    capabilityId: 'school.instance.runtime',
    recommendationType: 'expand_db_connection_budget',
    severity: 'high',
    rationale: 'Sustained >85% Supabase connection pool saturation during CBT exam window.',
    observedMetrics: { p95ConnectionUtilization: 0.89 },
    recommendedAction: { suggestedConnectionBudget: 40 }
  });
  assert.equal(rec.handoffStatus, 'pending_csiime_review');
  const reviewedRec = await handoff.reviewRecommendationInCsIime({
    recommendationId: rec.id,
    decision: 'planned_in_csiime',
    reviewerIdentity: 'superadmin@curriculumserver.com.ng',
    csiimePlanId: 'csiime-plan-9001'
  });
  assert.equal(reviewedRec.handoffStatus, 'planned_in_csiime');
  assert.equal(reviewedRec.csiimePlanId, 'csiime-plan-9001');
});

// =========================================================================
// SCENARIO B: Dedicated Cloud SQL Deployment
// =========================================================================
test('Scenario B: Dedicated Cloud SQL deployment enforces dedicated DB policy and mandatory PIAM approval', async () => {
  const db = new FourUnitInMemoryDb();
  const pool = db.createPool();
  const authService = new CustomerAuthAndOnboardingService(pool);
  const session = await authService.registerCustomerAccount({
    email: 'registrar@sovereigncollege.edu.ng',
    fullName: 'Prof. Kenneth Eze',
    password: 'DedicatedCollegePassword#2026'
  });
  const app = await authService.saveOnboardingApplication(session.customer.id, {
    institutionName: 'Sovereign Federal College',
    officialEmail: 'registrar@sovereigncollege.edu.ng',
    representativeName: 'Prof. Kenneth Eze',
    representativeEmail: 'registrar@sovereigncollege.edu.ng',
    selectedSuites: ['administration', 'assessment', 'accounts_billing']
  });
  const verifiedApp = await authService.recordInstitutionalVerificationOutcome({
    applicationId: app.id,
    verificationCaseId: 'ver-ded-001',
    institutionApproved: true,
    representativeKycCompleted: true,
    actorIdentity: 'compliance@curriculumserver.com.ng'
  });

  const iiape = new DurableIiapeService(pool);
  const evalRes = await iiape.evaluateAndCreateProfile({
    onboardingApplicationId: app.id,
    customerId: session.customer.id,
    customerName: 'Sovereign Federal College',
    instanceType: 'full_school_management',
    applicationFamily: 'app_curriculum_flow',
    selectedSuites: ['administration', 'assessment', 'accounts_billing'],
    expectedStudents: 4500,
    expectedFaculty: 260,
    expectedConcurrentUsers: 900,
    dataVolumeGb: 250,
    availabilitySla: '99.9',
    requiresDedicatedDatabase: true,
    requiresCustomDomain: true,
    securityTier: 'strict',
    budgetPreference: 'performance_unbounded',
    requestedDeploymentTarget: 'dedicated_cloud_run_service',
    actorIdentity: 'registrar@sovereigncollege.edu.ng'
  });
  assert.equal(evalRes.profile.databaseProvider, 'cloud_sql_postgresql');
  assert.equal(evalRes.profile.databaseIsolationModel, 'dedicated_cloud_sql_instance');
  await iiape.markCustomerRequested(evalRes.profile.id, session.customer.id);
  const approvedProfile = await iiape.approveProfile(evalRes.profile.id, 'superadmin@curriculumserver.com.ng');

  const commercial = new CommercialEntitlementService(pool);
  const proposal = await commercial.createCommercialProposal({
    onboardingApplicationId: app.id,
    customerId: session.customer.id,
    iiapeProfileId: approvedProfile.id,
    iiapeProfileVersion: approvedProfile.currentVersion,
    priceBookVersionCode: 'PB-2026-Q4-PUB',
    priceBookPublished: true,
    currency: 'NGN',
    billingPeriod: 'annual',
    setupAmountMinor: 50000000,
    recurringAmountMinor: 450000000,
    taxAmountMinor: 37500000,
    discountAmountMinor: 0,
    termsSummary: 'Dedicated Cloud SQL Enterprise Contract'
  });
  await commercial.acceptCommercialAgreement(proposal.id, session.customer.id, 'registrar@sovereigncollege.edu.ng');
  const authorizedZero = await commercial.authorizeZeroPaymentArrangement({
    entitlementId: proposal.id,
    authorizedByPlatformAdmin: 'superadmin@curriculumserver.com.ng',
    reason: 'Approved Government Pilot Grant Memorandum #GOV-2026-09'
  });
  assert.equal(authorizedZero.settlementStatus, 'zero_payment_authorized');

  const orchestrator = new FeatureProvisioningOrchestrator(pool, { NODE_ENV: 'staging' }, {
    csiimeEngine: await buildTestCsIimeEngine()
  });
  const platformAdmin = makePrincipal(PLATFORM_ADMIN_ID, 'super_admin');

  // Dedicated Cloud SQL without PIAM approval MUST fail closed
  await assert.rejects(
    () =>
      orchestrator.executeCoordinatedSchoolProvisioning(platformAdmin, {
        idempotencyKey: 'dedicated-missing-piam',
        onboardingApplicationId: app.id,
        customerId: session.customer.id,
        schoolId: SCHOOL_ID,
        applicationInstanceId: INSTANCE_ID,
        institutionalVerificationStatus: verifiedApp.verificationStatus,
        iiapeProfile: {
          id: approvedProfile.id,
          version: approvedProfile.currentVersion,
          lifecycleState: approvedProfile.lifecycleState,
          deploymentTarget: approvedProfile.deploymentTarget,
          databaseProvider: approvedProfile.databaseProvider,
          databaseIsolationModel: approvedProfile.databaseIsolationModel,
          createProject: Boolean(approvedProfile.profileSnapshot.createProject),
          compositionHash: approvedProfile.compositionHash,
          connectionBudget: approvedProfile.connectionBudget
        },
        commercialEntitlement: {
          id: authorizedZero.id,
          customerId: authorizedZero.customerId,
          onboardingApplicationId: authorizedZero.onboardingApplicationId,
          iiapeProfileId: authorizedZero.iiapeProfileId,
          iiapeProfileVersion: authorizedZero.iiapeProfileVersion,
          compositionHash: authorizedZero.compositionHash,
          agreementStatus: authorizedZero.agreementStatus,
          settlementStatus: authorizedZero.settlementStatus,
          entitlementStatus: authorizedZero.entitlementStatus,
          paymentReference: authorizedZero.paymentReference,
          zeroPaymentAuthorizedBy: authorizedZero.zeroPaymentAuthorizedBy
        },
        requestedFeatures: evalRes.composition.resolvedInstallOrder,
        callbacks: {
          verifyCfipreReadiness: async () => ({ ready: true }),
          provisionDatabaseResource: async () => ({ provisioned: true, provider: 'cloud_sql_postgresql' }),
          runPostgresMigrations: async () => ({ migrated: true, highestVersion: 86 }),
          verifyTenantIsolation: async () => ({ isolated: true }),
          verifyCentralStorage: async () => ({ ready: true }),
          verifyCustomDomain: async () => ({ status: 'verified' as const }),
          allocateCsTameQuotas: async () => ({ allocated: true, enforcementKey: 'k' }),
          verifySiratAndHealth: async () => ({ healthy: true, siratReady: true, adminInvitationAccepted: true })
        }
      }),
    (err: unknown) => err instanceof ProvisioningOrchestrationError && err.code === 'APPROVAL_REQUIRED'
  );

  // With valid PIAM approval & manual DNS pending, dedicated Cloud SQL provisions cleanly and stays ready_for_activation
  const dedResult = await orchestrator.executeCoordinatedSchoolProvisioning(platformAdmin, {
    idempotencyKey: 'dedicated-valid-piam',
    onboardingApplicationId: app.id,
    customerId: session.customer.id,
    schoolId: SCHOOL_ID,
    applicationInstanceId: INSTANCE_ID,
    institutionalVerificationStatus: verifiedApp.verificationStatus,
    piamApprovalId: 'PIAM-APPR-2026-7788',
    iiapeProfile: {
      id: approvedProfile.id,
      version: approvedProfile.currentVersion,
      lifecycleState: approvedProfile.lifecycleState,
      deploymentTarget: approvedProfile.deploymentTarget,
      databaseProvider: approvedProfile.databaseProvider,
      databaseIsolationModel: approvedProfile.databaseIsolationModel,
      createProject: Boolean(approvedProfile.profileSnapshot.createProject),
      compositionHash: approvedProfile.compositionHash,
      connectionBudget: approvedProfile.connectionBudget
    },
    commercialEntitlement: {
      id: authorizedZero.id,
      customerId: authorizedZero.customerId,
      onboardingApplicationId: authorizedZero.onboardingApplicationId,
      iiapeProfileId: authorizedZero.iiapeProfileId,
      iiapeProfileVersion: authorizedZero.iiapeProfileVersion,
      compositionHash: authorizedZero.compositionHash,
      agreementStatus: authorizedZero.agreementStatus,
      settlementStatus: authorizedZero.settlementStatus,
      entitlementStatus: authorizedZero.entitlementStatus,
      paymentReference: authorizedZero.paymentReference,
      zeroPaymentAuthorizedBy: authorizedZero.zeroPaymentAuthorizedBy
    },
    requestedFeatures: evalRes.composition.resolvedInstallOrder,
    callbacks: {
      verifyCfipreReadiness: async () => ({ ready: true }),
      verifyPiamApproval: async id => ({ valid: id === 'PIAM-APPR-2026-7788' }),
      provisionDatabaseResource: async spec => {
        assert.equal(spec.databaseProvider, 'cloud_sql_postgresql');
        assert.equal(spec.databaseIsolationModel, 'dedicated_cloud_sql_instance');
        return { provisioned: true, provider: spec.databaseProvider };
      },
      runPostgresMigrations: async () => ({ migrated: true, highestVersion: 86 }),
      verifyTenantIsolation: async () => ({ isolated: true }),
      verifyCentralStorage: async () => ({ ready: true }),
      verifyCustomDomain: async () => ({ status: 'pending_manual_dns' }),
      allocateCsTameQuotas: async () => ({
        allocated: true,
        enforcementKey: `curriculum_server:${TENANT_ID}:${INSTANCE_ID}:curriculum-flow-school:school.instance.runtime`
      }),
      verifySiratAndHealth: async () => ({ healthy: true, siratReady: true, adminInvitationAccepted: false })
    }
  });
  assert.equal(dedResult.lifecycleState, 'ACTIVATE');
  assert.equal(dedResult.databaseProvider, 'cloud_sql_postgresql');
  assert.equal(dedResult.activationStatus, 'ready_for_activation');
});

// =========================================================================
// SCENARIO C: Student Transcript Lifecycle & Zero Interschool Transfer
// =========================================================================
test('Scenario C: Student & verified guardian transcript workflows require Principal approval, preserve student lifecycle, and permanently reject interschool transfers', async () => {
  const db = new FourUnitInMemoryDb();
  const pool = db.createPool();
  const transcriptService = new StudentTranscriptService(pool);

  const studentPrincipal = makePrincipal(STUDENT_USER_ID, 'student');
  const studentActor = makeAuthorizedActor(STUDENT_USER_ID, ['student'], ['students.transcripts.apply']);
  const guardianPrincipal = makePrincipal(GUARDIAN_USER_ID, 'parent');
  const guardianActor = makeAuthorizedActor(GUARDIAN_USER_ID, ['parent'], ['students.transcripts.apply']);
  const unverifiedGuardianPrincipal = makePrincipal(UNVERIFIED_GUARDIAN_USER_ID, 'parent');
  const unverifiedGuardianActor = makeAuthorizedActor(UNVERIFIED_GUARDIAN_USER_ID, ['parent'], ['students.transcripts.apply']);
  const principalP = makePrincipal(PRINCIPAL_USER_ID, 'principal');
  const principalActor = makeAuthorizedActor(PRINCIPAL_USER_ID, ['principal'], ['students.transcripts.approve']);

  // 1. Authenticated student applies for own transcript
  const studentReq = await transcriptService.submitTranscriptApplication(
    studentPrincipal,
    studentActor,
    SCHOOL_ID,
    {
      studentId: STUDENT_ID,
      applicantType: 'student',
      reason: 'Applying for international scholarship mid-cycle'
    }
  );
  assert.equal(studentReq.status, 'submitted');

  // Cannot download before Principal approval
  await assert.rejects(
    () => transcriptService.downloadApprovedTranscript(studentPrincipal, studentActor, SCHOOL_ID, studentReq.id),
    (err: unknown) => err instanceof StudentTranscriptError && err.code === 'TRANSCRIPT_NOT_APPROVED'
  );

  // School reviews & Principal approves -> signed SHA-256 transcript generated
  await transcriptService.reviewTranscriptApplication(principalP, principalActor, SCHOOL_ID, studentReq.id, 'Records verified');
  const approvedStudentReq = await transcriptService.decideTranscriptByPrincipal(
    principalP,
    principalActor,
    SCHOOL_ID,
    studentReq.id,
    { decision: 'approved', notes: 'Approved for release' }
  );
  assert.equal(approvedStudentReq.status, 'transcript_generated');
  assert.ok(approvedStudentReq.transcriptSha256);

  // Authorized student downloads official transcript & student lifecycle stays ACTIVE
  const download1 = await transcriptService.downloadApprovedTranscript(studentPrincipal, studentActor, SCHOOL_ID, studentReq.id);
  assert.equal(download1.sha256, approvedStudentReq.transcriptSha256);
  assert.equal(db.students[0].lifecycle_status, 'active', 'Transcript generation must NOT close student lifecycle');

  // 2. Unverified guardian is strictly rejected
  await assert.rejects(
    () =>
      transcriptService.submitTranscriptApplication(
        unverifiedGuardianPrincipal,
        unverifiedGuardianActor,
        SCHOOL_ID,
        { studentId: STUDENT_ID, applicantType: 'parent_guardian', reason: 'Family relocation' }
      ),
    (err: unknown) => err instanceof StudentTranscriptError && err.code === 'GUARDIAN_AUTHORITY_UNVERIFIED'
  );

  // 3. Verified guardian applies -> parent CANNOT approve -> Principal approves -> parent downloads
  const guardianReq = await transcriptService.submitTranscriptApplication(
    guardianPrincipal,
    guardianActor,
    SCHOOL_ID,
    { studentId: STUDENT_ID, applicantType: 'parent_guardian', reason: 'Family relocation abroad' }
  );
  await assert.rejects(
    () =>
      transcriptService.decideTranscriptByPrincipal(guardianPrincipal, guardianActor, SCHOOL_ID, guardianReq.id, {
        decision: 'approved'
      }),
    (err: unknown) => err instanceof StudentTranscriptError && err.code === 'PRINCIPAL_APPROVAL_REQUIRED'
  );
  await transcriptService.decideTranscriptByPrincipal(principalP, principalActor, SCHOOL_ID, guardianReq.id, {
    decision: 'approved'
  });
  const guardianDownload = await transcriptService.downloadApprovedTranscript(
    guardianPrincipal,
    guardianActor,
    SCHOOL_ID,
    guardianReq.id
  );
  assert.ok(guardianDownload.request.transcriptDocumentNumber?.startsWith('TRN-'));

  // 4. Interschool student transfer is permanently unsupported
  assert.equal(InterSchoolTransferManager.RETIRED_PRODUCT_BOUNDARY, 'INTERSCHOOL_TRANSFER_NOT_SUPPORTED');
  const adminRepo = new SchoolAdministrationRepository(pool);
  await assert.rejects(
    () =>
      adminRepo.transitionStudent(principalActor, SCHOOL_ID, STUDENT_ID, {
        type: 'external_transfer',
        destination: 'Another School'
      }),
    (err: unknown) => err instanceof SchoolAdministrationError && err.code === 'INTERSCHOOL_TRANSFER_NOT_SUPPORTED'
  );
});

// =========================================================================
// SCENARIO D: Teacher Resignation (Route A) & Retirement (Route B)
// =========================================================================
test('Scenario D: Teacher resignation and retirement enforce due clearance, mandatory Principal approval, no self-approval, and effective-date access revocation', async () => {
  const db = new FourUnitInMemoryDb();
  const pool = db.createPool();
  const hrService = new HrManagementService({ pool });

  const hrPrincipal = makePrincipal(HR_USER_ID, 'hr_manager');
  const hrActor = makeAuthorizedActor(HR_USER_ID, ['hr_manager'], [PERMISSIONS.hrLifecycleManage]);
  const principalP = makePrincipal(PRINCIPAL_USER_ID, 'principal');
  const principalActor = makeAuthorizedActor(PRINCIPAL_USER_ID, ['principal'], [PERMISSIONS.hrLifecycleManage]);
  const resignTeacherP = makePrincipal(TEACHER_RESIGN_USER_ID, 'teacher');
  const resignTeacherActor = makeAuthorizedActor(TEACHER_RESIGN_USER_ID, ['teacher'], []);
  const retireTeacherP = makePrincipal(TEACHER_RETIRE_USER_ID, 'teacher');
  const retireTeacherActor = makeAuthorizedActor(TEACHER_RETIRE_USER_ID, ['teacher'], []);

  const today = new Date().toISOString().slice(0, 10);

  // --- Route A: Teacher Resignation ---
  const resignApp = await hrService.submitSeparationApplication(
    resignTeacherP,
    resignTeacherActor,
    INSTANCE_ID,
    {
      staffId: TEACHER_RESIGN_STAFF_ID,
      separationRoute: 'resignation',
      proposedEffectiveDate: today,
      reason: 'Relocating to pursue doctoral studies',
      noticePeriodDays: 30,
      handoverSummary: 'Submitted complete Physics lab inventory and markbooks'
    }
  );
  assert.equal(resignApp.status, 'submitted');

  // HR Officer CANNOT approve resignation
  await assert.rejects(
    () =>
      hrService.decideSeparationApplicationByPrincipal(hrPrincipal, hrActor, INSTANCE_ID, String(resignApp.id), {
        decision: 'approved'
      }),
    (err: unknown) => err instanceof HrManagementError && err.code === 'PRINCIPAL_APPROVAL_REQUIRED'
  );

  // Principal CANNOT approve before clearance processing is complete
  await assert.rejects(
    () =>
      hrService.decideSeparationApplicationByPrincipal(principalP, principalActor, INSTANCE_ID, String(resignApp.id), {
        decision: 'approved'
      }),
    (err: unknown) => err instanceof HrManagementError && err.code === 'CLEARANCE_PROCESSING_REQUIRED'
  );

  // Complete due clearance processing
  const clearedResign = await hrService.processSeparationClearance(
    hrPrincipal,
    hrActor,
    INSTANCE_ID,
    String(resignApp.id),
    {
      clearanceChecklist: {
        noticeVerified: true,
        handoverCompleted: true,
        assetClearanceCompleted: true,
        benefitsOrFinalPayReviewed: true,
        academicRecordsHandedOver: true
      },
      processingNotes: 'All clearance items verified by bursar and HOD.'
    }
  );
  assert.equal(clearedResign.status, 'clearance_completed');

  // Principal final approval executes resignation, updates status to departed, revokes sessions/refresh/membership
  const approvedResign = await hrService.decideSeparationApplicationByPrincipal(
    principalP,
    principalActor,
    INSTANCE_ID,
    String(resignApp.id),
    { decision: 'approved', decisionNotes: 'Approved with appreciation for service.' }
  );
  assert.equal(approvedResign.employeeStatus, 'departed');
  assert.equal(approvedResign.schoolSessionsRevoked, 2);
  assert.equal(approvedResign.schoolMembershipRevoked, true);
  assert.ok(approvedResign.separationId);

  // --- Route B: Teacher Retirement ---
  const retireApp = await hrService.submitSeparationApplication(
    retireTeacherP,
    retireTeacherActor,
    INSTANCE_ID,
    {
      staffId: TEACHER_RETIRE_STAFF_ID,
      separationRoute: 'retirement',
      proposedEffectiveDate: today,
      reason: 'Statutory retirement after 35 years of service',
      noticePeriodDays: 90,
      handoverSummary: 'Pension clearance dossier and class handover submitted'
    }
  );
  await hrService.processSeparationClearance(hrPrincipal, hrActor, INSTANCE_ID, String(retireApp.id), {
    clearanceChecklist: {
      noticeVerified: true,
      handoverCompleted: true,
      assetClearanceCompleted: true,
      benefitsOrFinalPayReviewed: true,
      academicRecordsHandedOver: true
    },
    benefitsSettlementNotes: 'Statutory retirement pension & gratuity verified.',
    processingNotes: 'Statutory retirement clearance & benefits verified.'
  });
  const approvedRetire = await hrService.decideSeparationApplicationByPrincipal(
    principalP,
    principalActor,
    INSTANCE_ID,
    String(retireApp.id),
    { decision: 'approved', decisionNotes: 'Retirement formally approved.' }
  );
  assert.equal(approvedRetire.employeeStatus, 'retired');
  assert.equal(approvedRetire.schoolSessionsRevoked, 1);
  assert.equal(approvedRetire.schoolMembershipRevoked, true);

  // Principal CANNOT self-approve their own resignation
  const selfApp = await hrService.submitSeparationApplication(principalP, principalActor, INSTANCE_ID, {
    staffId: PRINCIPAL_STAFF_ID,
    separationRoute: 'resignation',
    proposedEffectiveDate: today,
    reason: 'Personal transition'
  });
  await hrService.processSeparationClearance(hrPrincipal, hrActor, INSTANCE_ID, String(selfApp.id), {
    clearanceChecklist: {
      noticeVerified: true,
      handoverCompleted: true,
      assetClearanceCompleted: true,
      benefitsOrFinalPayReviewed: true,
      academicRecordsHandedOver: true
    },
    processingNotes: 'Cleared'
  });
  await assert.rejects(
    () =>
      hrService.decideSeparationApplicationByPrincipal(principalP, principalActor, INSTANCE_ID, String(selfApp.id), {
        decision: 'approved'
      }),
    (err: unknown) => err instanceof HrManagementError && err.code === 'SELF_APPROVAL_FORBIDDEN'
  );
});

// =========================================================================
// SCENARIO E: All 16 Failure & Recovery Cases + Capability Gate Verification
// =========================================================================
test('Scenario E: All 16 failure and recovery conditions fail closed without falsifying provisioning state, and safe idempotent recovery succeeds', async () => {
  const db = new FourUnitInMemoryDb();
  const pool = db.createPool();
  const authService = new CustomerAuthAndOnboardingService(pool);
  const iiape = new DurableIiapeService(pool);
  const commercial = new CommercialEntitlementService(pool);
  const platformAdmin = makePrincipal(PLATFORM_ADMIN_ID, 'super_admin');

  // 1. Invalid customer auth
  await assert.rejects(
    () => authService.authenticateCustomerPassword({ email: 'nobody@school.ng', password: 'WrongPassword123!' }),
    (err: unknown) => err instanceof CustomerOnboardingError && err.code === 'INVALID_CREDENTIALS'
  );

  // Setup valid customer + app + profile
  const session = await authService.registerCustomerAccount({
    email: 'ops@failuretest.edu.ng',
    fullName: 'Ops Lead',
    password: 'FailureTestPassword#2026'
  });
  const app = await authService.saveOnboardingApplication(session.customer.id, {
    institutionName: 'Failure Resilience Academy',
    officialEmail: 'ops@failuretest.edu.ng',
    representativeName: 'Ops Lead',
    representativeEmail: 'ops@failuretest.edu.ng',
    selectedSuites: ['administration']
  });

  // 2. Failed institutional verification blocks provisioning
  const failedVerApp = await authService.recordInstitutionalVerificationOutcome({
    applicationId: app.id,
    verificationCaseId: 'ver-fail-1',
    institutionApproved: false,
    representativeKycCompleted: false,
    actorIdentity: 'compliance@curriculumserver.com.ng'
  });
  assert.equal(failedVerApp.verificationStatus, 'rejected');

  // 3. Unapproved IIAPE profile blocks commercial proposal & provisioning
  const unapprovedEval = await iiape.evaluateAndCreateProfile({
    onboardingApplicationId: app.id,
    customerId: session.customer.id,
    customerName: 'Failure Resilience Academy',
    instanceType: 'full_school_management',
    applicationFamily: 'app_curriculum_flow',
    selectedSuites: ['administration'],
    expectedStudents: 400,
    expectedFaculty: 30,
    expectedConcurrentUsers: 60,
    dataVolumeGb: 15,
    availabilitySla: '99.5',
    requiresDedicatedDatabase: false,
    requiresCustomDomain: false,
    securityTier: 'standard',
    budgetPreference: 'balanced',
    actorIdentity: 'ops@failuretest.edu.ng'
  });

  // 4. Unapproved / indicative price book rejected
  await assert.rejects(
    () =>
      commercial.createCommercialProposal({
        onboardingApplicationId: app.id,
        customerId: session.customer.id,
        iiapeProfileId: unapprovedEval.profile.id,
        iiapeProfileVersion: 1,
        priceBookVersionCode: 'DRAFT-INDICATIVE-001',
        priceBookPublished: false,
        currency: 'NGN',
        billingPeriod: 'annual',
        setupAmountMinor: 100000,
        recurringAmountMinor: 500000,
        taxAmountMinor: 45000,
        discountAmountMinor: 0,
        termsSummary: 'Unpublished'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'UNAPPROVED_PRICE_BOOK'
  );

  // Approve IIAPE profile; unverified institution is STILL blocked from commercial proposal
  const approvedProfile = await iiape.approveProfile(unapprovedEval.profile.id, 'superadmin@curriculumserver.com.ng');
  await assert.rejects(
    () =>
      commercial.createCommercialProposal({
        onboardingApplicationId: app.id,
        customerId: session.customer.id,
        iiapeProfileId: approvedProfile.id,
        iiapeProfileVersion: 1,
        priceBookVersionCode: 'PB-2026-Q4-PUB',
        priceBookPublished: true,
        currency: 'NGN',
        billingPeriod: 'annual',
        setupAmountMinor: 100000,
        recurringAmountMinor: 500000,
        taxAmountMinor: 45000,
        discountAmountMinor: 0,
        termsSummary: 'Published terms'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'INSTITUTIONAL_VERIFICATION_REQUIRED'
  );

  // Record institutional verification approval so subsequent commercial & provisioning failure cases can be tested
  await authService.recordInstitutionalVerificationOutcome({
    applicationId: app.id,
    verificationCaseId: 'ver-fail-suite-001',
    institutionApproved: true,
    representativeKycCompleted: true,
    actorIdentity: 'compliance@curriculumserver.com.ng'
  });

  const proposal = await commercial.createCommercialProposal({
    onboardingApplicationId: app.id,
    customerId: session.customer.id,
    iiapeProfileId: approvedProfile.id,
    iiapeProfileVersion: 1,
    priceBookVersionCode: 'PB-2026-Q4-PUB',
    priceBookPublished: true,
    currency: 'NGN',
    billingPeriod: 'annual',
    setupAmountMinor: 100000,
    recurringAmountMinor: 500000,
    taxAmountMinor: 45000,
    discountAmountMinor: 0,
    termsSummary: 'Published terms'
  });

  // 5. Unaccepted agreement blocks payment verification
  await assert.rejects(
    () =>
      commercial.verifyPaymentAndActivateEntitlement(
        {
          entitlementId: proposal.id,
          customerId: session.customer.id,
          provider: 'paystack',
          paymentReference: 'REF-UNACCEPTED'
        },
        {
          verifySettlement: async req => ({
            verified: true,
            status: 'verified',
            settledAmountMinor: req.expectedAmountMinor,
            currency: req.expectedCurrency
          })
        }
      ),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'AGREEMENT_NOT_ACCEPTED'
  );

  // Accept agreement
  await commercial.acceptCommercialAgreement(proposal.id, session.customer.id, 'ops@failuretest.edu.ng');

  // 6. Payment failure rejected
  await assert.rejects(
    () =>
      commercial.verifyPaymentAndActivateEntitlement(
        {
          entitlementId: proposal.id,
          customerId: session.customer.id,
          provider: 'paystack',
          paymentReference: 'REF-FAILED'
        },
        {
          verifySettlement: async () => ({
            verified: false,
            status: 'failed',
            failureReason: 'Card declined by issuer'
          })
        }
      ),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'PAYMENT_VERIFICATION_FAILED'
  );

  // 7. Expired payment rejected
  const expiredProposal = await commercial.createCommercialProposal({
    onboardingApplicationId: app.id,
    customerId: session.customer.id,
    iiapeProfileId: approvedProfile.id,
    iiapeProfileVersion: 1,
    priceBookVersionCode: 'PB-2026-Q4-PUB',
    priceBookPublished: true,
    currency: 'NGN',
    billingPeriod: 'annual',
    setupAmountMinor: 100000,
    recurringAmountMinor: 500000,
    taxAmountMinor: 45000,
    discountAmountMinor: 0,
    termsSummary: 'Published terms'
  });
  await commercial.acceptCommercialAgreement(expiredProposal.id, session.customer.id, 'ops@failuretest.edu.ng');
  await assert.rejects(
    () =>
      commercial.verifyPaymentAndActivateEntitlement(
        {
          entitlementId: expiredProposal.id,
          customerId: session.customer.id,
          provider: 'paystack',
          paymentReference: 'REF-EXPIRED'
        },
        {
          verifySettlement: async () => ({
            verified: false,
            status: 'expired',
            failureReason: 'Payment checkout session expired'
          })
        }
      ),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'PAYMENT_EXPIRED'
  );

  // Complete valid payment on first proposal
  const paidEnt = await commercial.verifyPaymentAndActivateEntitlement(
    {
      entitlementId: proposal.id,
      customerId: session.customer.id,
      provider: 'paystack',
      paymentReference: 'REF-OK-1'
    },
    {
      verifySettlement: async req => ({
        verified: true,
        status: 'verified',
        settledAmountMinor: req.expectedAmountMinor,
        currency: req.expectedCurrency
      })
    }
  );

  // 8 & 9. Payment/profile version mismatch & modified composition hash mismatch rejected
  await assert.rejects(
    () =>
      commercial.assertProvisioningEntitlementValid({
        entitlementId: paidEnt.id,
        customerId: session.customer.id,
        onboardingApplicationId: app.id,
        iiapeProfileId: approvedProfile.id,
        iiapeProfileVersion: 2,
        compositionHash: approvedProfile.compositionHash
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'IIAPE_PROFILE_VERSION_MISMATCH'
  );
  await assert.rejects(
    () =>
      commercial.assertProvisioningEntitlementValid({
        entitlementId: paidEnt.id,
        customerId: session.customer.id,
        onboardingApplicationId: app.id,
        iiapeProfileId: approvedProfile.id,
        iiapeProfileVersion: 1,
        compositionHash: 'tampered-hash-mismatch'
      }),
    (err: unknown) => err instanceof CommercialEntitlementError && err.code === 'FEATURE_COMPOSITION_MISMATCH'
  );

  const baseInput = {
    onboardingApplicationId: app.id,
    customerId: session.customer.id,
    schoolId: SCHOOL_ID,
    applicationInstanceId: INSTANCE_ID,
    institutionalVerificationStatus: 'approved' as const,
    iiapeProfile: {
      id: approvedProfile.id,
      version: approvedProfile.currentVersion,
      lifecycleState: approvedProfile.lifecycleState,
      deploymentTarget: approvedProfile.deploymentTarget,
      databaseProvider: approvedProfile.databaseProvider,
      databaseIsolationModel: approvedProfile.databaseIsolationModel,
      createProject: Boolean(approvedProfile.profileSnapshot.createProject),
      compositionHash: approvedProfile.compositionHash,
      connectionBudget: approvedProfile.connectionBudget
    },
    commercialEntitlement: {
      id: paidEnt.id,
      customerId: paidEnt.customerId,
      onboardingApplicationId: paidEnt.onboardingApplicationId,
      iiapeProfileId: paidEnt.iiapeProfileId,
      iiapeProfileVersion: paidEnt.iiapeProfileVersion,
      compositionHash: paidEnt.compositionHash,
      agreementStatus: paidEnt.agreementStatus,
      settlementStatus: paidEnt.settlementStatus,
      entitlementStatus: paidEnt.entitlementStatus,
      paymentReference: paidEnt.paymentReference,
      zeroPaymentAuthorizedBy: paidEnt.zeroPaymentAuthorizedBy
    },
    requestedFeatures: unapprovedEval.composition.resolvedInstallOrder
  };

  const okCallbacks = {
    verifyCfipreReadiness: async () => ({ ready: true }),
    provisionDatabaseResource: async () => ({ provisioned: true, provider: 'supabase_postgresql' }),
    runPostgresMigrations: async () => ({ migrated: true, highestVersion: 86 }),
    verifyTenantIsolation: async () => ({ isolated: true }),
    verifyCentralStorage: async () => ({ ready: true }),
    verifyCustomDomain: async (): Promise<{ status: 'verified' | 'pending_manual_dns' | 'failed'; error?: string }> => ({
      status: 'verified'
    }),
    allocateCsTameQuotas: async () => ({ allocated: true, enforcementKey: 'k-ok' }),
    verifySiratAndHealth: async () => ({ healthy: true, siratReady: true, adminInvitationAccepted: true })
  };

  // 10. CS-IIME unavailable (null engine) refuses simulation!
  const nullEngineOrch = new FeatureProvisioningOrchestrator(pool, { NODE_ENV: 'production' }, { csiimeEngine: null });
  await assert.rejects(
    () =>
      nullEngineOrch.executeCoordinatedSchoolProvisioning(platformAdmin, {
        ...baseInput,
        idempotencyKey: 'fail-csiime-null',
        callbacks: okCallbacks
      }),
    (err: unknown) => err instanceof ProvisioningOrchestrationError && err.code === 'BLOCKED'
  );

  // 11-15. DB provisioning, Migration, Tenant Isolation, Storage, Domain, CS-TAME, and SIRAT/Health failures all halt activation
  const orch = new FeatureProvisioningOrchestrator(pool, { NODE_ENV: 'staging' }, {
    csiimeEngine: await buildTestCsIimeEngine()
  });
  const stageFailureCases: Array<{ name: string; override: Partial<typeof okCallbacks>; expectedSubstr: string }> = [
    { name: 'db', override: { provisionDatabaseResource: async () => ({ provisioned: false, provider: 'supabase_postgresql', error: 'quota_full' }) }, expectedSubstr: 'DATABASE_PROVISIONING_FAILED' },
    { name: 'migration', override: { runPostgresMigrations: async () => ({ migrated: false, highestVersion: 85, error: 'ddl_lock' }) }, expectedSubstr: 'POSTGRES_MIGRATION_FAILED' },
    { name: 'isolation', override: { verifyTenantIsolation: async () => ({ isolated: false, error: 'rls_disabled' }) }, expectedSubstr: 'TENANT_ISOLATION_VERIFICATION_FAILED' },
    { name: 'storage', override: { verifyCentralStorage: async () => ({ ready: false, error: 'bucket_403' }) }, expectedSubstr: 'CENTRAL_STORAGE_VERIFICATION_FAILED' },
    { name: 'domain', override: { verifyCustomDomain: async () => ({ status: 'failed' as const, error: 'invalid_cname' }) }, expectedSubstr: 'CUSTOM_DOMAIN_VERIFICATION_FAILED' },
    { name: 'cstame', override: { allocateCsTameQuotas: async () => ({ allocated: false, enforcementKey: '', error: 'budget_exceeded' }) }, expectedSubstr: 'CSTAME_ALLOCATION_FAILED' },
    { name: 'sirat_health', override: { verifySiratAndHealth: async () => ({ healthy: true, siratReady: false, adminInvitationAccepted: false, error: 'sirat_uninitialized' }) }, expectedSubstr: 'HEALTH_OR_SIRAT_CHECK_FAILED' }
  ];

  for (const fc of stageFailureCases) {
    const res = await orch.executeCoordinatedSchoolProvisioning(platformAdmin, {
      ...baseInput,
      idempotencyKey: `fail-stage-${fc.name}`,
      callbacks: { ...okCallbacks, ...fc.override }
    });
    assert.equal(res.lifecycleState, 'FAILED', `Expected FAILED for ${fc.name}`);
    assert.equal(res.activationStatus, 'failed_intervention_required');
    assert.ok(res.failureReason?.includes(fc.expectedSubstr), `Expected ${fc.expectedSubstr} in ${res.failureReason}`);
  }

  // 16. Interrupted provisioning followed by safe idempotent recovery + messaging failure NEVER falsifies valid provisioning
  const interrupted = await orch.executeCoordinatedSchoolProvisioning(platformAdmin, {
    ...baseInput,
    idempotencyKey: 'recoverable-run-001',
    callbacks: {
      ...okCallbacks,
      verifyCentralStorage: async () => ({ ready: false, error: 'transient_network_timeout' })
    }
  });
  assert.equal(interrupted.lifecycleState, 'FAILED');

  const recovered = await orch.executeCoordinatedSchoolProvisioning(platformAdmin, {
    ...baseInput,
    idempotencyKey: 'recoverable-run-001',
    callbacks: {
      ...okCallbacks,
      sendCmagNotification: async () => {
        throw new Error('RESEND_TEMPORARY_503');
      }
    }
  });
  assert.equal(recovered.runId, interrupted.runId, 'Idempotent recovery must reuse the same provisioning run ID');
  assert.equal(recovered.lifecycleState, 'ACTIVATE');
  assert.equal(recovered.activationStatus, 'active');
  assert.equal(recovered.messagingWarning, 'RESEND_TEMPORARY_503', 'Messaging error is surfaced as warning without falsifying valid provisioning');

  // Verify retired legacy landing pages do not exist and all new capability routes pass gate without overlap
  assert.equal(existsSync('src/components/CurriculumServerLandingPage.tsx'), false);
  assert.equal(existsSync('src/components/CurriculumServerPublicHero.tsx'), false);

  const sampleUuid = '9f41d0eb-4bc4-4f82-a72f-951b8a8bbfb8';
  for (const [method, path, expectedId] of [
    ['POST', '/customer/auth/register', 'central_iam_customer_auth'],
    ['POST', '/customer/onboarding/applications', 'customer_onboarding_iiape_commercial'],
    ['POST', '/customer/iiape/evaluate', 'customer_onboarding_iiape_commercial'],
    ['POST', '/customer/commercial/proposals', 'customer_onboarding_iiape_commercial'],
    ['POST', `/platform/iiape/profiles/${sampleUuid}/approve`, 'platform_onboarding_iiape_commercial_governance'],
    ['POST', '/server/admin/traffic/capacity-recommendations', 'platform_onboarding_iiape_commercial_governance'],
    ['POST', `/csiime/capacity-recommendations/${sampleUuid}/review`, 'platform_onboarding_iiape_commercial_governance'],
    ['POST', '/schools/me/transcripts', 'student_transcript_and_transfer_boundary'],
    ['POST', `/schools/me/transcripts/${sampleUuid}/principal-decision`, 'student_transcript_and_transfer_boundary'],
    ['POST', '/schools/me/students/transfers', 'student_transcript_and_transfer_boundary'],
    ['POST', '/hr/separations/applications', 'hr_management_school_suite'],
    ['POST', `/hr/separations/applications/${sampleUuid}/principal-decision`, 'hr_management_school_suite']
  ] as const) {
    const matches = PRODUCTION_CAPABILITIES.filter(cap =>
      cap.routes.some(route => route.method === method && route.path.test(path))
    );
    assert.equal(matches.length, 1, `Expected single non-overlapping capability match for ${method} ${path}`);
    assert.deepEqual(evaluateProductionCapabilityGate(method, path), {
      allowed: true,
      capabilityId: expectedId
    });
    assert.deepEqual(capabilityActivationProblems(matches[0]), [], expectedId);
  }
});
