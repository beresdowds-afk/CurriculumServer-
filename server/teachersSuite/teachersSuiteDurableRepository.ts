/**
 * Independent Teacher's Suite — Durable PostgreSQL 17 Persistence Repository.
 *
 * Architectural Boundary:
 *  - Targets ONLY the dedicated Teacher's Suite Cloud SQL PostgreSQL 17 database
 *    (`teachers_suite` schema, migrations 001 & 002).
 *  - NEVER connects to or shares tables with the Curriculum Server Central Supabase DB
 *    or any provisioned school-instance database.
 *  - Enforces transaction-scoped `SET LOCAL app.current_csuid` (`set_config(..., true)`)
 *    on every owner-scoped query so pooled connections never leak identity context.
 *  - Production runtime fails closed if no durable PostgreSQL store is configured
 *    (zero silent fallback to in-memory Maps).
 */

import type { DatabaseClient, DatabasePool } from '../db/postgres';
import type {
  TeacherSchoolAffiliationRecord,
  TeacherSuiteOwnershipTransferRecord,
  TeacherSuiteSecurityAuditEvent,
  TeacherSuiteSessionRecord,
  TeacherSuiteSubscriptionRecord,
  TeacherSuiteWorkspaceRecord,
  TeacherTrcnVerificationRecord
} from '../../packages/shared-types/src/teachersSuite';

export interface DurableTeacherIdentityRecord {
  csuid: string;
  emailNormalized: string;
  fullName: string;
  passwordHash: string;
  status: 'active' | 'suspended' | 'revoked';
  emailVerified: boolean;
  emailVerifiedAt: string | null;
  emailVerificationMethod: 'email_otp' | 'google_oidc' | 'verified_idp' | null;
  emailVerificationProofRef: string | null;
  mfaEnabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DurableEmailVerificationChallenge {
  challengeId: string;
  ownerCsuid: string;
  emailNormalized: string;
  otpHash: string;
  expiresAt: string;
  consumedAt: string | null;
  attemptCount: number;
  maxAttempts: number;
  createdAt: string;
}

export interface DurablePaymentVerificationRecord {
  verificationId: string;
  ownerCsuid: string;
  paymentReference: string;
  idempotencyKey: string;
  provider: 'paystack' | 'flutterwave' | 'interswitch' | 'teachers_suite_checkout';
  providerTransactionId: string;
  productCode: 'TEACHERS_SUITE_INDIVIDUAL';
  planCode: 'TEACHERS_SUITE_TERM' | 'TEACHERS_SUITE_ACADEMIC_SESSION';
  billingCycle: 'term_4_months' | 'academic_session_12_months';
  currency: 'NGN';
  amountNgn: number;
  status: 'verified' | 'rejected' | 'refunded' | 'reversed' | 'chargeback';
  payerEmail: string | null;
  subscriptionId: string | null;
  verifiedAt: string | null;
  revokedAt: string | null;
  revocationReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DurableRecoveryTokenRecord {
  tokenHash: string;
  ownerCsuid: string;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface TeachersSuiteDurableSnapshot {
  identities: DurableTeacherIdentityRecord[];
  workspaces: TeacherSuiteWorkspaceRecord[];
  sessions: TeacherSuiteSessionRecord[];
  subscriptions: TeacherSuiteSubscriptionRecord[];
  emailChallenges: DurableEmailVerificationChallenge[];
  paymentVerifications: DurablePaymentVerificationRecord[];
  trcnRecords: TeacherTrcnVerificationRecord[];
  affiliations: TeacherSchoolAffiliationRecord[];
  ownershipTransfers: TeacherSuiteOwnershipTransferRecord[];
  recoveryTokens: DurableRecoveryTokenRecord[];
  auditEvents: TeacherSuiteSecurityAuditEvent[];
}

export interface TeachersSuiteDurableStore {
  readonly storageKind: 'postgres_cloud_sql_pg17' | 'in_memory_test_only';
  readonly databaseBoundary: 'teachers_suite_dedicated_pg17';
  upsertIdentity(record: DurableTeacherIdentityRecord): Promise<void>;
  upsertWorkspace(workspace: TeacherSuiteWorkspaceRecord): Promise<void>;
  upsertSession(session: TeacherSuiteSessionRecord): Promise<void>;
  upsertSubscription(subscription: TeacherSuiteSubscriptionRecord): Promise<void>;
  upsertEmailChallenge(challenge: DurableEmailVerificationChallenge): Promise<void>;
  upsertPaymentVerification(record: DurablePaymentVerificationRecord): Promise<void>;
  upsertTrcnRecord(record: TeacherTrcnVerificationRecord): Promise<void>;
  upsertAffiliation(record: TeacherSchoolAffiliationRecord): Promise<void>;
  recordOwnershipTransfer(record: TeacherSuiteOwnershipTransferRecord): Promise<void>;
  upsertRecoveryToken(record: DurableRecoveryTokenRecord): Promise<void>;
  recordFailedLoginAttempt(emailNormalized: string, attemptedAtIso: string): Promise<void>;
  appendAuditEvent(event: TeacherSuiteSecurityAuditEvent): Promise<void>;
  loadSnapshot(): Promise<TeachersSuiteDurableSnapshot>;
  healthCheck(): Promise<{ healthy: boolean; storageKind: string; databaseBoundary: string }>;
}

/**
 * Executes a callback inside a PostgreSQL transaction with STRICT transaction-scoped
 * `app.current_csuid` (`set_config(..., true)`). Guarantees pooled connections never
 * leak owner identity context after COMMIT or ROLLBACK.
 */
export async function withTeacherOwnerTransaction<T>(
  pool: DatabasePool,
  ownerCsuid: string,
  fn: (client: DatabaseClient) => Promise<T>
): Promise<T> {
  if (!ownerCsuid || !ownerCsuid.trim()) {
    throw new Error('TEACHERS_SUITE_MISSING_OWNER_CONTEXT: ownerCsuid is required for RLS transaction.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.current_csuid', $1, true)`, [ownerCsuid.trim()]);
    await client.query(`SELECT set_config('app.teachers_suite_service_mode', '', true)`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Executes a callback inside a PostgreSQL transaction with transaction-scoped
 * service lookup mode (strictly for bootstrap snapshot loading or credential lookup).
 */
export async function withTeacherServiceTransaction<T>(
  pool: DatabasePool,
  fn: (client: DatabaseClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.current_csuid', '', true)`);
    await client.query(`SELECT set_config('app.teachers_suite_service_mode', 'service_verified', true)`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Production PostgreSQL 17 implementation backed by the dedicated Teacher's Suite
 * Cloud SQL PostgreSQL 17 pool. Parameterized SQL exclusively.
 */
export class PostgresTeachersSuiteDurableStore implements TeachersSuiteDurableStore {
  public readonly storageKind = 'postgres_cloud_sql_pg17' as const;
  public readonly databaseBoundary = 'teachers_suite_dedicated_pg17' as const;

  constructor(private readonly pool: DatabasePool) {}

  async upsertIdentity(record: DurableTeacherIdentityRecord): Promise<void> {
    await withTeacherOwnerTransaction(this.pool, record.csuid, async client => {
      await client.query(
        `INSERT INTO teachers_suite.identities (
           owner_csuid, email_normalized, full_name, password_hash, status,
           email_verified, email_verified_at, email_verification_method,
           email_verification_proof_ref, mfa_enabled, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (owner_csuid) DO UPDATE SET
           full_name = EXCLUDED.full_name,
           password_hash = EXCLUDED.password_hash,
           status = EXCLUDED.status,
           email_verified = EXCLUDED.email_verified,
           email_verified_at = EXCLUDED.email_verified_at,
           email_verification_method = EXCLUDED.email_verification_method,
           email_verification_proof_ref = EXCLUDED.email_verification_proof_ref,
           mfa_enabled = EXCLUDED.mfa_enabled,
           updated_at = EXCLUDED.updated_at`,
        [
          record.csuid,
          record.emailNormalized,
          record.fullName,
          record.passwordHash,
          record.status,
          record.emailVerified,
          record.emailVerifiedAt,
          record.emailVerificationMethod,
          record.emailVerificationProofRef,
          record.mfaEnabled,
          record.createdAt,
          record.updatedAt
        ]
      );
    });
  }

  async upsertWorkspace(workspace: TeacherSuiteWorkspaceRecord): Promise<void> {
    await withTeacherOwnerTransaction(this.pool, workspace.ownerCsuid, async client => {
      await client.query(
        `INSERT INTO teachers_suite.workspaces (
           workspace_id, owner_csuid, display_name, status,
           primary_subjects, preferred_classes, curriculum_authority,
           suspended_at, suspension_reason, created_at, updated_at
         ) VALUES ($1::uuid, $2, $3, $4, $5::text[], $6::text[], $7, $8, $9, $10, $11)
         ON CONFLICT (workspace_id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           status = EXCLUDED.status,
           primary_subjects = EXCLUDED.primary_subjects,
           preferred_classes = EXCLUDED.preferred_classes,
           curriculum_authority = EXCLUDED.curriculum_authority,
           suspended_at = EXCLUDED.suspended_at,
           suspension_reason = EXCLUDED.suspension_reason,
           updated_at = EXCLUDED.updated_at`,
        [
          workspace.workspaceId,
          workspace.ownerCsuid,
          workspace.displayName,
          workspace.status,
          workspace.primarySubjects,
          workspace.preferredClasses,
          workspace.curriculumAuthority,
          workspace.suspendedAt,
          workspace.suspensionReason,
          workspace.createdAt,
          workspace.updatedAt
        ]
      );
    });
  }

  async upsertSession(session: TeacherSuiteSessionRecord): Promise<void> {
    await withTeacherOwnerTransaction(this.pool, session.csuid, async client => {
      await client.query(
        `INSERT INTO teachers_suite.sessions (
           session_id, owner_csuid, workspace_id, device_label,
           issued_at, expires_at, last_seen_at, revoked_at, revocation_reason
         ) VALUES ($1, $2, $3::uuid, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (session_id) DO UPDATE SET
           workspace_id = EXCLUDED.workspace_id,
           last_seen_at = EXCLUDED.last_seen_at,
           revoked_at = EXCLUDED.revoked_at,
           revocation_reason = EXCLUDED.revocation_reason`,
        [
          session.sessionId,
          session.csuid,
          session.workspaceId || null,
          session.deviceLabel,
          session.issuedAt,
          session.expiresAt,
          session.lastSeenAt,
          session.revokedAt,
          session.revocationReason
        ]
      );
    });
  }

  async upsertSubscription(sub: TeacherSuiteSubscriptionRecord): Promise<void> {
    await withTeacherOwnerTransaction(this.pool, sub.ownerCsuid, async client => {
      await client.query(
        `INSERT INTO teachers_suite.subscriptions (
           subscription_id, owner_csuid, workspace_id, plan_code, billing_cycle,
           currency, amount_paid_ngn, payment_reference, payment_verified, status,
           starts_at, ends_at, grace_period_days, grace_ends_at,
           monthly_ai_generation_limit, monthly_ai_generations_used,
           monthly_ai_token_limit, monthly_ai_tokens_used, created_at, updated_at
         ) VALUES (
           $1, $2, $3::uuid, $4, $5, $6, $7, $8, $9, $10,
           $11, $12, $13, $14, $15, $16, $17, $18, $19, $20
         )
         ON CONFLICT (subscription_id) DO UPDATE SET
           status = EXCLUDED.status,
           payment_verified = EXCLUDED.payment_verified,
           monthly_ai_generations_used = EXCLUDED.monthly_ai_generations_used,
           monthly_ai_tokens_used = EXCLUDED.monthly_ai_tokens_used,
           updated_at = EXCLUDED.updated_at`,
        [
          sub.subscriptionId,
          sub.ownerCsuid,
          sub.workspaceId,
          sub.planCode,
          sub.billingCycle,
          sub.currency,
          sub.amountPaidNgn,
          sub.paymentReference,
          sub.paymentVerified,
          sub.status,
          sub.startsAt,
          sub.endsAt,
          sub.gracePeriodDays,
          sub.graceEndsAt,
          sub.monthlyAiGenerationLimit,
          sub.monthlyAiGenerationsUsed,
          sub.monthlyAiTokenLimit,
          sub.monthlyAiTokensUsed,
          sub.createdAt,
          sub.updatedAt
        ]
      );
    });
  }

  async upsertEmailChallenge(challenge: DurableEmailVerificationChallenge): Promise<void> {
    await withTeacherOwnerTransaction(this.pool, challenge.ownerCsuid, async client => {
      await client.query(
        `INSERT INTO teachers_suite.email_verification_challenges (
           challenge_id, owner_csuid, email_normalized, otp_hash,
           expires_at, consumed_at, attempt_count, max_attempts, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (challenge_id) DO UPDATE SET
           consumed_at = EXCLUDED.consumed_at,
           attempt_count = EXCLUDED.attempt_count`,
        [
          challenge.challengeId,
          challenge.ownerCsuid,
          challenge.emailNormalized,
          challenge.otpHash,
          challenge.expiresAt,
          challenge.consumedAt,
          challenge.attemptCount,
          challenge.maxAttempts,
          challenge.createdAt
        ]
      );
    });
  }

  async upsertPaymentVerification(record: DurablePaymentVerificationRecord): Promise<void> {
    await withTeacherOwnerTransaction(this.pool, record.ownerCsuid, async client => {
      await client.query(
        `INSERT INTO teachers_suite.payment_verifications (
           verification_id, owner_csuid, payment_reference, idempotency_key,
           provider, provider_transaction_id, product_code, plan_code, billing_cycle,
           currency, amount_ngn, status, payer_email, subscription_id,
           verified_at, revoked_at, revocation_reason, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9,
           $10, $11, $12, $13, $14, $15, $16, $17, $18, $19
         )
         ON CONFLICT (verification_id) DO UPDATE SET
           status = EXCLUDED.status,
           subscription_id = EXCLUDED.subscription_id,
           revoked_at = EXCLUDED.revoked_at,
           revocation_reason = EXCLUDED.revocation_reason,
           updated_at = EXCLUDED.updated_at`,
        [
          record.verificationId,
          record.ownerCsuid,
          record.paymentReference,
          record.idempotencyKey,
          record.provider,
          record.providerTransactionId,
          record.productCode,
          record.planCode,
          record.billingCycle,
          record.currency,
          record.amountNgn,
          record.status,
          record.payerEmail,
          record.subscriptionId,
          record.verifiedAt,
          record.revokedAt,
          record.revocationReason,
          record.createdAt,
          record.updatedAt
        ]
      );
    });
  }

  async upsertTrcnRecord(record: TeacherTrcnVerificationRecord): Promise<void> {
    await withTeacherOwnerTransaction(this.pool, record.csuid, async client => {
      await client.query(
        `INSERT INTO teachers_suite.trcn_verifications (
           id, owner_csuid, trcn_registration_number, qualification, issuing_state,
           status, verified_at, verified_by, notes, grants_authentication, grants_workspace_access
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false, false)
         ON CONFLICT (owner_csuid) DO UPDATE SET
           trcn_registration_number = EXCLUDED.trcn_registration_number,
           qualification = EXCLUDED.qualification,
           issuing_state = EXCLUDED.issuing_state,
           status = EXCLUDED.status,
           verified_at = EXCLUDED.verified_at,
           verified_by = EXCLUDED.verified_by,
           notes = EXCLUDED.notes,
           updated_at = now()`,
        [
          record.id,
          record.csuid,
          record.trcnRegistrationNumber,
          record.qualification,
          record.issuingState ?? null,
          record.status,
          record.verifiedAt,
          record.verifiedBy,
          record.notes
        ]
      );
    });
  }

  async upsertAffiliation(record: TeacherSchoolAffiliationRecord): Promise<void> {
    await withTeacherOwnerTransaction(this.pool, record.csuid, async client => {
      await client.query(
        `INSERT INTO teachers_suite.school_affiliations (
           id, owner_csuid, tenant_id, school_id, school_name,
           application_instance_id, role_in_school, status, linked_at, revoked_at,
           grants_personal_suite_access
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, false)
         ON CONFLICT (owner_csuid, tenant_id, application_instance_id) DO UPDATE SET
           role_in_school = EXCLUDED.role_in_school,
           status = EXCLUDED.status,
           revoked_at = EXCLUDED.revoked_at,
           updated_at = now()`,
        [
          record.id,
          record.csuid,
          record.tenantId,
          record.schoolId,
          record.schoolName,
          record.applicationInstanceId,
          record.roleInSchool,
          record.status,
          record.linkedAt,
          record.revokedAt
        ]
      );
    });
  }

  async recordOwnershipTransfer(record: TeacherSuiteOwnershipTransferRecord): Promise<void> {
    await withTeacherOwnerTransaction(this.pool, record.fromCsuid, async client => {
      await client.query(
        `INSERT INTO teachers_suite.ownership_transfers (
           transfer_id, workspace_id, owner_csuid, to_csuid, reason,
           approval_reference, approved_by, status, created_at
         ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (transfer_id) DO NOTHING`,
        [
          record.transferId,
          record.workspaceId,
          record.fromCsuid,
          record.toCsuid,
          record.reason,
          record.approvalReference,
          record.approvedBy,
          record.status,
          record.createdAt
        ]
      );
    });
  }

  async upsertRecoveryToken(record: DurableRecoveryTokenRecord): Promise<void> {
    await withTeacherOwnerTransaction(this.pool, record.ownerCsuid, async client => {
      await client.query(
        `INSERT INTO teachers_suite.recovery_tokens (
           token_hash, owner_csuid, expires_at, used_at, created_at
         ) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (token_hash) DO UPDATE SET
           used_at = EXCLUDED.used_at`,
        [record.tokenHash, record.ownerCsuid, record.expiresAt, record.usedAt, record.createdAt]
      );
    });
  }

  async recordFailedLoginAttempt(emailNormalized: string, attemptedAtIso: string): Promise<void> {
    await withTeacherServiceTransaction(this.pool, async client => {
      await client.query(
        `INSERT INTO teachers_suite.failed_login_attempts (email_normalized, attempted_at)
         VALUES ($1, $2)`,
        [emailNormalized, attemptedAtIso]
      );
    });
  }

  async appendAuditEvent(event: TeacherSuiteSecurityAuditEvent): Promise<void> {
    const fn = async (client: DatabaseClient) => {
      await client.query(
        `INSERT INTO teachers_suite.security_audit_events (
           event_id, event_type, actor_csuid, target_workspace_id,
           target_tenant_id, outcome, reason_code, details, created_at
         ) VALUES ($1, $2, $3, $4::uuid, $5, $6, $7, $8, $9)
         ON CONFLICT (event_id) DO NOTHING`,
        [
          event.eventId,
          event.eventType,
          event.actorCsuid,
          event.targetWorkspaceId || null,
          event.targetTenantId || null,
          event.outcome,
          event.reasonCode,
          event.details,
          event.timestamp
        ]
      );
    };
    if (event.actorCsuid) {
      await withTeacherOwnerTransaction(this.pool, event.actorCsuid, fn);
    } else {
      await withTeacherServiceTransaction(this.pool, fn);
    }
  }

  async loadSnapshot(): Promise<TeachersSuiteDurableSnapshot> {
    return withTeacherServiceTransaction(this.pool, async client => {
      const [
        identitiesRes,
        workspacesRes,
        sessionsRes,
        subsRes,
        challengesRes,
        paymentsRes,
        trcnRes,
        affRes,
        transfersRes,
        recoveryRes,
        auditRes
      ] = await Promise.all([
        client.query<Record<string, unknown>>(`SELECT * FROM teachers_suite.identities ORDER BY created_at ASC`),
        client.query<Record<string, unknown>>(`SELECT * FROM teachers_suite.workspaces ORDER BY created_at ASC`),
        client.query<Record<string, unknown>>(`SELECT * FROM teachers_suite.sessions ORDER BY issued_at ASC`),
        client.query<Record<string, unknown>>(`SELECT * FROM teachers_suite.subscriptions ORDER BY created_at ASC`),
        client.query<Record<string, unknown>>(`SELECT * FROM teachers_suite.email_verification_challenges ORDER BY created_at ASC`),
        client.query<Record<string, unknown>>(`SELECT * FROM teachers_suite.payment_verifications ORDER BY created_at ASC`),
        client.query<Record<string, unknown>>(`SELECT * FROM teachers_suite.trcn_verifications ORDER BY created_at ASC`),
        client.query<Record<string, unknown>>(`SELECT * FROM teachers_suite.school_affiliations ORDER BY created_at ASC`),
        client.query<Record<string, unknown>>(`SELECT * FROM teachers_suite.ownership_transfers ORDER BY created_at ASC`),
        client.query<Record<string, unknown>>(`SELECT * FROM teachers_suite.recovery_tokens ORDER BY created_at ASC`),
        client.query<Record<string, unknown>>(`SELECT * FROM teachers_suite.security_audit_events ORDER BY created_at ASC`)
      ]);

      return {
        identities: identitiesRes.rows.map(r => ({
          csuid: String(r.owner_csuid),
          emailNormalized: String(r.email_normalized),
          fullName: String(r.full_name),
          passwordHash: String(r.password_hash),
          status: String(r.status) as DurableTeacherIdentityRecord['status'],
          emailVerified: Boolean(r.email_verified),
          emailVerifiedAt: r.email_verified_at ? new Date(String(r.email_verified_at)).toISOString() : null,
          emailVerificationMethod: (r.email_verification_method ? String(r.email_verification_method) : null) as DurableTeacherIdentityRecord['emailVerificationMethod'],
          emailVerificationProofRef: r.email_verification_proof_ref ? String(r.email_verification_proof_ref) : null,
          mfaEnabled: Boolean(r.mfa_enabled),
          createdAt: new Date(String(r.created_at)).toISOString(),
          updatedAt: new Date(String(r.updated_at)).toISOString()
        })),
        workspaces: workspacesRes.rows.map(r => ({
          workspaceId: String(r.workspace_id),
          ownerCsuid: String(r.owner_csuid),
          displayName: String(r.display_name),
          status: String(r.status) as TeacherSuiteWorkspaceRecord['status'],
          primarySubjects: Array.isArray(r.primary_subjects) ? r.primary_subjects.map(String) : [],
          preferredClasses: Array.isArray(r.preferred_classes) ? r.preferred_classes.map(String) : [],
          curriculumAuthority: String(r.curriculum_authority || 'NERDC'),
          createdAt: new Date(String(r.created_at)).toISOString(),
          updatedAt: new Date(String(r.updated_at)).toISOString(),
          suspendedAt: r.suspended_at ? new Date(String(r.suspended_at)).toISOString() : null,
          suspensionReason: r.suspension_reason ? String(r.suspension_reason) : null
        })),
        sessions: sessionsRes.rows.map(r => ({
          sessionId: String(r.session_id),
          csuid: String(r.owner_csuid),
          workspaceId: r.workspace_id ? String(r.workspace_id) : '',
          deviceLabel: String(r.device_label || 'Web'),
          deviceFingerprintHash: String(r.device_fingerprint_hash || ''),
          ipAddress: r.ip_address ? String(r.ip_address) : null,
          userAgent: r.user_agent ? String(r.user_agent) : null,
          issuedAt: new Date(String(r.issued_at)).toISOString(),
          expiresAt: new Date(String(r.expires_at)).toISOString(),
          lastSeenAt: new Date(String(r.last_seen_at)).toISOString(),
          revokedAt: r.revoked_at ? new Date(String(r.revoked_at)).toISOString() : null,
          revocationReason: r.revocation_reason ? String(r.revocation_reason) : null
        })),
        subscriptions: subsRes.rows.map(r => ({
          subscriptionId: String(r.subscription_id),
          ownerCsuid: String(r.owner_csuid),
          workspaceId: String(r.workspace_id),
          planCode: String(r.plan_code) as TeacherSuiteSubscriptionRecord['planCode'],
          billingCycle: String(r.billing_cycle) as TeacherSuiteSubscriptionRecord['billingCycle'],
          currency: 'NGN' as const,
          amountPaidNgn: Number(r.amount_paid_ngn),
          paymentReference: String(r.payment_reference),
          paymentVerified: Boolean(r.payment_verified),
          status: String(r.status) as TeacherSuiteSubscriptionRecord['status'],
          startsAt: new Date(String(r.starts_at)).toISOString(),
          endsAt: new Date(String(r.ends_at)).toISOString(),
          gracePeriodDays: Number(r.grace_period_days),
          graceEndsAt: new Date(String(r.grace_ends_at)).toISOString(),
          monthlyAiGenerationLimit: Number(r.monthly_ai_generation_limit),
          monthlyAiGenerationsUsed: Number(r.monthly_ai_generations_used),
          monthlyAiTokenLimit: Number(r.monthly_ai_token_limit),
          monthlyAiTokensUsed: Number(r.monthly_ai_tokens_used),
          createdAt: new Date(String(r.created_at)).toISOString(),
          updatedAt: new Date(String(r.updated_at)).toISOString()
        })),
        emailChallenges: challengesRes.rows.map(r => ({
          challengeId: String(r.challenge_id),
          ownerCsuid: String(r.owner_csuid),
          emailNormalized: String(r.email_normalized),
          otpHash: String(r.otp_hash),
          expiresAt: new Date(String(r.expires_at)).toISOString(),
          consumedAt: r.consumed_at ? new Date(String(r.consumed_at)).toISOString() : null,
          attemptCount: Number(r.attempt_count),
          maxAttempts: Number(r.max_attempts),
          createdAt: new Date(String(r.created_at)).toISOString()
        })),
        paymentVerifications: paymentsRes.rows.map(r => ({
          verificationId: String(r.verification_id),
          ownerCsuid: String(r.owner_csuid),
          paymentReference: String(r.payment_reference),
          idempotencyKey: String(r.idempotency_key),
          provider: String(r.provider) as DurablePaymentVerificationRecord['provider'],
          providerTransactionId: String(r.provider_transaction_id),
          productCode: 'TEACHERS_SUITE_INDIVIDUAL' as const,
          planCode: String(r.plan_code) as DurablePaymentVerificationRecord['planCode'],
          billingCycle: String(r.billing_cycle) as DurablePaymentVerificationRecord['billingCycle'],
          currency: 'NGN' as const,
          amountNgn: Number(r.amount_ngn),
          status: String(r.status) as DurablePaymentVerificationRecord['status'],
          payerEmail: r.payer_email ? String(r.payer_email) : null,
          subscriptionId: r.subscription_id ? String(r.subscription_id) : null,
          verifiedAt: r.verified_at ? new Date(String(r.verified_at)).toISOString() : null,
          revokedAt: r.revoked_at ? new Date(String(r.revoked_at)).toISOString() : null,
          revocationReason: r.revocation_reason ? String(r.revocation_reason) : null,
          createdAt: new Date(String(r.created_at)).toISOString(),
          updatedAt: new Date(String(r.updated_at)).toISOString()
        })),
        trcnRecords: trcnRes.rows.map(r => ({
          id: String(r.id),
          csuid: String(r.owner_csuid),
          trcnRegistrationNumber: String(r.trcn_registration_number),
          qualification: String(r.qualification),
          issuingState: r.issuing_state ? String(r.issuing_state) : null,
          status: String(r.status) as TeacherTrcnVerificationRecord['status'],
          verifiedAt: r.verified_at ? new Date(String(r.verified_at)).toISOString() : null,
          verifiedBy: r.verified_by ? String(r.verified_by) : null,
          notes: String(r.notes || ''),
          grantsAuthentication: false as const,
          grantsWorkspaceAccess: false as const
        })),
        affiliations: affRes.rows.map(r => ({
          id: String(r.id),
          csuid: String(r.owner_csuid),
          tenantId: String(r.tenant_id),
          schoolId: String(r.school_id),
          schoolName: String(r.school_name),
          applicationInstanceId: String(r.application_instance_id),
          roleInSchool: String(r.role_in_school),
          status: String(r.status) as TeacherSchoolAffiliationRecord['status'],
          linkedAt: new Date(String(r.linked_at)).toISOString(),
          revokedAt: r.revoked_at ? new Date(String(r.revoked_at)).toISOString() : null,
          grantsPersonalSuiteAccess: false as const
        })),
        ownershipTransfers: transfersRes.rows.map(r => ({
          transferId: String(r.transfer_id),
          workspaceId: String(r.workspace_id),
          fromCsuid: String(r.owner_csuid),
          toCsuid: String(r.to_csuid),
          reason: String(r.reason),
          approvalReference: String(r.approval_reference),
          approvedBy: String(r.approved_by),
          status: String(r.status) as TeacherSuiteOwnershipTransferRecord['status'],
          createdAt: new Date(String(r.created_at)).toISOString()
        })),
        recoveryTokens: recoveryRes.rows.map(r => ({
          tokenHash: String(r.token_hash),
          ownerCsuid: String(r.owner_csuid),
          expiresAt: new Date(String(r.expires_at)).toISOString(),
          usedAt: r.used_at ? new Date(String(r.used_at)).toISOString() : null,
          createdAt: new Date(String(r.created_at)).toISOString()
        })),
        auditEvents: auditRes.rows.map(r => ({
          eventId: String(r.event_id),
          timestamp: new Date(String(r.created_at)).toISOString(),
          eventType: String(r.event_type) as TeacherSuiteSecurityAuditEvent['eventType'],
          actorCsuid: r.actor_csuid ? String(r.actor_csuid) : null,
          targetWorkspaceId: r.target_workspace_id ? String(r.target_workspace_id) : null,
          targetTenantId: r.target_tenant_id ? String(r.target_tenant_id) : null,
          outcome: String(r.outcome) as TeacherSuiteSecurityAuditEvent['outcome'],
          reasonCode: String(r.reason_code),
          details: String(r.details)
        }))
      };
    });
  }

  async healthCheck(): Promise<{ healthy: boolean; storageKind: string; databaseBoundary: string }> {
    await this.pool.query('SELECT 1');
    return {
      healthy: true,
      storageKind: this.storageKind,
      databaseBoundary: this.databaseBoundary
    };
  }
}

/**
 * Isolated test-only in-memory adapter matching TeachersSuiteDurableStore.
 * Explicitly rejected in production runtime (`NODE_ENV === 'production'`).
 */
export class InMemoryTeachersSuiteDurableStore implements TeachersSuiteDurableStore {
  public readonly storageKind = 'in_memory_test_only' as const;
  public readonly databaseBoundary = 'teachers_suite_dedicated_pg17' as const;

  private readonly identities = new Map<string, DurableTeacherIdentityRecord>();
  private readonly workspaces = new Map<string, TeacherSuiteWorkspaceRecord>();
  private readonly sessions = new Map<string, TeacherSuiteSessionRecord>();
  private readonly subscriptions = new Map<string, TeacherSuiteSubscriptionRecord>();
  private readonly emailChallenges = new Map<string, DurableEmailVerificationChallenge>();
  private readonly paymentVerifications = new Map<string, DurablePaymentVerificationRecord>();
  private readonly trcnRecords = new Map<string, TeacherTrcnVerificationRecord>();
  private readonly affiliations = new Map<string, TeacherSchoolAffiliationRecord>();
  private readonly ownershipTransfers: TeacherSuiteOwnershipTransferRecord[] = [];
  private readonly recoveryTokens = new Map<string, DurableRecoveryTokenRecord>();
  private readonly failedLogins: Array<{ emailNormalized: string; attemptedAt: string }> = [];
  private readonly auditEvents: TeacherSuiteSecurityAuditEvent[] = [];

  async upsertIdentity(record: DurableTeacherIdentityRecord): Promise<void> {
    this.identities.set(record.csuid, { ...record });
  }
  async upsertWorkspace(workspace: TeacherSuiteWorkspaceRecord): Promise<void> {
    this.workspaces.set(workspace.workspaceId, { ...workspace });
  }
  async upsertSession(session: TeacherSuiteSessionRecord): Promise<void> {
    this.sessions.set(session.sessionId, { ...session });
  }
  async upsertSubscription(subscription: TeacherSuiteSubscriptionRecord): Promise<void> {
    this.subscriptions.set(subscription.subscriptionId, { ...subscription });
  }
  async upsertEmailChallenge(challenge: DurableEmailVerificationChallenge): Promise<void> {
    this.emailChallenges.set(challenge.challengeId, { ...challenge });
  }
  async upsertPaymentVerification(record: DurablePaymentVerificationRecord): Promise<void> {
    this.paymentVerifications.set(record.verificationId, { ...record });
  }
  async upsertTrcnRecord(record: TeacherTrcnVerificationRecord): Promise<void> {
    this.trcnRecords.set(record.csuid, { ...record });
  }
  async upsertAffiliation(record: TeacherSchoolAffiliationRecord): Promise<void> {
    this.affiliations.set(`${record.csuid}:${record.tenantId}:${record.applicationInstanceId}`, { ...record });
  }
  async recordOwnershipTransfer(record: TeacherSuiteOwnershipTransferRecord): Promise<void> {
    this.ownershipTransfers.push({ ...record });
  }
  async upsertRecoveryToken(record: DurableRecoveryTokenRecord): Promise<void> {
    this.recoveryTokens.set(record.tokenHash, { ...record });
  }
  async recordFailedLoginAttempt(emailNormalized: string, attemptedAtIso: string): Promise<void> {
    this.failedLogins.push({ emailNormalized, attemptedAt: attemptedAtIso });
  }
  async appendAuditEvent(event: TeacherSuiteSecurityAuditEvent): Promise<void> {
    this.auditEvents.push({ ...event });
  }

  async loadSnapshot(): Promise<TeachersSuiteDurableSnapshot> {
    return {
      identities: Array.from(this.identities.values()).map(x => ({ ...x })),
      workspaces: Array.from(this.workspaces.values()).map(x => ({ ...x })),
      sessions: Array.from(this.sessions.values()).map(x => ({ ...x })),
      subscriptions: Array.from(this.subscriptions.values()).map(x => ({ ...x })),
      emailChallenges: Array.from(this.emailChallenges.values()).map(x => ({ ...x })),
      paymentVerifications: Array.from(this.paymentVerifications.values()).map(x => ({ ...x })),
      trcnRecords: Array.from(this.trcnRecords.values()).map(x => ({ ...x })),
      affiliations: Array.from(this.affiliations.values()).map(x => ({ ...x })),
      ownershipTransfers: this.ownershipTransfers.map(x => ({ ...x })),
      recoveryTokens: Array.from(this.recoveryTokens.values()).map(x => ({ ...x })),
      auditEvents: this.auditEvents.map(x => ({ ...x }))
    };
  }

  async healthCheck(): Promise<{ healthy: boolean; storageKind: string; databaseBoundary: string }> {
    return {
      healthy: true,
      storageKind: this.storageKind,
      databaseBoundary: this.databaseBoundary
    };
  }
}
