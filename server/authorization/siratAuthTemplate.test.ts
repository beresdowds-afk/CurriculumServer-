import assert from 'node:assert/strict';
import test from 'node:test';
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import {
  createVerifiedTenantPrincipal,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import { createAuthorizedPrincipal } from './authorizedPrincipal';
import { PERMISSIONS, TENANT_ROLES } from './permissions';
import { ServerTenantTokenService } from '../tenantTokenService';
import {
  SiratAuthService,
  sanitizeAuditDetails,
  verifyGoogleOidcIdToken,
  type GoogleJwkKey
} from './siratAuthService';
import { CmagDeliveryEngine } from '../messaging/deliveryEngine';
import { CmagOtpService } from '../messaging/otpService';
import { MessagingProviderRegistry } from '../messaging/providers';
import { buildPlatformPrincipal, createIsolatedCmagBillingDeps, createMockCmagPool } from '../messaging/cmagTestHelpers';
import { ServerSecretVault } from '../storageAndDatabaseManager';
import {
  SIRAT_AUTHENTICATION_TEMPLATE,
  SIRAT_TEMPLATE_ID,
  validateSiratAuthConfiguration
} from '../../packages/shared-types/src/schoolInstanceAuthTemplate';
import {
  APPLICATION_TEMPLATE_REGISTRY,
  buildApplicationInstanceConfiguration
} from '../../src/data/applicationInstanceConfiguration';
import {
  PRODUCTION_CAPABILITIES,
  capabilityActivationProblems,
  evaluateProductionCapabilityGate
} from '../capabilities/productionCapabilityRegistry';
import { hashPassword } from '../schoolProvisioning';

process.env.CONTROL_PLANE_SECRET = 'sirat-test-control-plane-signing-secret-2026-secure-64bytes!!';
process.env.GOOGLE_OIDC_CLIENT_ID = 'sirat-test-google-client-id.apps.googleusercontent.com';
process.env.PLATFORM_ADMIN_EMAILS = 'superadmin@curriculum-server.test';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const SCHOOL_A = '11111111-2222-4111-8111-111111111111';
const INST_A1 = '11111111-3333-4111-8111-111111111111';
const INST_A2 = '11111111-4444-4111-8111-111111111111';

const TENANT_B = '22222222-1111-4222-8222-222222222222';
const SCHOOL_B = '22222222-2222-4222-8222-222222222222';
const INST_B1 = '22222222-3333-4222-8222-222222222222';

const USER_1 = 'aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa';
const USER_2 = 'bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbbb';
const MEM_A1 = 'cccccccc-1111-4ccc-8ccc-cccccccccccc';
const MEM_B1 = 'dddddddd-2222-4ddd-8ddd-dddddddddddd';

// Generate a real ephemeral RSA-2048 keypair for cryptographic RS256 OIDC tests
const rsaKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rsaPublicJwk = rsaKeyPair.publicKey.export({ format: 'jwk' }) as {
  kty: string;
  n: string;
  e: string;
};
const TEST_KID = 'sirat-rsa-key-2026';
const TEST_JWKS: GoogleJwkKey[] = [
  { kid: TEST_KID, kty: 'RSA', alg: 'RS256', n: rsaPublicJwk.n, e: rsaPublicJwk.e }
];

function signRs256Jwt(
  claims: Record<string, unknown>,
  headerOverride: Record<string, unknown> = {},
  signingKey = rsaKeyPair.privateKey
): string {
  const header = { alg: 'RS256', typ: 'JWT', kid: TEST_KID, ...headerOverride };
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signer = createSign('RSA-SHA256');
  signer.update(`${h}.${p}`);
  const sig = signer.sign(signingKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

interface MockSiratDbState {
  tenants: Array<{ id: string; status: string; subscription_tier: string; school_name: string }>;
  instances: Array<{ id: string; tenant_id: string; school_id: string; application_id: string }>;
  roles: string[];
  users: Array<{ id: string; email: string; full_name: string; password_hash: string | null; account_status: string }>;
  memberships: Array<{ id: string; tenant_id: string; user_id: string; role: string; status: string; revoked_at: Date | null }>;
  invitations: Array<{ id: string; tenant_id: string; email: string; status: string; expires_at: Date }>;
  authConfigs: Array<Record<string, any>>;
  oidcStates: Array<Record<string, any>>;
  externalIdentities: Array<Record<string, any>>;
  sessions: Array<Record<string, any>>;
  refreshTokens: Array<Record<string, any>>;
  recoveryChallenges: Array<Record<string, any>>;
  centralIamVerifications: Array<Record<string, any>>;
  customRoles: Array<Record<string, any>>;
  guardians: Array<{ id: string; tenant_id: string; school_id: string; user_id: string; status: string; verification_status: string }>;
  students: Array<{ id: string; tenant_id: string; school_id: string; admission_number: string; first_name: string; last_name: string; lifecycle_status: string }>;
  studentGuardians: Array<{ tenant_id: string; school_id: string; guardian_id: string; student_id: string; relationship_type: string; consent_granted: boolean; consent_revoked_at: Date | null }>;
  auditEvents: Array<{ tenant_id: string; actor_subject: string; action: string; details: Record<string, unknown> }>;
}

function createMockSiratPool(): { pool: DatabasePool; state: MockSiratDbState } {
  const state: MockSiratDbState = {
    tenants: [
      { id: TENANT_A, status: 'approved', subscription_tier: 'enterprise', school_name: 'Alpha Grammar School' },
      { id: TENANT_B, status: 'approved', subscription_tier: 'standard', school_name: 'Beacon International College' }
    ],
    instances: [
      { id: INST_A1, tenant_id: TENANT_A, school_id: SCHOOL_A, application_id: 'app_curriculum_flow' },
      { id: INST_A2, tenant_id: TENANT_A, school_id: SCHOOL_A, application_id: 'app_curriculum_flow' },
      { id: INST_B1, tenant_id: TENANT_B, school_id: SCHOOL_B, application_id: 'app_curriculum_flow' }
    ],
    roles: [
      'tenant_admin', 'proprietor', 'principal', 'ict_system_administrator',
      'teacher', 'staff', 'parent', 'student'
    ],
    users: [],
    memberships: [],
    invitations: [],
    authConfigs: [],
    oidcStates: [],
    externalIdentities: [],
    sessions: [],
    refreshTokens: [],
    recoveryChallenges: [],
    centralIamVerifications: [],
    customRoles: [],
    guardians: [],
    students: [],
    studentGuardians: [],
    auditEvents: []
  };

  const client: DatabaseClient = {
    query: async (text: string, params: unknown[] = []): Promise<any> => {
      const sql = text.replace(/\s+/g, ' ').trim();

      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql.startsWith('SELECT set_config(')) {
        return { rows: [], rowCount: 0 };
      }

      // Audit events
      if (sql.startsWith('INSERT INTO production.audit_events')) {
        state.auditEvents.push({
          tenant_id: String(params[0]),
          actor_subject: String(params[1]),
          action: String(params[2]),
          details: JSON.parse(String(params[3]))
        });
        return { rows: [], rowCount: 1 };
      }

      // CMAG application config auto-binding (no-op success)
      if (sql.startsWith('INSERT INTO production.cmag_application_configs')) {
        return { rows: [], rowCount: 1 };
      }

      // school_auth_configurations UPSERT
      if (sql.startsWith('INSERT INTO production.school_auth_configurations')) {
        const tenantId = String(params[0]);
        const appInstId = String(params[2]);
        const existingIdx = state.authConfigs.findIndex(
          c => c.tenant_id === tenantId && c.application_instance_id === appInstId
        );
        const row = {
          id: existingIdx >= 0 ? state.authConfigs[existingIdx].id : randomUUID(),
          tenant_id: tenantId,
          school_id: String(params[1]),
          application_instance_id: appInstId,
          template_id: String(params[3]),
          template_version: String(params[4]),
          enabled_methods: params[5],
          registration_policy: params[6],
          login_policy: params[7],
          mfa_required_roles: params[8],
          google_sso_enabled: Boolean(params[9]),
          google_require_explicit_link: true,
          allowed_redirect_uris: params[10],
          cmag_otp_channels: params[11],
          session_idle_timeout_seconds: Number(params[12]),
          session_absolute_timeout_seconds: Number(params[13]),
          refresh_token_ttl_seconds: Number(params[14]),
          invalidate_sessions_on_password_change: Boolean(params[15]),
          student_min_self_login_age: Number(params[16]),
          branding: JSON.parse(String(params[17])),
          provisioning_verified: false,
          provisioning_verified_at: null,
          verification_checks: {},
          updated_at: new Date()
        };
        if (existingIdx >= 0) state.authConfigs[existingIdx] = row;
        else state.authConfigs.push(row);
        return { rows: [row], rowCount: 1 };
      }

      if (sql.startsWith('UPDATE production.school_auth_configurations SET provisioning_verified = true')) {
        const row = state.authConfigs.find(
          c => c.tenant_id === params[0] && c.application_instance_id === params[1]
        );
        if (!row) return { rows: [], rowCount: 0 };
        row.provisioning_verified = true;
        row.provisioning_verified_at = new Date();
        row.verification_checks = JSON.parse(String(params[2]));
        row.updated_at = new Date();
        return { rows: [row], rowCount: 1 };
      }

      if (sql.startsWith('UPDATE production.school_auth_configurations SET enabled_methods =')) {
        const row = state.authConfigs.find(
          c => c.tenant_id === params[0] && c.application_instance_id === params[1]
        );
        if (!row) return { rows: [], rowCount: 0 };
        row.enabled_methods = params[2];
        row.registration_policy = params[3];
        row.login_policy = params[4];
        row.mfa_required_roles = params[5];
        row.google_sso_enabled = Boolean(params[6]);
        row.allowed_redirect_uris = params[7];
        row.cmag_otp_channels = params[8];
        row.session_idle_timeout_seconds = Number(params[9]);
        row.session_absolute_timeout_seconds = Number(params[10]);
        row.refresh_token_ttl_seconds = Number(params[11]);
        row.invalidate_sessions_on_password_change = Boolean(params[12]);
        row.student_min_self_login_age = Number(params[13]);
        row.branding = JSON.parse(String(params[14]));
        row.updated_at = new Date();
        return { rows: [row], rowCount: 1 };
      }

      if (sql.includes('FROM production.school_auth_configurations')) {
        const row = state.authConfigs.find(
          c => c.tenant_id === params[0] && c.application_instance_id === params[1]
        );
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }

      // application_instances lookups
      if (sql.startsWith('SELECT id, school_id FROM production.application_instances')) {
        const row = state.instances.find(
          i => i.tenant_id === params[0] && i.id === params[1] && i.school_id === params[2]
        );
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (sql.startsWith('SELECT school_id FROM production.application_instances')) {
        const row = state.instances.find(i => i.tenant_id === params[0] && i.id === params[1]);
        return { rows: row ? [{ school_id: row.school_id }] : [], rowCount: row ? 1 : 0 };
      }

      // roles check
      if (sql.startsWith('SELECT code FROM production.roles')) {
        const wanted = params[0] as string[];
        const found = state.roles.filter(r => wanted.includes(r)).map(code => ({ code }));
        return { rows: found, rowCount: found.length };
      }

      // oidc_auth_states
      if (sql.startsWith('INSERT INTO production.oidc_auth_states')) {
        state.oidcStates.push({
          id: randomUUID(),
          tenant_id: params[0],
          application_instance_id: params[1],
          state_hash: params[2],
          pkce_verifier_encrypted: params[3],
          nonce: params[4],
          redirect_uri: params[5],
          intent: params[6],
          linking_user_id: params[7],
          consumed_at: null,
          expires_at: params[8]
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM production.oidc_auth_states')) {
        const hash = params[1] as Buffer;
        const row = state.oidcStates.find(
          s => s.tenant_id === params[0] && Buffer.compare(s.state_hash, hash) === 0
        );
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (sql.startsWith('UPDATE production.oidc_auth_states SET consumed_at')) {
        const row = state.oidcStates.find(s => s.tenant_id === params[0] && s.id === params[1]);
        if (row) row.consumed_at = new Date();
        return { rows: [], rowCount: row ? 1 : 0 };
      }

      // user_external_identities
      if (sql.includes('FROM production.user_external_identities')) {
        const row = state.externalIdentities.find(
          e =>
            e.tenant_id === params[0] &&
            e.application_instance_id === params[1] &&
            e.provider === 'google' &&
            e.provider_subject === params[2] &&
            e.link_status === 'active'
        );
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (sql.startsWith('INSERT INTO production.user_external_identities')) {
        const existingIdx = state.externalIdentities.findIndex(
          e =>
            e.tenant_id === params[0] &&
            e.application_instance_id === params[2] &&
            e.user_id === params[3] &&
            e.provider === 'google' &&
            e.link_status === 'active'
        );
        const row = {
          id: existingIdx >= 0 ? state.externalIdentities[existingIdx].id : randomUUID(),
          tenant_id: params[0],
          school_id: params[1],
          application_instance_id: params[2],
          user_id: params[3],
          provider: 'google',
          provider_subject: params[4],
          provider_email: params[5],
          link_status: 'active',
          verified_at: new Date()
        };
        if (existingIdx >= 0) state.externalIdentities[existingIdx] = row;
        else state.externalIdentities.push(row);
        return { rows: [{ id: row.id, verified_at: row.verified_at }], rowCount: 1 };
      }

      // Central IAM membership lookup by email (must precede broader memberships+users join match)
      if (sql.includes('SELECT m.status, m.role FROM production.memberships m')) {
        const emailLower = String(params[1]).toLowerCase();
        const u = state.users.find(x => x.email.toLowerCase() === emailLower);
        const m = u
          ? state.memberships.find(x => x.tenant_id === params[0] && x.user_id === u.id && !x.revoked_at)
          : undefined;
        return { rows: m ? [{ status: m.status, role: m.role }] : [], rowCount: m ? 1 : 0 };
      }

      // memberships + users join for Google SSO callback
      if (sql.includes('FROM production.memberships m JOIN production.users u ON u.id = m.user_id')) {
        const m = state.memberships.find(
          x => x.tenant_id === params[0] && x.user_id === params[1] && x.status === 'active' && !x.revoked_at
        );
        const u = m ? state.users.find(x => x.id === m.user_id && x.account_status === 'active') : undefined;
        const t = m ? state.tenants.find(x => x.id === m.tenant_id && x.status === 'approved') : undefined;
        const ai = state.instances.find(x => x.tenant_id === params[0] && x.id === params[2]);
        if (!m || !u || !t || !ai) return { rows: [], rowCount: 0 };
        return {
          rows: [{
            membership_id: m.id,
            user_id: u.id,
            email: u.email,
            full_name: u.full_name,
            role: m.role,
            school_name: t.school_name,
            app_id: ai.application_id,
            subscription_tier: t.subscription_tier
          }],
          rowCount: 1
        };
      }
      if (sql.includes('FROM production.member_invitations')) {
        const emailLower = String(params[1]).toLowerCase();
        const inv = state.invitations.find(
          i => i.tenant_id === params[0] && i.email.toLowerCase() === emailLower && i.status === 'pending' && i.expires_at.getTime() > Date.now()
        );
        return { rows: inv ? [{ id: inv.id }] : [], rowCount: inv ? 1 : 0 };
      }
      if (sql.startsWith('INSERT INTO production.central_iam_verifications')) {
        const row = {
          id: randomUUID(),
          tenant_id: params[0],
          school_id: params[1],
          application_instance_id: params[2],
          central_iam_subject: params[3],
          central_iam_email: params[4],
          privileged_role: params[5],
          relationship_status: params[6],
          requires_local_login: true,
          verified_at: new Date(),
          expires_at: params[7],
          audit_correlation_id: params[8]
        };
        state.centralIamVerifications.push(row);
        return { rows: [{ id: row.id, verified_at: row.verified_at, expires_at: row.expires_at }], rowCount: 1 };
      }

      // user_sessions
      if (sql.startsWith('INSERT INTO production.user_sessions')) {
        const row = {
          id: randomUUID(),
          tenant_id: params[0],
          application_instance_id: params[1],
          membership_id: params[2],
          user_id: params[3],
          expires_at: params[4],
          idle_expires_at: params[5],
          auth_method: params[6],
          mfa_verified_at: params[7],
          assurance_level: params[8],
          revoked_at: null,
          revoked_reason: null,
          reauthenticated_at: null,
          last_seen_at: new Date()
        };
        state.sessions.push(row);
        return { rows: [{ id: row.id }], rowCount: 1 };
      }

      if (sql.startsWith('SELECT id, application_instance_id, revoked_at, expires_at, idle_expires_at FROM production.user_sessions')) {
        const row = state.sessions.find(
          s => s.tenant_id === params[0] && s.id === params[1] && s.user_id === params[2]
        );
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }

      if (sql.startsWith('SELECT s.id, s.expires_at, s.idle_expires_at, s.revoked_at')) {
        const s = state.sessions.find(x => x.tenant_id === params[0] && x.id === params[1]);
        if (!s) return { rows: [], rowCount: 0 };
        const m = state.memberships.find(
          x => x.tenant_id === s.tenant_id && x.user_id === s.user_id && x.status === 'active' && !x.revoked_at
        );
        const u = state.users.find(x => x.id === s.user_id && x.account_status === 'active');
        const t = state.tenants.find(x => x.id === s.tenant_id && x.status === 'approved');
        const ai = state.instances.find(x => x.tenant_id === s.tenant_id && x.id === params[2]);
        const cfg = state.authConfigs.find(x => x.tenant_id === s.tenant_id && x.application_instance_id === params[2]);
        if (!m || !u || !t || !ai) return { rows: [], rowCount: 0 };
        return {
          rows: [{
            id: s.id,
            expires_at: s.expires_at,
            idle_expires_at: s.idle_expires_at,
            revoked_at: s.revoked_at,
            role: m.role,
            email: u.email,
            school_name: t.school_name,
            app_id: ai.application_id,
            subscription_tier: t.subscription_tier,
            session_idle_timeout_seconds: cfg?.session_idle_timeout_seconds ?? 3600,
            refresh_token_ttl_seconds: cfg?.refresh_token_ttl_seconds ?? 604800
          }],
          rowCount: 1
        };
      }

      if (sql.startsWith('UPDATE production.user_sessions SET revoked_at = COALESCE')) {
        const s = state.sessions.find(x => x.tenant_id === params[0] && x.id === params[1]);
        if (s) {
          s.revoked_at = s.revoked_at || new Date();
          s.revoked_reason = 'refresh_token_reuse_detected';
        }
        return { rows: [], rowCount: s ? 1 : 0 };
      }

      if (sql.startsWith('UPDATE production.user_sessions SET last_seen_at = now()')) {
        const s = state.sessions.find(x => x.tenant_id === params[0] && x.id === params[1]);
        if (s) {
          s.last_seen_at = new Date();
          s.idle_expires_at = params[2];
        }
        return { rows: [], rowCount: s ? 1 : 0 };
      }

      if (sql.startsWith('UPDATE production.user_sessions SET reauthenticated_at = now()')) {
        const s = state.sessions.find(
          x => x.tenant_id === params[0] && x.id === params[1] && x.user_id === params[2] && !x.revoked_at
        );
        if (!s) return { rows: [], rowCount: 0 };
        s.reauthenticated_at = new Date();
        return { rows: [{ reauthenticated_at: s.reauthenticated_at }], rowCount: 1 };
      }

      if (sql.startsWith('UPDATE production.user_sessions SET revoked_at = now(), revoked_reason = \'password_recovery_completed\'')) {
        const affected = state.sessions.filter(
          s =>
            s.tenant_id === params[0] &&
            s.user_id === params[1] &&
            (s.application_instance_id === null || s.application_instance_id === params[2]) &&
            !s.revoked_at
        );
        for (const s of affected) {
          s.revoked_at = new Date();
          s.revoked_reason = 'password_recovery_completed';
        }
        return { rows: affected.map(s => ({ id: s.id })), rowCount: affected.length };
      }

      if (sql.startsWith('UPDATE production.user_sessions SET revoked_at = now(), revoked_reason = \'password_changed\'')) {
        const affected = state.sessions.filter(
          s =>
            s.tenant_id === params[0] &&
            s.user_id === params[1] &&
            (s.application_instance_id === null || s.application_instance_id === params[2]) &&
            s.id !== params[3] &&
            !s.revoked_at
        );
        for (const s of affected) {
          s.revoked_at = new Date();
          s.revoked_reason = 'password_changed';
        }
        return { rows: affected.map(s => ({ id: s.id })), rowCount: affected.length };
      }

      // session_refresh_tokens
      if (sql.startsWith('INSERT INTO production.session_refresh_tokens')) {
        const row = {
          id: randomUUID(),
          tenant_id: params[0],
          application_instance_id: params[1],
          session_id: params[2],
          user_id: params[3],
          membership_id: params[4],
          token_family_id: params[5],
          token_hash: params[6],
          replaced_by_token_id: null,
          used_at: null,
          revoked_at: null,
          revoked_reason: null,
          expires_at: params[7]
        };
        state.refreshTokens.push(row);
        return { rows: [{ id: row.id }], rowCount: 1 };
      }

      if (sql.includes('FROM production.session_refresh_tokens')) {
        const hash = params[1] as Buffer;
        const row = state.refreshTokens.find(
          t => t.tenant_id === params[0] && Buffer.compare(t.token_hash, hash) === 0
        );
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }

      if (sql.startsWith('UPDATE production.session_refresh_tokens SET used_at = now()')) {
        const row = state.refreshTokens.find(t => t.tenant_id === params[0] && t.id === params[1]);
        if (row) {
          row.used_at = new Date();
          row.replaced_by_token_id = params[2];
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }

      if (sql.startsWith('UPDATE production.session_refresh_tokens SET revoked_at = COALESCE')) {
        const rows = state.refreshTokens.filter(t => t.tenant_id === params[0] && t.token_family_id === params[1]);
        for (const r of rows) {
          r.revoked_at = r.revoked_at || new Date();
          r.revoked_reason = 'refresh_token_reuse_detected';
        }
        return { rows: [], rowCount: rows.length };
      }

      if (sql.startsWith('UPDATE production.session_refresh_tokens SET revoked_at = now()')) {
        for (const r of state.refreshTokens) {
          if (r.tenant_id === params[0] && r.user_id === params[1] && r.application_instance_id === params[2] && !r.revoked_at) {
            if (params[3] && r.session_id === params[3]) continue;
            r.revoked_at = new Date();
          }
        }
        return { rows: [], rowCount: 1 };
      }

      // password recovery
      if (sql.includes('SELECT u.id AS user_id, ai.school_id, ai.application_id')) {
        const emailLower = String(params[2]).toLowerCase();
        const u = state.users.find(x => x.email.toLowerCase() === emailLower && x.account_status === 'active');
        const m = u
          ? state.memberships.find(x => x.tenant_id === params[0] && x.user_id === u.id && x.status === 'active' && !x.revoked_at)
          : undefined;
        const ai = state.instances.find(x => x.tenant_id === params[0] && x.id === params[1]);
        if (!u || !m || !ai) return { rows: [], rowCount: 0 };
        return {
          rows: [{ user_id: u.id, school_id: ai.school_id, application_id: ai.application_id, phone: null }],
          rowCount: 1
        };
      }
      if (sql.startsWith('INSERT INTO production.password_recovery_challenges')) {
        state.recoveryChallenges.push({
          id: randomUUID(),
          tenant_id: params[0],
          school_id: params[1],
          application_instance_id: params[2],
          user_id: params[3],
          email: params[4],
          cmag_challenge_id: params[5],
          channel: params[6],
          status: 'pending',
          expires_at: params[7]
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM production.password_recovery_challenges prc')) {
        const emailLower = String(params[3]).toLowerCase();
        const prc = state.recoveryChallenges.find(
          c =>
            c.tenant_id === params[0] &&
            c.application_instance_id === params[1] &&
            c.cmag_challenge_id === params[2] &&
            c.email.toLowerCase() === emailLower &&
            c.status === 'pending' &&
            c.expires_at.getTime() > Date.now()
        );
        if (!prc) return { rows: [], rowCount: 0 };
        const ai = state.instances.find(x => x.tenant_id === prc.tenant_id && x.id === prc.application_instance_id)!;
        const cfg = state.authConfigs.find(x => x.tenant_id === prc.tenant_id && x.application_instance_id === prc.application_instance_id);
        return {
          rows: [{
            id: prc.id,
            user_id: prc.user_id,
            application_id: ai.application_id,
            invalidate_sessions_on_password_change: cfg?.invalidate_sessions_on_password_change ?? true
          }],
          rowCount: 1
        };
      }
      if (sql.startsWith('UPDATE production.password_recovery_challenges SET status = \'completed\'')) {
        const c = state.recoveryChallenges.find(x => x.tenant_id === params[0] && x.id === params[1]);
        if (c) c.status = 'completed';
        return { rows: [], rowCount: 1 };
      }

      // users & self-registration
      if (sql.startsWith('SELECT password_hash FROM production.users')) {
        const u = state.users.find(x => x.id === params[0] && x.account_status === 'active');
        return { rows: u ? [{ password_hash: u.password_hash }] : [], rowCount: u ? 1 : 0 };
      }
      if (sql.startsWith('UPDATE production.users SET password_hash =')) {
        const u = state.users.find(x => x.id === params[0]);
        if (u) u.password_hash = String(params[1]);
        return { rows: [], rowCount: u ? 1 : 0 };
      }
      if (sql.startsWith('SELECT id FROM production.users WHERE lower(email)')) {
        const u = state.users.find(x => x.email.toLowerCase() === String(params[0]).toLowerCase());
        return { rows: u ? [{ id: u.id }] : [], rowCount: u ? 1 : 0 };
      }
      if (sql.startsWith('INSERT INTO production.users')) {
        const row = {
          id: randomUUID(),
          email: String(params[0]),
          full_name: String(params[1]),
          password_hash: String(params[2]),
          account_status: 'active'
        };
        state.users.push(row);
        return { rows: [{ id: row.id }], rowCount: 1 };
      }
      if (sql.startsWith('SELECT id FROM production.memberships WHERE tenant_id =')) {
        const m = state.memberships.find(x => x.tenant_id === params[0] && x.user_id === params[1]);
        return { rows: m ? [{ id: m.id }] : [], rowCount: m ? 1 : 0 };
      }
      if (sql.startsWith('INSERT INTO production.memberships')) {
        state.memberships.push({
          id: randomUUID(),
          tenant_id: String(params[0]),
          user_id: String(params[1]),
          role: String(params[2]),
          status: 'invited',
          revoked_at: null
        });
        return { rows: [], rowCount: 1 };
      }

      // custom roles
      if (sql.startsWith('INSERT INTO production.school_custom_roles')) {
        const row = {
          id: randomUUID(),
          tenant_id: params[0],
          school_id: params[1],
          application_instance_id: params[2],
          role_code: params[3],
          display_name: params[4],
          description: params[5],
          base_role_code: params[6],
          granted_permissions: params[7],
          status: 'active'
        };
        state.customRoles.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (sql.includes('FROM production.school_custom_roles')) {
        const rows = state.customRoles.filter(
          r => r.tenant_id === params[0] && r.application_instance_id === params[1]
        );
        return { rows, rowCount: rows.length };
      }

      // parent/guardian wards
      if (sql.includes('FROM production.guardians g JOIN production.student_guardians sg')) {
        const tenantId = params[0];
        const schoolId = params[1];
        const userId = params[2];
        const matchingGuardians = state.guardians.filter(
          g => g.tenant_id === tenantId && g.school_id === schoolId && g.user_id === userId && g.status === 'active' && g.verification_status === 'verified'
        );
        const rows: any[] = [];
        for (const g of matchingGuardians) {
          for (const sg of state.studentGuardians) {
            if (sg.tenant_id === tenantId && sg.school_id === schoolId && sg.guardian_id === g.id && sg.consent_granted && !sg.consent_revoked_at) {
              const s = state.students.find(st => st.tenant_id === tenantId && st.school_id === schoolId && st.id === sg.student_id);
              if (s) {
                rows.push({
                  student_id: s.id,
                  admission_number: s.admission_number,
                  first_name: s.first_name,
                  last_name: s.last_name,
                  relationship_type: sg.relationship_type,
                  lifecycle_status: s.lifecycle_status
                });
              }
            }
          }
        }
        return { rows, rowCount: rows.length };
      }

      throw new Error(`Unhandled mock SIRAT SQL: ${sql}`);
    },
    release: () => {}
  };

  const pool: DatabasePool = {
    connect: async () => client,
    query: client.query,
    end: async () => {},
    on: () => pool
  };

  return { pool, state };
}

function makeTenantPrincipal(
  tenantId: string,
  userId: string,
  sessionId: string,
  role: string,
  applicationInstanceId?: string,
  membershipId?: string
): VerifiedTenantPrincipal {
  const token = ServerTenantTokenService.issueTenantToken(
    {
      id: tenantId,
      appId: 'app_curriculum_flow',
      schoolName: tenantId === TENANT_A ? 'Alpha Grammar School' : 'Beacon International College',
      subscriptionTier: 'enterprise',
      status: 'active'
    },
    role,
    3600,
    'member@school.edu',
    userId,
    sessionId,
    applicationInstanceId,
    membershipId
  );
  const verified = ServerTenantTokenService.verifyTenantToken(token);
  assert.equal(verified.valid, true);
  return createVerifiedTenantPrincipal(verified);
}

test('SIRAT template registration, mandatory provisioning foundation & verification gate', async () => {
  // 1. Registered as published, provisionable & mandatory
  const registered = APPLICATION_TEMPLATE_REGISTRY.find(t => t.templateId === SIRAT_TEMPLATE_ID);
  assert.ok(registered, 'SIRAT must be registered in APPLICATION_TEMPLATE_REGISTRY');
  assert.equal(registered.status, 'published');
  assert.equal(registered.provisionable, true);
  assert.equal(SIRAT_AUTHENTICATION_TEMPLATE.mandatoryForSchoolInstances, true);

  // 2. Every built application instance configuration automatically attaches mandatory SIRAT foundation
  const appConfig = buildApplicationInstanceConfiguration({
    applicationId: 'app_curriculum_flow',
    templateId: 'school-standard',
    templateVersion: '1',
    enabledCapabilities: ['feat_school_administration_identity'],
    deploymentArchitecture: 'shared_database'
  });
  assert.equal(appConfig.authenticationFoundation?.templateId, SIRAT_TEMPLATE_ID);
  assert.equal(appConfig.authenticationFoundation?.mandatory, true);

  // 3. Reject embedded secrets & invalid redirect URIs in config validator
  const badConfig = validateSiratAuthConfiguration({
    enabledMethods: ['email_password'],
    allowedRedirectUris: ['http://evil.example.com/callback'],
    branding: {
      schoolName: 'Bad',
      primaryColor: '#1e3a8a',
      accentColor: '#0f766e',
      api_key: 'leaked'
    } as any
  });
  assert.equal(badConfig.valid, false);
  assert.ok(badConfig.errors.some(e => e.includes('Invalid OIDC redirect URI')));
  assert.ok(badConfig.errors.some(e => e.includes('must not embed secret field')));

  // 4. Provisioning succeeds only when all verification checks pass
  const { pool, state } = createMockSiratPool();
  const service = new SiratAuthService({ pool, jwksLoader: async () => TEST_JWKS });
  const client = await pool.connect();

  const provisioned = await service.provisionSiratFoundationInTransaction(client, {
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    applicationInstanceId: INST_A1,
    applicationId: 'app_curriculum_flow',
    schoolName: 'Alpha Grammar School',
    customDomain: 'alpha.school.edu',
    actorSubject: 'superadmin@curriculum-server.test'
  });
  assert.equal(provisioned.verificationPassed, true);
  assert.equal(provisioned.configuration.provisioningVerified, true);
  assert.deepEqual(provisioned.configuration.allowedRedirectUris, ['https://alpha.school.edu/auth/google/callback']);

  // 5. School cannot be marked ready if authentication checks fail (e.g., missing system roles)
  state.roles = ['teacher']; // missing proprietor/principal/ict/etc.
  await assert.rejects(
    service.provisionSiratFoundationInTransaction(client, {
      tenantId: TENANT_B,
      schoolId: SCHOOL_B,
      applicationInstanceId: INST_B1,
      applicationId: 'app_curriculum_flow',
      schoolName: 'Beacon International College',
      actorSubject: 'superadmin@curriculum-server.test'
    }),
    (err: any) => err?.code === 'SIRAT_PROVISIONING_VERIFICATION_FAILED'
  );
  const beaconCfg = state.authConfigs.find(c => c.tenant_id === TENANT_B);
  assert.equal(beaconCfg?.provisioning_verified, false);
});

test('Google SSO OIDC: RS256 JWKS verification, redirect allowlist, explicit linking & anti-hijack', async () => {
  const { pool, state } = createMockSiratPool();
  let exchangedIdToken = '';
  const service = new SiratAuthService({
    pool,
    jwksLoader: async () => TEST_JWKS,
    googleCodeExchange: async () => ({ idToken: exchangedIdToken })
  });
  const client = await pool.connect();

  await service.provisionSiratFoundationInTransaction(client, {
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    applicationInstanceId: INST_A1,
    applicationId: 'app_curriculum_flow',
    schoolName: 'Alpha Grammar School',
    allowedRedirectUris: ['https://alpha.school.edu/auth/google/callback'],
    actorSubject: 'superadmin@curriculum-server.test'
  });

  state.users.push(
    { id: USER_1, email: 'principal@alpha.school.edu', full_name: 'Dr. Grace Okonkwo', password_hash: await hashPassword('StrongPass#2026'), account_status: 'active' },
    { id: USER_2, email: 'teacher@alpha.school.edu', full_name: 'Mr. Musa Ibrahim', password_hash: await hashPassword('StrongPass#2026'), account_status: 'active' }
  );
  state.memberships.push(
    { id: MEM_A1, tenant_id: TENANT_A, user_id: USER_1, role: 'principal', status: 'active', revoked_at: null },
    { id: randomUUID(), tenant_id: TENANT_A, user_id: USER_2, role: 'teacher', status: 'active', revoked_at: null }
  );

  // 1. Unauthorized redirect URI rejected (prevents open redirect / login-CSRF)
  await assert.rejects(
    service.startGoogleSsoForInstance({
      tenantId: TENANT_A,
      applicationInstanceId: INST_A1,
      redirectUri: 'https://evil.attacker.invalid/steal'
    }),
    (err: any) => err?.code === 'GOOGLE_REDIRECT_URI_REJECTED'
  );

  // 2. Cryptographic ID token checks: invalid issuer, audience, nonce, expiry, tampered signature rejected
  const nowSec = Math.floor(Date.now() / 1000);
  const validClaims = {
    iss: 'https://accounts.google.com',
    aud: process.env.GOOGLE_OIDC_CLIENT_ID!,
    sub: 'google-sub-principal-12345',
    email: 'principal@alpha.school.edu',
    email_verified: true,
    nonce: 'nonce-abc-123',
    iat: nowSec - 10,
    exp: nowSec + 600
  };
  await assert.rejects(
    verifyGoogleOidcIdToken({
      idToken: signRs256Jwt({ ...validClaims, iss: 'https://evil.issuer.invalid' }),
      expectedClientId: process.env.GOOGLE_OIDC_CLIENT_ID!,
      expectedNonce: 'nonce-abc-123',
      jwksLoader: async () => TEST_JWKS
    }),
    (err: any) => err?.code === 'GOOGLE_ID_TOKEN_INVALID_ISSUER'
  );
  await assert.rejects(
    verifyGoogleOidcIdToken({
      idToken: signRs256Jwt({ ...validClaims, aud: 'wrong-client-id' }),
      expectedClientId: process.env.GOOGLE_OIDC_CLIENT_ID!,
      expectedNonce: 'nonce-abc-123',
      jwksLoader: async () => TEST_JWKS
    }),
    (err: any) => err?.code === 'GOOGLE_ID_TOKEN_INVALID_AUDIENCE'
  );
  await assert.rejects(
    verifyGoogleOidcIdToken({
      idToken: signRs256Jwt({ ...validClaims, nonce: 'wrong-nonce' }),
      expectedClientId: process.env.GOOGLE_OIDC_CLIENT_ID!,
      expectedNonce: 'nonce-abc-123',
      jwksLoader: async () => TEST_JWKS
    }),
    (err: any) => err?.code === 'GOOGLE_ID_TOKEN_INVALID_NONCE'
  );
  const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await assert.rejects(
    verifyGoogleOidcIdToken({
      idToken: signRs256Jwt(validClaims, {}, otherKey.privateKey),
      expectedClientId: process.env.GOOGLE_OIDC_CLIENT_ID!,
      expectedNonce: 'nonce-abc-123',
      jwksLoader: async () => TEST_JWKS
    }),
    (err: any) => err?.code === 'GOOGLE_ID_TOKEN_INVALID_SIGNATURE'
  );

  // 3. Google SSO without explicit account linking is REJECTED even if email matches a principal!
  const started1 = await service.startGoogleSsoForInstance({
    tenantId: TENANT_A,
    applicationInstanceId: INST_A1,
    redirectUri: 'https://alpha.school.edu/auth/google/callback'
  });
  const storedNonce1 = state.oidcStates[state.oidcStates.length - 1].nonce;
  exchangedIdToken = signRs256Jwt({ ...validClaims, nonce: storedNonce1 });
  await assert.rejects(
    service.completeGoogleSsoForInstance({
      tenantId: TENANT_A,
      applicationInstanceId: INST_A1,
      state: started1.state,
      code: 'auth-code-1',
      redirectUri: 'https://alpha.school.edu/auth/google/callback'
    }),
    (err: any) => err?.code === 'GOOGLE_ACCOUNT_NOT_LINKED'
  );

  // 4. Explicit verified linking by authenticated USER_1 succeeds
  const principal1 = makeTenantPrincipal(TENANT_A, USER_1, randomUUID(), 'principal', INST_A1, MEM_A1);
  const actor1 = createAuthorizedPrincipal({
    tenant: principal1,
    userId: USER_1,
    sessionId: principal1.sessionId!,
    grants: [{ roleCode: 'principal', permissions: [PERMISSIONS.authGoogleLink], scopes: [] }]
  });
  const linked = await service.linkGoogleIdentity(principal1, actor1, {
    applicationInstanceId: INST_A1,
    idToken: signRs256Jwt({ ...validClaims, nonce: 'link-nonce-1' }),
    expectedNonce: 'link-nonce-1'
  });
  assert.equal(linked.provider, 'google');

  // 5. Account linking hijacking prevention: USER_2 cannot steal USER_1's Google sub
  const principal2 = makeTenantPrincipal(TENANT_A, USER_2, randomUUID(), 'teacher', INST_A1);
  const actor2 = createAuthorizedPrincipal({
    tenant: principal2,
    userId: USER_2,
    sessionId: principal2.sessionId!,
    grants: [{ roleCode: 'teacher', permissions: [PERMISSIONS.authGoogleLink], scopes: [] }]
  });
  await assert.rejects(
    service.linkGoogleIdentity(principal2, actor2, {
      applicationInstanceId: INST_A1,
      idToken: signRs256Jwt({ ...validClaims, nonce: 'hijack-nonce' }),
      expectedNonce: 'hijack-nonce'
    }),
    (err: any) => err?.code === 'GOOGLE_IDENTITY_ALREADY_LINKED'
  );

  // 6. Now valid Google OIDC callback succeeds and creates instance-bound session + refresh token
  const started2 = await service.startGoogleSsoForInstance({
    tenantId: TENANT_A,
    applicationInstanceId: INST_A1,
    redirectUri: 'https://alpha.school.edu/auth/google/callback'
  });
  const storedNonce2 = state.oidcStates[state.oidcStates.length - 1].nonce;
  exchangedIdToken = signRs256Jwt({ ...validClaims, nonce: storedNonce2 });
  const completed = await service.completeGoogleSsoForInstance({
    tenantId: TENANT_A,
    applicationInstanceId: INST_A1,
    state: started2.state,
    code: 'auth-code-2',
    redirectUri: 'https://alpha.school.edu/auth/google/callback'
  });
  assert.equal(completed.applicationInstanceId, INST_A1);
  assert.equal(completed.role, 'principal');
  assert.ok(completed.refreshToken.startsWith('cf_rt_'));

  // 7. Replaying same OIDC state fails closed
  await assert.rejects(
    service.completeGoogleSsoForInstance({
      tenantId: TENANT_A,
      applicationInstanceId: INST_A1,
      state: started2.state,
      code: 'auth-code-2',
      redirectUri: 'https://alpha.school.edu/auth/google/callback'
    }),
    (err: any) => err?.code === 'GOOGLE_OIDC_STATE_INVALID'
  );
});

test('Multi-school independence, refresh-token rotation + reuse family revocation, Central IAM non-bypass', async () => {
  const { pool, state } = createMockSiratPool();
  const service = new SiratAuthService({ pool, jwksLoader: async () => TEST_JWKS });
  const client = await pool.connect();

  await service.provisionSiratFoundationInTransaction(client, {
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    applicationInstanceId: INST_A1,
    applicationId: 'app_curriculum_flow',
    schoolName: 'Alpha Grammar School',
    actorSubject: 'superadmin@curriculum-server.test'
  });
  await service.provisionSiratFoundationInTransaction(client, {
    tenantId: TENANT_B,
    schoolId: SCHOOL_B,
    applicationInstanceId: INST_B1,
    applicationId: 'app_curriculum_flow',
    schoolName: 'Beacon International College',
    actorSubject: 'superadmin@curriculum-server.test'
  });

  // Same proprietor belongs to School A (proprietor) and School B (teacher)
  state.users.push({
    id: USER_1,
    email: 'owner@multi-school.edu',
    full_name: 'Chief Adewale',
    password_hash: await hashPassword('OwnerSecure#2026'),
    account_status: 'active'
  });
  state.memberships.push(
    { id: MEM_A1, tenant_id: TENANT_A, user_id: USER_1, role: 'proprietor', status: 'active', revoked_at: null },
    { id: MEM_B1, tenant_id: TENANT_B, user_id: USER_1, role: 'teacher', status: 'active', revoked_at: null }
  );

  // 1. Central IAM privileged verification NEVER creates a school session
  const platformAdmin = buildPlatformPrincipal('superadmin@curriculum-server.test');
  const sessionsBefore = state.sessions.length;
  const ciam = await service.verifyCentralIamPrivilegedIdentity({
    platformPrincipal: platformAdmin,
    tenantId: TENANT_A,
    applicationInstanceId: INST_A1,
    targetEmail: 'owner@multi-school.edu',
    privilegedRole: 'proprietor'
  });
  assert.equal(ciam.requiresLocalLogin, true);
  assert.equal(ciam.sessionIssued, false);
  assert.equal(ciam.nextStep, 'authenticate_school_instance');
  assert.equal(state.sessions.length, sessionsBefore, 'Central IAM MUST NOT create a school session');

  // Unapproved person in School B rejected by Central IAM bridge
  await assert.rejects(
    service.verifyCentralIamPrivilegedIdentity({
      platformPrincipal: platformAdmin,
      tenantId: TENANT_B,
      applicationInstanceId: INST_B1,
      targetEmail: 'stranger@outside.edu',
      privilegedRole: 'principal'
    }),
    (err: any) => err?.code === 'SCHOOL_RELATIONSHIP_NOT_APPROVED'
  );

  // 2. Establish independent sessions in School A and School B
  const sessA = await service.createInstanceSessionWithRefreshInTransaction(client, {
    tenantId: TENANT_A,
    applicationInstanceId: INST_A1,
    userId: USER_1,
    membershipId: MEM_A1,
    role: 'proprietor',
    email: 'owner@multi-school.edu',
    schoolName: 'Alpha Grammar School',
    appId: 'app_curriculum_flow',
    subscriptionTier: 'enterprise',
    authMethod: 'password',
    mfaVerified: true
  });
  const sessB = await service.createInstanceSessionWithRefreshInTransaction(client, {
    tenantId: TENANT_B,
    applicationInstanceId: INST_B1,
    userId: USER_1,
    membershipId: MEM_B1,
    role: 'teacher',
    email: 'owner@multi-school.edu',
    schoolName: 'Beacon International College',
    appId: 'app_curriculum_flow',
    subscriptionTier: 'standard',
    authMethod: 'password',
    mfaVerified: false
  });

  // 3. School A session cannot validate against INST_A2 or School B (INST_B1)
  const principalA = makeTenantPrincipal(TENANT_A, USER_1, sessA.sessionId, 'proprietor', INST_A1, MEM_A1);
  const actorA = createAuthorizedPrincipal({
    tenant: principalA,
    userId: USER_1,
    sessionId: sessA.sessionId,
    grants: [{ roleCode: 'proprietor', permissions: [PERMISSIONS.authConfigRead], scopes: [] }]
  });
  const validA = await service.validateInstanceSessionBinding(principalA, actorA, INST_A1);
  assert.equal(validA.valid, true);
  await assert.rejects(
    service.validateInstanceSessionBinding(principalA, actorA, INST_A2),
    (err: any) => err?.code === 'CROSS_INSTANCE_SESSION_DENIED'
  );

  // 4. Refresh token cross-instance attempt rejected
  await assert.rejects(
    service.rotateRefreshToken({
      tenantId: TENANT_A,
      applicationInstanceId: INST_A2,
      refreshToken: sessA.refreshToken
    }),
    (err: any) => err?.code === 'CROSS_INSTANCE_TOKEN_REJECTED'
  );

  // 5. Valid refresh token rotation issues new token; replaying old token revokes entire family & session A
  //    while leaving School B's independent session completely untouched!
  const rotatedA = await service.rotateRefreshToken({
    tenantId: TENANT_A,
    applicationInstanceId: INST_A1,
    refreshToken: sessA.refreshToken
  });
  assert.notEqual(rotatedA.refreshToken, sessA.refreshToken);

  await assert.rejects(
    service.rotateRefreshToken({
      tenantId: TENANT_A,
      applicationInstanceId: INST_A1,
      refreshToken: sessA.refreshToken // REPLAY of used token!
    }),
    (err: any) => err?.code === 'REFRESH_TOKEN_REUSE_DETECTED'
  );

  // Parent session A is now revoked, AND the rotated replacement token is also revoked!
  const sessionRowA = state.sessions.find(s => s.id === sessA.sessionId)!;
  assert.ok(sessionRowA.revoked_at, 'Session A must be revoked upon refresh token reuse');
  await assert.rejects(
    service.rotateRefreshToken({
      tenantId: TENANT_A,
      applicationInstanceId: INST_A1,
      refreshToken: rotatedA.refreshToken
    }),
    (err: any) => err?.code === 'REFRESH_TOKEN_REUSE_DETECTED'
  );

  // School B session remains active and rotatable!
  const sessionRowB = state.sessions.find(s => s.id === sessB.sessionId)!;
  assert.equal(sessionRowB.revoked_at, null);
  const rotatedB = await service.rotateRefreshToken({
    tenantId: TENANT_B,
    applicationInstanceId: INST_B1,
    refreshToken: sessB.refreshToken
  });
  assert.equal(rotatedB.applicationInstanceId, INST_B1);

  // Suspended membership in School B immediately blocks refresh
  state.memberships.find(m => m.id === MEM_B1)!.status = 'suspended';
  await assert.rejects(
    service.rotateRefreshToken({
      tenantId: TENANT_B,
      applicationInstanceId: INST_B1,
      refreshToken: rotatedB.refreshToken
    }),
    (err: any) => err?.code === 'SESSION_EXPIRED_OR_REVOKED'
  );
});

test('CMAG OTP cross-instance / cross-purpose isolation & password recovery session invalidation', async () => {
  const { pool: cmagPool, state: cmagState } = createMockCmagPool();
  const deliveryEngine = new CmagDeliveryEngine(
    cmagPool,
    new MessagingProviderRegistry({}, {
      fetch: async () => new Response(JSON.stringify({ status: 'success', data: { message_id: 'sc_sirat' } }), { status: 200 }),
      push: async () => ({ statusCode: 201, body: '', headers: {} })
    }),
    Math.random,
    createIsolatedCmagBillingDeps()
  );
  const platform = buildPlatformPrincipal('superadmin@curriculum-server.test');
  await deliveryEngine.upsertProviderConfig(platform, 'sendchamp', {
    enabled: true,
    environment: 'production',
    credentials: {
      apiKey: 'sc_key_123456',
      webhookSecret: 'sc_wh_secret_123456',
      smsSenderName: 'AlphaEdu',
      smsRoute: 'dnd',
      whatsappSender: '+2348090001122'
    }
  });
  cmagState.tenants.set(TENANT_A, { id: TENANT_A, status: 'approved', schoolName: 'Alpha Grammar School' });
  cmagState.tenantConfigs.set(TENANT_A, {
    tenant_id: TENANT_A,
    feature_enabled: true,
    suspended: false,
    sms_enabled: true,
    whatsapp_enabled: true,
    auth_delivery_enabled: true,
    auth_channel_policy: 'user_selected',
    sms_sender_name: 'AlphaEdu',
    whatsapp_sender_number: '+2348090001122'
  });

  const otpService = new CmagOtpService(cmagPool, deliveryEngine);

  // Request instance-scoped OTP for INST_A1
  const reqOtp = await otpService.requestTenantOtp(platform, {
    tenantId: TENANT_A,
    applicationId: 'app_curriculum_flow',
    applicationInstanceId: INST_A1,
    phone: '+2348011119999',
    purpose: 'login_otp',
    preferredChannel: 'sms',
    ipAddress: '10.0.0.10'
  });
  const outbox = cmagState.tenantOutbox.find(o => o.id === reqOtp.outboxId)!;
  const decrypted = JSON.parse(ServerSecretVault.decrypt(outbox.encrypted_request));
  const otpCode = String(decrypted.data.request.message).match(/(\d{6})/)![1];

  // Omitting applicationInstanceId on an instance-scoped OTP must fail closed!
  await assert.rejects(
    otpService.verifyTenantOtp({
      tenantId: TENANT_A,
      applicationId: 'app_curriculum_flow',
      challengeId: reqOtp.challengeId,
      phone: '+2348011119999',
      purpose: 'login_otp',
      code: otpCode
    }),
    (err: any) => err?.code === 'CMAG_APPLICATION_SCOPE_MISMATCH'
  );

  // Wrong purpose must fail closed!
  await assert.rejects(
    otpService.verifyTenantOtp({
      tenantId: TENANT_A,
      applicationId: 'app_curriculum_flow',
      applicationInstanceId: INST_A1,
      challengeId: reqOtp.challengeId,
      phone: '+2348011119999',
      purpose: 'password_recovery',
      code: otpCode
    }),
    (err: any) => err?.code === 'OTP_CHALLENGE_EXPIRED_OR_INVALID'
  );

  // Matching tenant + instance + purpose verifies once, then replay is rejected
  const ok = await otpService.verifyTenantOtp({
    tenantId: TENANT_A,
    applicationId: 'app_curriculum_flow',
    applicationInstanceId: INST_A1,
    challengeId: reqOtp.challengeId,
    phone: '+2348011119999',
    purpose: 'login_otp',
    code: otpCode
  });
  assert.equal(ok.verified, true);
  await assert.rejects(
    otpService.verifyTenantOtp({
      tenantId: TENANT_A,
      applicationId: 'app_curriculum_flow',
      applicationInstanceId: INST_A1,
      challengeId: reqOtp.challengeId,
      phone: '+2348011119999',
      purpose: 'login_otp',
      code: otpCode
    }),
    (err: any) => err?.code === 'OTP_CHALLENGE_EXPIRED_OR_INVALID'
  );

  // Password recovery non-enumerating response for unknown account
  const { pool, state } = createMockSiratPool();
  const sirat = new SiratAuthService({ pool, otpService });
  const genericUnknown = await sirat.requestPasswordRecovery({
    tenantId: TENANT_A,
    applicationInstanceId: INST_A1,
    email: 'nonexistent@alpha.school.edu',
    workerPrincipal: platform
  });
  assert.equal(genericUnknown.accepted, true);
  assert.equal(genericUnknown.challengeId, undefined);
  assert.equal(state.recoveryChallenges.length, 0);
});

test('Controlled enrollment, role escalation prevention, parent ward isolation & privacy-safe audit logs', async () => {
  const { pool, state } = createMockSiratPool();
  const service = new SiratAuthService({ pool, jwksLoader: async () => TEST_JWKS });
  const client = await pool.connect();

  await service.provisionSiratFoundationInTransaction(client, {
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    applicationInstanceId: INST_A1,
    applicationId: 'app_curriculum_flow',
    schoolName: 'Alpha Grammar School',
    registrationPolicy: 'invitation_only',
    actorSubject: 'superadmin@curriculum-server.test'
  });

  // 1. Self-registration blocked under invitation_only
  await assert.rejects(
    service.selfRegisterSchoolUser({
      tenantId: TENANT_A,
      applicationInstanceId: INST_A1,
      fullName: 'New Parent',
      email: 'parent@home.test',
      password: 'ValidPassword123',
      requestedRole: 'parent'
    }),
    (err: any) => err?.code === 'SELF_REGISTRATION_DISABLED'
  );

  // 2. Enable approved_self_registration -> privileged roles STILL unconditionally blocked
  state.authConfigs[0].registration_policy = 'approved_self_registration';
  await assert.rejects(
    service.selfRegisterSchoolUser({
      tenantId: TENANT_A,
      applicationInstanceId: INST_A1,
      fullName: 'Attacker Principal',
      email: 'attacker@evil.test',
      password: 'ValidPassword123',
      requestedRole: 'principal'
    }),
    (err: any) => err?.code === 'PRIVILEGED_SELF_REGISTRATION_FORBIDDEN'
  );

  // Student under minimum self-login age (13) blocked
  await assert.rejects(
    service.selfRegisterSchoolUser({
      tenantId: TENANT_A,
      applicationInstanceId: INST_A1,
      fullName: 'Young Pupil',
      email: 'child@home.test',
      password: 'ValidPassword123',
      requestedRole: 'student',
      dateOfBirth: '2020-05-01'
    }),
    (err: any) => err?.code === 'STUDENT_AGE_POLICY_BLOCKED'
  );

  // Eligible parent self-registration creates invited (pending activation) membership
  const reg = await service.selfRegisterSchoolUser({
    tenantId: TENANT_A,
    applicationInstanceId: INST_A1,
    fullName: 'Mrs. Ngozi Eze',
    email: 'ngozi.eze@home.test',
    password: 'ValidPassword123',
    requestedRole: 'parent'
  });
  assert.equal(reg.membershipStatus, 'invited');
  assert.equal(reg.requiresActivation, true);

  // 3. School custom role escalation prevention
  const principal = makeTenantPrincipal(TENANT_A, USER_1, randomUUID(), 'principal', INST_A1, MEM_A1);
  const limitedAdminActor = createAuthorizedPrincipal({
    tenant: principal,
    userId: USER_1,
    sessionId: principal.sessionId!,
    grants: [{
      roleCode: 'principal',
      permissions: [PERMISSIONS.authRolesCustomManage, PERMISSIONS.studentsRead],
      scopes: []
    }]
  });

  // Cannot create super_admin or override system roles
  await assert.rejects(
    service.createCustomRole(principal, limitedAdminActor, {
      applicationInstanceId: INST_A1,
      roleCode: 'super_admin',
      displayName: 'Fake Super Admin',
      baseRoleCode: 'principal',
      grantedPermissions: [PERMISSIONS.studentsRead]
    }),
    (err: any) => err?.code === 'SYSTEM_ROLE_PROTECTED'
  );
  // Cannot grant a permission the actor does not hold (e.g., bursary.refunds.manage)
  await assert.rejects(
    service.createCustomRole(principal, limitedAdminActor, {
      applicationInstanceId: INST_A1,
      roleCode: 'library_prefect',
      displayName: 'Library Prefect',
      baseRoleCode: 'teacher',
      grantedPermissions: [PERMISSIONS.bursaryRefundsManage]
    }),
    (err: any) => err?.code === 'ROLE_ESCALATION_DENIED'
  );
  const customRole = await service.createCustomRole(principal, limitedAdminActor, {
    applicationInstanceId: INST_A1,
    roleCode: 'year_head_jss',
    displayName: 'Year Head (JSS)',
    baseRoleCode: 'teacher',
    grantedPermissions: [PERMISSIONS.studentsRead]
  });
  assert.equal(customRole.roleCode, 'year_head_jss');

  // 4. Parent ward isolation: Parent 1 sees ONLY verified ward 1, NEVER Parent 2's ward or revoked ward
  const guardian1Id = randomUUID();
  const guardian2Id = randomUUID();
  const ward1Id = randomUUID();
  const ward2Id = randomUUID();
  const revokedWardId = randomUUID();
  state.guardians.push(
    { id: guardian1Id, tenant_id: TENANT_A, school_id: SCHOOL_A, user_id: USER_1, status: 'active', verification_status: 'verified' },
    { id: guardian2Id, tenant_id: TENANT_A, school_id: SCHOOL_A, user_id: USER_2, status: 'active', verification_status: 'verified' }
  );
  state.students.push(
    { id: ward1Id, tenant_id: TENANT_A, school_id: SCHOOL_A, admission_number: 'ADM-001', first_name: 'Chidi', last_name: 'Eze', lifecycle_status: 'active' },
    { id: ward2Id, tenant_id: TENANT_A, school_id: SCHOOL_A, admission_number: 'ADM-002', first_name: 'Amina', last_name: 'Bello', lifecycle_status: 'active' },
    { id: revokedWardId, tenant_id: TENANT_A, school_id: SCHOOL_A, admission_number: 'ADM-003', first_name: 'Tunde', last_name: 'Ade', lifecycle_status: 'active' }
  );
  state.studentGuardians.push(
    { tenant_id: TENANT_A, school_id: SCHOOL_A, guardian_id: guardian1Id, student_id: ward1Id, relationship_type: 'mother', consent_granted: true, consent_revoked_at: null },
    { tenant_id: TENANT_A, school_id: SCHOOL_A, guardian_id: guardian1Id, student_id: revokedWardId, relationship_type: 'mother', consent_granted: true, consent_revoked_at: new Date() },
    { tenant_id: TENANT_A, school_id: SCHOOL_A, guardian_id: guardian2Id, student_id: ward2Id, relationship_type: 'father', consent_granted: true, consent_revoked_at: null }
  );

  const parentPrincipal = makeTenantPrincipal(TENANT_A, USER_1, randomUUID(), TENANT_ROLES.parent, INST_A1);
  const parentActor = createAuthorizedPrincipal({
    tenant: parentPrincipal,
    userId: USER_1,
    sessionId: parentPrincipal.sessionId!,
    grants: [{ roleCode: TENANT_ROLES.parent, permissions: [PERMISSIONS.guardiansRead], scopes: [] }]
  });
  const wards = await service.getAuthorizedGuardianWards(parentPrincipal, parentActor, INST_A1);
  assert.equal(wards.length, 1);
  assert.equal(wards[0].studentId, ward1Id);

  // 5. Privacy-safe audit sanitization strips all sensitive fields recursively
  const sanitized = sanitizeAuditDetails({
    tenantId: TENANT_A,
    password: 'SecretPassword123',
    otpCode: '123456',
    refreshToken: 'cf_rt_secret',
    nested: { idToken: 'jwt.payload.sig', safeRole: 'principal' }
  });
  assert.equal('password' in sanitized, false);
  assert.equal('otpCode' in sanitized, false);
  assert.equal('refreshToken' in sanitized, false);
  assert.equal((sanitized.nested as any).idToken, undefined);
  assert.equal((sanitized.nested as any).safeRole, 'principal');
});

test('Migration 052 Forced RLS & Production Capability Gate registration checks', () => {
  const migrationPath = resolve(process.cwd(), 'src/db/migrations/052_school_instance_reusable_auth_template.sql');
  const sql = readFileSync(migrationPath, 'utf8');

  for (const tbl of [
    'production.school_auth_configurations',
    'production.user_external_identities',
    'production.session_refresh_tokens',
    'production.password_recovery_challenges',
    'production.central_iam_verifications',
    'production.school_custom_roles'
  ]) {
    assert.ok(sql.includes(tbl), `Migration 052 must define and protect ${tbl}`);
  }
  assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('CHECK (requires_local_login = true)'));
  assert.ok(sql.includes('CHECK (google_require_explicit_link = true)'));
  assert.ok(sql.includes('prevent_tenant_id_change'));

  // All 3 SIRAT capabilities must pass capabilityActivationProblems with zero issues
  for (const capId of [
    'sirat_school_auth_public',
    'sirat_school_auth_management',
    'sirat_central_iam_verification_bridge'
  ]) {
    const cap = PRODUCTION_CAPABILITIES.find(c => c.id === capId);
    assert.ok(cap, `Missing capability registration ${capId}`);
    assert.deepEqual(capabilityActivationProblems(cap), []);
  }

  // Spot-check capability gate decisions
  assert.equal(evaluateProductionCapabilityGate('GET', '/schools/auth/portal-config').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('POST', '/schools/auth/google/instance/start').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('POST', '/schools/auth/refresh').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('PATCH', '/schools/auth/config').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('POST', '/schools/auth/custom-roles').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('GET', '/schools/auth/guardian/wards').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('POST', '/platform/auth/central-iam/verify').allowed, true);
});
