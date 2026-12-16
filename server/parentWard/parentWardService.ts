import { createHash, randomBytes, randomUUID, scrypt as nodeScrypt, timingSafeEqual } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { FeatureLifecycleError, FeatureLifecycleService } from '../features/featureLifecycleService';
import type { ParentWardSecurityHubConfigSettings } from '../../packages/shared-types/src/reusableFeatures';

export class ParentWardSecurityError extends Error {
  constructor(
    public readonly code:
      | 'VALIDATION_ERROR'
      | 'NOT_FOUND'
      | 'CONFLICT'
      | 'FORBIDDEN'
      | 'FEATURE_NOT_ENABLED'
      | 'EXPIRED'
      | 'LOCKED',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'ParentWardSecurityError';
  }
}

export interface GuardianWardPermissionMatrix {
  canViewAcademics: boolean;
  canViewAttendance: boolean;
  canViewBehavior: boolean;
  canViewMedicalSummary: boolean;
  canViewFinance: boolean;
  canReceiveCommunications: boolean;
  canManageConsent: boolean;
  canAuthorizePickup: boolean;
  canTriggerEmergencyContact: boolean;
}

function scryptAsync(pin: string, salt: Buffer, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    nodeScrypt(pin, salt, keylen, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

async function hashPin(pin: string): Promise<string> {
  if (!/^\d{4,12}$/.test(pin)) {
    throw new ParentWardSecurityError('VALIDATION_ERROR', 'Pickup pass PIN must be 4 to 12 digits.', 400);
  }
  const salt = randomBytes(16);
  const derived = await scryptAsync(pin, salt, 64);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

async function verifyPin(pin: string, storedHash: string): Promise<boolean> {
  const [algo, saltHex, hashHex] = storedHash.split('$');
  if (algo !== 'scrypt' || !saltHex || !hashHex || !/^\d{4,12}$/.test(pin)) {
    return false;
  }
  const derived = await scryptAsync(pin, Buffer.from(saltHex, 'hex'), 64);
  const expected = Buffer.from(hashHex, 'hex');
  return expected.length === derived.length && timingSafeEqual(expected, derived);
}

function hashPickupToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

export class ParentWardSecurityHubService {
  private readonly featureService: FeatureLifecycleService;

  constructor(private readonly pool: DatabasePool) {
    this.featureService = new FeatureLifecycleService(pool);
  }

  private async ensureActive(
    client: DatabaseClient,
    tenantId: string,
    instanceId: string
  ): Promise<ParentWardSecurityHubConfigSettings> {
    try {
      const record = await this.featureService.assertInstanceFeatureActive(
        client,
        tenantId,
        instanceId,
        'parent_ward_security_hub'
      );
      return record.config as unknown as ParentWardSecurityHubConfigSettings;
    } catch (err) {
      if (err instanceof FeatureLifecycleError) {
        throw new ParentWardSecurityError('FEATURE_NOT_ENABLED', err.message, err.httpStatus);
      }
      throw err;
    }
  }

  async bindGuardianIdentity(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      guardianId: string;
      userId: string;
      verificationMethod: 'school_admin_verified' | 'otp_phone_verified' | 'national_id_verified';
    }
  ) {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const res = await client.query<{ id: string; verification_status: string }>(
        `INSERT INTO production.guardian_identity_bindings (
           tenant_id, school_id, guardian_id, user_id, verification_method,
           verification_status, verified_by, verified_at
         ) VALUES ($1, $2, $3, $4, $5, 'verified', $6, now())
         ON CONFLICT (tenant_id, user_id, guardian_id)
         DO UPDATE SET
           verification_method = EXCLUDED.verification_method,
           verification_status = 'verified',
           verified_by = EXCLUDED.verified_by,
           verified_at = now(),
           revoked_at = NULL
         RETURNING id, verification_status`,
        [
          principal.tenantId,
          input.schoolId,
          input.guardianId,
          input.userId,
          input.verificationMethod,
          principal.userId || null
        ]
      );
      return {
        bindingId: res.rows[0].id,
        guardianId: input.guardianId,
        userId: input.userId,
        verificationStatus: res.rows[0].verification_status
      };
    });
  }

  async revokeGuardianIdentityBinding(
    principal: VerifiedTenantPrincipal,
    input: { applicationInstanceId: string; bindingId: string }
  ) {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const res = await client.query<{ id: string }>(
        `UPDATE production.guardian_identity_bindings
         SET verification_status = 'revoked', revoked_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING id`,
        [principal.tenantId, input.bindingId]
      );
      if (res.rows.length === 0) {
        throw new ParentWardSecurityError('NOT_FOUND', 'Guardian identity binding not found.', 404);
      }
      return { bindingId: res.rows[0].id, verificationStatus: 'revoked' };
    });
  }

  async upsertWardPermissions(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      guardianId: string;
      studentId: string;
      matrix: GuardianWardPermissionMatrix;
      relationshipStatus?: 'active' | 'suspended' | 'revoked';
      validUntil?: string | null;
    }
  ) {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO production.guardian_ward_permissions (
           tenant_id, guardian_id, student_id,
           can_view_academics, can_view_attendance, can_view_behavior,
           can_view_medical_summary, can_view_finance, can_receive_communications,
           can_manage_consent, can_authorize_pickup, can_trigger_emergency_contact,
           relationship_status, valid_until, updated_by, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::timestamptz, $15, now())
         ON CONFLICT (tenant_id, guardian_id, student_id)
         DO UPDATE SET
           can_view_academics = EXCLUDED.can_view_academics,
           can_view_attendance = EXCLUDED.can_view_attendance,
           can_view_behavior = EXCLUDED.can_view_behavior,
           can_view_medical_summary = EXCLUDED.can_view_medical_summary,
           can_view_finance = EXCLUDED.can_view_finance,
           can_receive_communications = EXCLUDED.can_receive_communications,
           can_manage_consent = EXCLUDED.can_manage_consent,
           can_authorize_pickup = EXCLUDED.can_authorize_pickup,
           can_trigger_emergency_contact = EXCLUDED.can_trigger_emergency_contact,
           relationship_status = EXCLUDED.relationship_status,
           valid_until = EXCLUDED.valid_until,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
         RETURNING *`,
        [
          principal.tenantId,
          input.guardianId,
          input.studentId,
          input.matrix.canViewAcademics,
          input.matrix.canViewAttendance,
          input.matrix.canViewBehavior,
          input.matrix.canViewMedicalSummary,
          input.matrix.canViewFinance,
          input.matrix.canReceiveCommunications,
          input.matrix.canManageConsent,
          input.matrix.canAuthorizePickup,
          input.matrix.canTriggerEmergencyContact,
          input.relationshipStatus || 'active',
          input.validUntil ?? null,
          principal.userId || null
        ]
      );
      return res.rows[0];
    });
  }

  async getMyWardsScopedSummary(
    principal: VerifiedTenantPrincipal,
    input: { applicationInstanceId: string; wardStudentId?: string }
  ) {
    if (!principal.userId) {
      throw new ParentWardSecurityError('FORBIDDEN', 'Authenticated guardian userId is required.', 403);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);

      const wardsRes = await client.query<Record<string, unknown>>(
        `SELECT gwp.*, gib.school_id, gib.verification_method,
                s.first_name, s.last_name, s.admission_number
         FROM production.guardian_identity_bindings gib
         JOIN production.guardian_ward_permissions gwp
           ON gwp.tenant_id = gib.tenant_id AND gwp.guardian_id = gib.guardian_id
         JOIN production.students s
           ON s.tenant_id = gwp.tenant_id AND s.id = gwp.student_id
         WHERE gib.tenant_id = $1
           AND gib.user_id = $2
           AND gib.verification_status = 'verified'
           AND gwp.relationship_status = 'active'
           AND gwp.valid_from <= now()
           AND (gwp.valid_until IS NULL OR gwp.valid_until > now())
           AND ($3::uuid IS NULL OR gwp.student_id = $3::uuid)
         ORDER BY s.first_name ASC`,
        [principal.tenantId, principal.userId, input.wardStudentId ?? null]
      );

      if (input.wardStudentId && wardsRes.rows.length === 0) {
        throw new ParentWardSecurityError(
          'FORBIDDEN',
          'Cross-ward or unverified guardian access denied (strict anti-IDOR boundary).',
          403
        );
      }

      const wards: Array<Record<string, unknown>> = [];
      for (const row of wardsRes.rows) {
        let medicalSummary: unknown = { redacted: true, reason: 'can_view_medical_summary=false' };
        if (row.can_view_medical_summary) {
          const medRes = await client.query<Record<string, unknown>>(
            `SELECT blood_group, allergies, chronic_conditions, emergency_notes
             FROM production.student_medical_profiles
             WHERE tenant_id = $1 AND student_id = $2 LIMIT 1`,
            [principal.tenantId, row.student_id]
          );
          medicalSummary = medRes.rows[0] || { status: 'no_medical_profile_recorded' };
        }

        let financeSummary: unknown = { redacted: true, reason: 'can_view_finance=false' };
        if (row.can_view_finance) {
          const invRes = await client.query<Record<string, unknown>>(
            `SELECT id, invoice_number, currency, net_amount_minor, paid_amount_minor, status, due_date
             FROM school_finance.student_invoices
             WHERE tenant_id = $1 AND student_id = $2
             ORDER BY issued_at DESC LIMIT 10`,
            [principal.tenantId, row.student_id]
          );
          financeSummary = { invoices: invRes.rows };
        }

        let recentGateEvents: unknown[] = [];
        if (row.can_view_attendance) {
          const gateRes = await client.query<Record<string, unknown>>(
            `SELECT id, direction, outcome, reason_code, occurred_at
             FROM production.logistics_gate_events
             WHERE tenant_id = $1 AND student_id = $2
             ORDER BY occurred_at DESC LIMIT 10`,
            [principal.tenantId, row.student_id]
          );
          recentGateEvents = gateRes.rows;
        }

        const delegatesRes = await client.query<Record<string, unknown>>(
          `SELECT id, delegate_full_name, delegate_relationship, delegate_phone, id_document_type, id_document_last4, status
           FROM production.guardian_authorized_pickups
           WHERE tenant_id = $1 AND guardian_id = $2 AND student_id = $3 AND status = 'active'`,
          [principal.tenantId, row.guardian_id, row.student_id]
        );

        wards.push({
          studentId: String(row.student_id),
          guardianId: String(row.guardian_id),
          schoolId: String(row.school_id),
          fullName: `${row.first_name || ''} ${row.last_name || ''}`.trim() || 'Student',
          admissionNumber: row.admission_number || null,
          permissions: {
            canViewAcademics: Boolean(row.can_view_academics),
            canViewAttendance: Boolean(row.can_view_attendance),
            canViewBehavior: Boolean(row.can_view_behavior),
            canViewMedicalSummary: Boolean(row.can_view_medical_summary),
            canViewFinance: Boolean(row.can_view_finance),
            canReceiveCommunications: Boolean(row.can_receive_communications),
            canManageConsent: Boolean(row.can_manage_consent),
            canAuthorizePickup: Boolean(row.can_authorize_pickup),
            canTriggerEmergencyContact: Boolean(row.can_trigger_emergency_contact)
          },
          academicsSummary: row.can_view_academics
            ? { status: 'permitted', accessGranted: true }
            : { redacted: true, reason: 'can_view_academics=false' },
          attendanceSummary: row.can_view_attendance
            ? { recentGateEvents }
            : { redacted: true, reason: 'can_view_attendance=false' },
          behaviorSummary: row.can_view_behavior
            ? { status: 'permitted', accessGranted: true }
            : { redacted: true, reason: 'can_view_behavior=false' },
          medicalSummary,
          financeSummary,
          authorizedPickupDelegates: delegatesRes.rows
        });
      }

      return { wards };
    });
  }

  async registerAuthorizedPickupDelegate(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      guardianId: string;
      studentId: string;
      delegateFullName: string;
      delegateRelationship: string;
      delegatePhone: string;
      idDocumentType: string;
      idDocumentLast4: string;
      validUntil?: string;
    }
  ) {
    if (!input.delegateFullName.trim() || !input.delegatePhone.trim()) {
      throw new ParentWardSecurityError('VALIDATION_ERROR', 'Delegate name and phone are required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const permRes = await client.query<{ can_authorize_pickup: boolean; relationship_status: string }>(
        `SELECT gwp.can_authorize_pickup, gwp.relationship_status
         FROM production.guardian_identity_bindings gib
         JOIN production.guardian_ward_permissions gwp
           ON gwp.tenant_id = gib.tenant_id AND gwp.guardian_id = gib.guardian_id
         WHERE gib.tenant_id = $1 AND gib.guardian_id = $2 AND gwp.student_id = $3
           AND gib.verification_status = 'verified'`,
        [principal.tenantId, input.guardianId, input.studentId]
      );
      if (permRes.rows.length === 0 || permRes.rows[0].relationship_status !== 'active' || !permRes.rows[0].can_authorize_pickup) {
        throw new ParentWardSecurityError('FORBIDDEN', 'Verified guardian with can_authorize_pickup=true is required.', 403);
      }

      const res = await client.query<{ id: string }>(
        `INSERT INTO production.guardian_authorized_pickups (
           tenant_id, school_id, guardian_id, student_id,
           delegate_full_name, delegate_relationship, delegate_phone,
           id_document_type, id_document_last4, valid_until, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $11)
         RETURNING id`,
        [
          principal.tenantId,
          input.schoolId,
          input.guardianId,
          input.studentId,
          input.delegateFullName.trim(),
          input.delegateRelationship.trim(),
          input.delegatePhone.trim(),
          input.idDocumentType.trim(),
          input.idDocumentLast4.slice(-4),
          input.validUntil ?? null,
          principal.userId || randomUUID()
        ]
      );
      return { id: res.rows[0].id, status: 'active' };
    });
  }

  async issuePickupPass(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      guardianId: string;
      studentId: string;
      pin: string;
      ttlMinutes?: number;
      maxUses?: number;
      idempotencyKey: string;
    }
  ) {
    if (!principal.userId) {
      throw new ParentWardSecurityError('FORBIDDEN', 'Authenticated userId is required.', 403);
    }
    const pinHash = await hashPin(input.pin);
    return withTenantTransaction(this.pool, principal, async client => {
      const cfg = await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);

      // Verify IAM identity binding + active can_authorize_pickup permission for caller
      const accessRes = await client.query<Record<string, unknown>>(
        `SELECT gwp.can_authorize_pickup, gwp.relationship_status
         FROM production.guardian_identity_bindings gib
         JOIN production.guardian_ward_permissions gwp
           ON gwp.tenant_id = gib.tenant_id AND gwp.guardian_id = gib.guardian_id
         WHERE gib.tenant_id = $1 AND gib.user_id = $2
           AND gib.guardian_id = $3 AND gwp.student_id = $4
           AND gib.verification_status = 'verified'`,
        [principal.tenantId, principal.userId, input.guardianId, input.studentId]
      );
      if (
        accessRes.rows.length === 0 ||
        accessRes.rows[0].relationship_status !== 'active' ||
        !accessRes.rows[0].can_authorize_pickup
      ) {
        throw new ParentWardSecurityError(
          'FORBIDDEN',
          'Only a verified guardian bound to this userId with active can_authorize_pickup permission can issue a pass.',
          403
        );
      }

      const dupRes = await client.query<{ id: string; expires_at: Date }>(
        `SELECT id, expires_at FROM production.logistics_pickup_passes
         WHERE tenant_id = $1 AND school_id = $2 AND idempotency_key = $3`,
        [principal.tenantId, input.schoolId, input.idempotencyKey]
      );
      if (dupRes.rows.length > 0) {
        throw new ParentWardSecurityError('CONFLICT', 'Pickup pass already issued for this idempotencyKey.', 409);
      }

      const maxTtl = cfg.defaultPassTtlMinutes || 120;
      const ttlMinutes = Math.min(Math.max(5, Number(input.ttlMinutes || maxTtl)), 1440);
      const maxUses = Math.max(1, Math.min(Number(input.maxUses || cfg.maxPassUses || 1), 5));

      // Ensure logistics_pickup_authorizations anchor exists for FK integrity
      const authRes = await client.query<{ id: string }>(
        `SELECT pa.id
         FROM production.logistics_pickup_authorizations pa
         JOIN production.logistics_guardian_students gs
           ON gs.tenant_id = pa.tenant_id AND gs.school_id = pa.school_id AND gs.id = pa.guardian_student_id
         WHERE pa.tenant_id = $1 AND pa.school_id = $2
           AND gs.guardian_id = $3 AND gs.student_id = $4 AND pa.status = 'active'
         LIMIT 1`,
        [principal.tenantId, input.schoolId, input.guardianId, input.studentId]
      );

      let pickupAuthorizationId = authRes.rows[0]?.id;
      if (!pickupAuthorizationId) {
        const gsRes = await client.query<{ id: string }>(
          `SELECT id FROM production.logistics_guardian_students
           WHERE tenant_id = $1 AND school_id = $2 AND guardian_id = $3 AND student_id = $4 LIMIT 1`,
          [principal.tenantId, input.schoolId, input.guardianId, input.studentId]
        );
        let guardianStudentId = gsRes.rows[0]?.id;
        if (!guardianStudentId) {
          const insGs = await client.query<{ id: string }>(
            `INSERT INTO production.logistics_guardian_students (
               tenant_id, school_id, guardian_id, student_id, relationship, status, verified_at, verified_by
             ) VALUES ($1, $2, $3, $4, 'guardian', 'active', now(), $5)
             RETURNING id`,
            [principal.tenantId, input.schoolId, input.guardianId, input.studentId, principal.userId]
          );
          guardianStudentId = insGs.rows[0].id;
        }
        const insAuth = await client.query<{ id: string }>(
          `INSERT INTO production.logistics_pickup_authorizations (
             tenant_id, school_id, guardian_student_id, authorized_by, starts_at, ends_at, status
           ) VALUES ($1, $2, $3, $4, now(), now() + ($5 || ' minutes')::interval, 'active')
           RETURNING id`,
          [principal.tenantId, input.schoolId, guardianStudentId, principal.userId, String(ttlMinutes)]
        );
        pickupAuthorizationId = insAuth.rows[0].id;
      }

      const rawToken = `PWP_${randomBytes(24).toString('base64url')}`;
      const tokenHash = hashPickupToken(rawToken);
      const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();

      const passRes = await client.query<{ id: string; expires_at: Date }>(
        `INSERT INTO production.logistics_pickup_passes (
           tenant_id, school_id, idempotency_key, pickup_authorization_id,
           token_hash, pin_hash, expires_at, max_uses, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9)
         RETURNING id, expires_at`,
        [
          principal.tenantId,
          input.schoolId,
          input.idempotencyKey,
          pickupAuthorizationId,
          tokenHash,
          pinHash,
          expiresAt,
          maxUses,
          principal.userId
        ]
      );

      return {
        passId: passRes.rows[0].id,
        qrToken: rawToken,
        expiresAt: passRes.rows[0].expires_at,
        maxUses,
        status: 'active'
      };
    });
  }

  async revokePickupPass(
    principal: VerifiedTenantPrincipal,
    input: { applicationInstanceId: string; passId: string }
  ) {
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const res = await client.query<{ id: string }>(
        `UPDATE production.logistics_pickup_passes
         SET revoked_at = now(), revoked_by = $1
         WHERE tenant_id = $2 AND id = $3 AND revoked_at IS NULL
         RETURNING id`,
        [principal.userId || null, principal.tenantId, input.passId]
      );
      if (res.rows.length === 0) {
        throw new ParentWardSecurityError('NOT_FOUND', 'Active pickup pass not found.', 404);
      }
      return { passId: res.rows[0].id, status: 'revoked' };
    });
  }

  async redeemPickupPassAtGate(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      gateLocationId: string;
      qrToken: string;
      pin: string;
    }
  ) {
    const tokenHash = hashPickupToken(input.qrToken.trim());
    return withTenantTransaction(this.pool, principal, async client => {
      const _cfg = await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);

      const passRes = await client.query<Record<string, unknown>>(
        `SELECT p.*, gs.guardian_id, gs.student_id
         FROM production.logistics_pickup_passes p
         JOIN production.logistics_pickup_authorizations pa
           ON pa.tenant_id = p.tenant_id AND pa.id = p.pickup_authorization_id
         JOIN production.logistics_guardian_students gs
           ON gs.tenant_id = pa.tenant_id AND gs.id = pa.guardian_student_id
         WHERE p.tenant_id = $1 AND p.token_hash = $2
         FOR UPDATE OF p`,
        [principal.tenantId, tokenHash]
      );
      if (passRes.rows.length === 0) {
        throw new ParentWardSecurityError('NOT_FOUND', 'Pickup pass token not recognized.', 404);
      }
      const pass = passRes.rows[0];
      if (pass.revoked_at) {
        throw new ParentWardSecurityError('FORBIDDEN', 'Pickup pass has been revoked.', 403);
      }
      if (new Date(String(pass.expires_at)).getTime() <= Date.now()) {
        throw new ParentWardSecurityError('EXPIRED', 'Pickup pass has expired.', 403);
      }
      if (pass.locked_until && new Date(String(pass.locked_until)).getTime() > Date.now()) {
        throw new ParentWardSecurityError('LOCKED', 'Pickup pass is temporarily locked due to failed PIN attempts.', 423);
      }
      if (Number(pass.use_count) >= Number(pass.max_uses)) {
        throw new ParentWardSecurityError('CONFLICT', 'Pickup pass single-use or maximum redemption limit reached.', 409);
      }

      const pinOk = pass.pin_hash ? await verifyPin(input.pin, String(pass.pin_hash)) : false;
      if (!pinOk) {
        const nextFails = Number(pass.failed_pin_attempts || 0) + 1;
        const maxAttempts = 5;
        await client.query(
          `UPDATE production.logistics_pickup_passes
           SET failed_pin_attempts = $1,
               locked_until = CASE WHEN $1 >= $2 THEN now() + interval '15 minutes' ELSE NULL END
           WHERE tenant_id = $3 AND id = $4`,
          [nextFails, maxAttempts, principal.tenantId, pass.id]
        );
        throw new ParentWardSecurityError('FORBIDDEN', 'Invalid guardian pickup pass PIN.', 403);
      }

      const updRes = await client.query<{ use_count: number }>(
        `UPDATE production.logistics_pickup_passes
         SET use_count = use_count + 1
         WHERE tenant_id = $1 AND id = $2 AND use_count < max_uses
         RETURNING use_count`,
        [principal.tenantId, pass.id]
      );
      if (updRes.rows.length === 0) {
        throw new ParentWardSecurityError('CONFLICT', 'Pickup pass was already redeemed concurrently.', 409);
      }

      const eventRes = await client.query<{ id: string; occurred_at: Date }>(
        `INSERT INTO production.logistics_gate_events (
           tenant_id, school_id, gate_location_id, student_id, guardian_id, pickup_pass_id,
           actor_user_id, direction, outcome, reason_code, correlation_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'exit', 'authorized', 'pickup_pass_verified', $8)
         RETURNING id, occurred_at`,
        [
          principal.tenantId,
          input.schoolId,
          input.gateLocationId,
          pass.student_id,
          pass.guardian_id,
          pass.id,
          principal.userId || null,
          `gate_${randomUUID()}`
        ]
      );

      return {
        authorized: true,
        passId: String(pass.id),
        studentId: String(pass.student_id),
        guardianId: String(pass.guardian_id),
        gateEventId: eventRes.rows[0].id,
        useCount: updRes.rows[0].use_count,
        maxUses: Number(pass.max_uses),
        occurredAt: eventRes.rows[0].occurred_at
      };
    });
  }

  async executeEmergencyRelease(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      schoolId: string;
      studentId: string;
      requestedByName: string;
      requestedByPhone: string;
      relationshipClaim: string;
      authorizingAdminUserId: string;
      justification: string;
    }
  ) {
    if (!input.justification || input.justification.trim().length < 8) {
      throw new ParentWardSecurityError('VALIDATION_ERROR', 'Emergency release requires justification >= 8 characters.', 400);
    }
    if (!input.authorizingAdminUserId || input.authorizingAdminUserId === principal.userId) {
      throw new ParentWardSecurityError(
        'FORBIDDEN',
        'Emergency release requires a separate authorizing school administrator (dual verification).',
        403
      );
    }
    return withTenantTransaction(this.pool, principal, async client => {
      await this.ensureActive(client, principal.tenantId, input.applicationInstanceId);
      const res = await client.query<{ id: string; released_at: Date }>(
        `INSERT INTO production.pickup_emergency_releases (
           tenant_id, school_id, student_id, requested_by_name, requested_by_phone,
           relationship_claim, gate_officer_user_id, authorizing_admin_user_id,
           justification, guardian_notified_via_cmag
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false)
         RETURNING id, released_at`,
        [
          principal.tenantId,
          input.schoolId,
          input.studentId,
          input.requestedByName.trim(),
          input.requestedByPhone.trim(),
          input.relationshipClaim.trim(),
          principal.userId || randomUUID(),
          input.authorizingAdminUserId,
          input.justification.trim()
        ]
      );
      return {
        releaseId: res.rows[0].id,
        studentId: input.studentId,
        releasedAt: res.rows[0].released_at,
        auditImmutable: true
      };
    });
  }
}
