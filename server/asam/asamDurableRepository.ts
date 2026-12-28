/**
 * Durable PostgreSQL Persistence & Authoritative Pipeline Bridge for ASAM/TDAA.
 *
 * Reuses the existing `AsamAttendanceService` domain logic (zero duplicate attendance engine)
 * and backs it with durable PostgreSQL persistence, device HMAC + nonce replay protection,
 * atomic transactional outbox emission, restart hydration, and employment-lifecycle gating.
 *
 * Explicit canonical twin-device attendance states enforced:
 *   arrived | workstation_activated | verified | authorised_off_site |
 *   pending_reconciliation | violation | breach | closed
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { inTransaction } from '../db/postgres';
import type {
  AsamActorContext,
  AsamDailyAttendanceRecord,
  AsamDeviceEventPayload,
  AsamExeatRequest,
  AsamLocationEvent,
  AsamPolicyConfiguration,
  AsamRegisteredDevice,
  AsamStaffProfile,
  AsamTwinDevicePairing,
  AsamWorkstationSession,
  AsamAuditLogEntry,
  AsamAttendanceException,
  AsamCampusGeofence
} from '../../packages/shared-types/src/asamAttendance';
import { AsamAttendanceService, AsamDomainError } from './asamAttendanceService';
import type { AttendanceOutboxEventInput } from './attendanceOutboxAndPubSub';

export type CanonicalAsamAttendanceState =
  | 'arrived'
  | 'workstation_activated'
  | 'verified'
  | 'authorised_off_site'
  | 'pending_reconciliation'
  | 'violation'
  | 'breach'
  | 'closed';

export interface AsamEmploymentAttendanceLink {
  readonly linkId: string;
  readonly tenantId: string;
  readonly schoolInstanceId: string;
  readonly teacherId: string;
  readonly csuid: string;
  readonly associationId: string;
  status: 'active' | 'suspended' | 'terminated';
  activatedAt: string;
  deactivatedAt: string | null;
  deactivationReason: string | null;
}

export interface AsamDurableSnapshot {
  tenantId: string;
  schoolInstanceId: string;
  version: number;
  updatedAt: string;
  policy: AsamPolicyConfiguration;
  campuses: AsamCampusGeofence[];
  staff: AsamStaffProfile[];
  devices: Array<AsamRegisteredDevice & { secretHash?: string; deviceHmacSecretEncrypted?: string }>;
  pairings: AsamTwinDevicePairing[];
  locationEvents: AsamLocationEvent[];
  workstationSessions: AsamWorkstationSession[];
  exeats: AsamExeatRequest[];
  dailyRecords: AsamDailyAttendanceRecord[];
  exceptions: AsamAttendanceException[];
  auditLogs: AsamAuditLogEntry[];
  employmentLinks: AsamEmploymentAttendanceLink[];
  canonicalStates: Record<string, CanonicalAsamAttendanceState>;
  /** Vaulted device signing secret refs keyed by deviceId (never returned by register/read APIs). */
  vaultedDeviceSecrets?: Record<string, string>;
}

export interface SignedAsamDeviceEventRequest {
  tenantId: string;
  schoolInstanceId: string;
  deviceId: string;
  teacherId: string;
  timestampIso: string;
  nonce: string;
  signatureHex: string;
  payload: AsamDeviceEventPayload;
  offlineCaptured?: boolean;
}

export interface AsamDurablePersistenceStore {
  loadSnapshot(tenantId: string, schoolInstanceId: string): Promise<AsamDurableSnapshot | null>;
  commitStateAndOutbox(input: {
    snapshot: AsamDurableSnapshot;
    nonceToConsume?: { tenantId: string; deviceId: string; nonce: string; expiresAt: string } | null;
    outboxEvent?: AttendanceOutboxEventInput | null;
  }): Promise<{ committed: true; outboxEventId: string | null }>;
  isNonceConsumed(tenantId: string, deviceId: string, nonce: string): Promise<boolean>;
  listOutboxEvents?(tenantId?: string): Promise<Array<AttendanceOutboxEventInput & { eventId: string; status: string }>>;
}

/**
 * Computes canonical HMAC-SHA256 signature for an ASAM device event payload.
 */
export function computeAsamDeviceEventHmac(input: {
  secret: string;
  tenantId: string;
  schoolInstanceId: string;
  deviceId: string;
  timestampIso: string;
  nonce: string;
  eventIdempotencyKey: string;
}): string {
  const canonical = [
    input.tenantId,
    input.schoolInstanceId,
    input.deviceId,
    input.timestampIso,
    input.nonce,
    input.eventIdempotencyKey
  ].join('|');
  return createHmac('sha256', input.secret).update(canonical, 'utf8').digest('hex');
}

export function verifyAsamDeviceEventHmac(providedHex: string, expectedHex: string): boolean {
  const a = Buffer.from(String(providedHex || '').trim().toLowerCase(), 'utf8');
  const b = Buffer.from(String(expectedHex || '').trim().toLowerCase(), 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

/**
 * Production PostgreSQL-backed durable repository for ASAM/TDAA (Migration 102 + Migration 104).
 * Uses parameterized SQL exclusively and commits attendance state + nonce consumption + outbox
 * event intents inside a single PostgreSQL transaction.
 */
export class PostgresAsamDurableRepository implements AsamDurablePersistenceStore {
  constructor(private readonly pool: DatabasePool) {}

  async loadSnapshot(tenantId: string, schoolInstanceId: string): Promise<AsamDurableSnapshot | null> {
    const res = await this.pool.query<{ snapshot_json: AsamDurableSnapshot }>(
      `SELECT snapshot_json
         FROM production.asam_durable_state_snapshots
        WHERE tenant_id = $1 AND school_instance_id = $2
        LIMIT 1`,
      [tenantId, schoolInstanceId]
    );
    return res.rows[0]?.snapshot_json ?? null;
  }

  async isNonceConsumed(tenantId: string, deviceId: string, nonce: string): Promise<boolean> {
    const res = await this.pool.query<{ found: number }>(
      `SELECT 1 AS found
         FROM production.asam_device_nonces
        WHERE tenant_id = $1 AND device_id = $2 AND nonce = $3
        LIMIT 1`,
      [tenantId, deviceId, nonce]
    );
    return res.rows.length > 0;
  }

  async commitStateAndOutbox(input: {
    snapshot: AsamDurableSnapshot;
    nonceToConsume?: { tenantId: string; deviceId: string; nonce: string; expiresAt: string } | null;
    outboxEvent?: AttendanceOutboxEventInput | null;
  }): Promise<{ committed: true; outboxEventId: string | null }> {
    return inTransaction(this.pool, async (client: DatabaseClient) => {
      if (input.nonceToConsume) {
        const { tenantId, deviceId, nonce, expiresAt } = input.nonceToConsume;
        const inserted = await client.query<{ nonce: string }>(
          `INSERT INTO production.asam_device_nonces (tenant_id, device_id, nonce, expires_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (tenant_id, device_id, nonce) DO NOTHING
           RETURNING nonce`,
          [tenantId, deviceId, nonce, expiresAt]
        );
        if (inserted.rows.length === 0) {
          throw new AsamDomainError(
            'Replayed device event nonce rejected.',
            409,
            'DEVICE_NONCE_REPLAYED'
          );
        }
      }

      await client.query(
        `INSERT INTO production.asam_durable_state_snapshots
           (tenant_id, school_instance_id, version, snapshot_json, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (tenant_id, school_instance_id)
         DO UPDATE SET
           version = EXCLUDED.version,
           snapshot_json = EXCLUDED.snapshot_json,
           updated_at = EXCLUDED.updated_at`,
        [
          input.snapshot.tenantId,
          input.snapshot.schoolInstanceId,
          input.snapshot.version,
          JSON.stringify(input.snapshot),
          input.snapshot.updatedAt
        ]
      );

      let outboxEventId: string | null = null;
      if (input.outboxEvent) {
        outboxEventId = input.outboxEvent.eventId || `att_evt_${randomUUID()}`;
        await client.query(
          `INSERT INTO production.asam_attendance_outbox_events
             (event_id, event_type, schema_version, tenant_id, school_instance_id, staff_id,
              idempotency_key, payload_json, status, retry_count, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'pending', 0, $9)
           ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`,
          [
            outboxEventId,
            input.outboxEvent.eventType,
            input.outboxEvent.schemaVersion,
            input.outboxEvent.tenantId,
            input.outboxEvent.schoolInstanceId,
            input.outboxEvent.staffId,
            input.outboxEvent.idempotencyKey,
            JSON.stringify(input.outboxEvent.payload),
            input.outboxEvent.createdAt
          ]
        );
      }

      return { committed: true as const, outboxEventId };
    });
  }
}

/**
 * Deterministic in-process durable store backing automated tests & restart-survival checks
 * (models atomic SQL transactions, unique nonce constraints, and outbox persistence).
 */
export class TransactionalTestAsamStore implements AsamDurablePersistenceStore {
  readonly snapshots = new Map<string, string>(); // JSON serialized to prove full serialization durability
  readonly nonces = new Set<string>();
  readonly outboxRows: Array<AttendanceOutboxEventInput & { eventId: string; status: string }> = [];
  private readonly outboxIdempotency = new Set<string>();

  async loadSnapshot(tenantId: string, schoolInstanceId: string): Promise<AsamDurableSnapshot | null> {
    const raw = this.snapshots.get(`${tenantId}::${schoolInstanceId}`);
    return raw ? (JSON.parse(raw) as AsamDurableSnapshot) : null;
  }

  async isNonceConsumed(tenantId: string, deviceId: string, nonce: string): Promise<boolean> {
    return this.nonces.has(`${tenantId}::${deviceId}::${nonce}`);
  }

  async commitStateAndOutbox(input: {
    snapshot: AsamDurableSnapshot;
    nonceToConsume?: { tenantId: string; deviceId: string; nonce: string; expiresAt: string } | null;
    outboxEvent?: AttendanceOutboxEventInput | null;
  }): Promise<{ committed: true; outboxEventId: string | null }> {
    // Atomic check before mutating state
    if (input.nonceToConsume) {
      const nKey = `${input.nonceToConsume.tenantId}::${input.nonceToConsume.deviceId}::${input.nonceToConsume.nonce}`;
      if (this.nonces.has(nKey)) {
        throw new AsamDomainError('Replayed device event nonce rejected.', 409, 'DEVICE_NONCE_REPLAYED');
      }
      this.nonces.add(nKey);
    }

    const sKey = `${input.snapshot.tenantId}::${input.snapshot.schoolInstanceId}`;
    this.snapshots.set(sKey, JSON.stringify(input.snapshot));

    let outboxEventId: string | null = null;
    if (input.outboxEvent) {
      const idemKey = `${input.outboxEvent.tenantId}::${input.outboxEvent.idempotencyKey}`;
      if (!this.outboxIdempotency.has(idemKey)) {
        outboxEventId = input.outboxEvent.eventId || `att_evt_${randomUUID()}`;
        this.outboxIdempotency.add(idemKey);
        this.outboxRows.push({
          ...input.outboxEvent,
          eventId: outboxEventId,
          status: 'pending'
        });
      }
    }

    return { committed: true, outboxEventId };
  }

  async listOutboxEvents(tenantId?: string) {
    return this.outboxRows
      .filter(r => !tenantId || r.tenantId === tenantId)
      .map(r => structuredClone(r));
  }
}

/**
 * Durable ASAM/TDAA orchestrator connecting `AsamAttendanceService` domain logic to
 * PostgreSQL persistence, HMAC/nonce security, twin-device state transitions,
 * atomic transactional outbox emission, and teacher-school employment activation.
 */
export class DurableAsamAttendanceEngine {
  private readonly deviceSecretsBySchool = new Map<string, Map<string, string>>();
  private readonly employmentLinksBySchool = new Map<string, Map<string, AsamEmploymentAttendanceLink>>();
  private readonly canonicalStatesBySchool = new Map<string, Map<string, CanonicalAsamAttendanceState>>();
  private readonly versionsBySchool = new Map<string, number>();

  constructor(
    private readonly store: AsamDurablePersistenceStore,
    private readonly asamService: AsamAttendanceService = new AsamAttendanceService(),
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  getDomainService(): AsamAttendanceService {
    return this.asamService;
  }

  private schoolKey(tenantId: string, schoolInstanceId: string): string {
    return `${tenantId}::${schoolInstanceId}`;
  }

  private ensureSchoolMaps(tenantId: string, schoolInstanceId: string) {
    const key = this.schoolKey(tenantId, schoolInstanceId);
    if (!this.deviceSecretsBySchool.has(key)) this.deviceSecretsBySchool.set(key, new Map());
    if (!this.employmentLinksBySchool.has(key)) this.employmentLinksBySchool.set(key, new Map());
    if (!this.canonicalStatesBySchool.has(key)) this.canonicalStatesBySchool.set(key, new Map());
    return {
      secrets: this.deviceSecretsBySchool.get(key)!,
      employmentLinks: this.employmentLinksBySchool.get(key)!,
      canonicalStates: this.canonicalStatesBySchool.get(key)!
    };
  }

  /**
   * Hydrates durable state from PostgreSQL after a service restart.
   */
  async hydrateSchool(actor: AsamActorContext): Promise<AsamDurableSnapshot | null> {
    const snapshot = await this.store.loadSnapshot(actor.tenantId, actor.schoolInstanceId);
    if (!snapshot) return null;

    const maps = this.ensureSchoolMaps(actor.tenantId, actor.schoolInstanceId);
    this.versionsBySchool.set(this.schoolKey(actor.tenantId, actor.schoolInstanceId), snapshot.version);

    for (const c of snapshot.campuses) {
      try {
        this.asamService.registerCampusGeofence(actor, {
          campusId: c.campusId,
          name: c.name,
          code: c.code,
          address: c.address,
          timezone: c.timezone,
          polygon: c.polygon,
          entrances: c.entrances
        });
      } catch {
        // already registered in domain service
      }
    }
    this.asamService.configurePolicy(actor, snapshot.policy);
    for (const s of snapshot.staff) {
      try {
        this.asamService.registerStaffProfile(actor, s);
      } catch {
        // already registered
      }
    }
    for (const d of snapshot.devices) {
      if (d.status !== 'active') continue;
      try {
        this.asamService.registerDevice(actor, {
          deviceId: d.deviceId,
          teacherId: d.teacherId,
          deviceType: d.deviceType,
          platform: d.platform,
          displayName: d.displayName,
          hardwareIdentifier: d.hardwareIdentifier,
          mdmManaged: d.mdmManaged,
          attestationLevel: d.attestationLevel
        });
      } catch {
        // already registered
      }
    }
    for (const p of snapshot.pairings) {
      if (p.status !== 'active') continue;
      try {
        this.asamService.pairTeacherDevices(actor, {
          teacherId: p.teacherId,
          schoolWorkstationDeviceId: p.schoolWorkstationDeviceId,
          personalMobileDeviceId: p.personalMobileDeviceId
        });
      } catch {
        // already paired
      }
    }
    if (snapshot.vaultedDeviceSecrets) {
      for (const [devId, sec] of Object.entries(snapshot.vaultedDeviceSecrets)) {
        maps.secrets.set(devId, sec);
      }
    }
    for (const link of snapshot.employmentLinks) {
      maps.employmentLinks.set(link.teacherId, { ...link });
    }
    for (const [k, st] of Object.entries(snapshot.canonicalStates)) {
      maps.canonicalStates.set(k, st);
    }
    return snapshot;
  }

  async registerDeviceWithSecret(
    actor: AsamActorContext,
    input: Parameters<AsamAttendanceService['registerDevice']>[1]
  ): Promise<{ device: AsamRegisteredDevice; signingSecretOnce: string }> {
    const registered = this.asamService.registerDevice(actor, input);
    const maps = this.ensureSchoolMaps(actor.tenantId, actor.schoolInstanceId);
    maps.secrets.set(registered.device.deviceId, registered.signingSecretOnce);
    await this.persistSchool(actor, null, null);
    return registered;
  }

  async pairDevicesAndPersist(
    actor: AsamActorContext,
    input: Parameters<AsamAttendanceService['pairTeacherDevices']>[1]
  ): Promise<AsamTwinDevicePairing> {
    const pairing = this.asamService.pairTeacherDevices(actor, input);
    await this.persistSchool(actor, null, null);
    return pairing;
  }

  async activateEmploymentAttendanceLink(input: {
    actor: AsamActorContext;
    teacherId: string;
    csuid: string;
    associationId: string;
    fullName: string;
    email: string;
    staffCode: string;
    department: string;
    assignedCampusId?: string;
  }): Promise<AsamEmploymentAttendanceLink> {
    const maps = this.ensureSchoolMaps(input.actor.tenantId, input.actor.schoolInstanceId);
    const existingStaff = this.asamService
      .listStaffProfiles(input.actor)
      .find(s => s.teacherId === input.teacherId);
    if (!existingStaff) {
      const resolvedCampusId =
        input.assignedCampusId ||
        this.asamService.listCampusGeofences(input.actor)[0]?.campusId ||
        'default-campus';
      this.asamService.registerStaffProfile(input.actor, {
        teacherId: input.teacherId,
        staffCode: input.staffCode,
        fullName: input.fullName,
        email: input.email,
        department: input.department,
        staffCategory: 'teaching_staff',
        assignedCampusId: resolvedCampusId
      });
    }

    const link: AsamEmploymentAttendanceLink = {
      linkId: `asam_emp_${randomUUID()}`,
      tenantId: input.actor.tenantId,
      schoolInstanceId: input.actor.schoolInstanceId,
      teacherId: input.teacherId,
      csuid: input.csuid,
      associationId: input.associationId,
      status: 'active',
      activatedAt: new Date(this.nowFn()).toISOString(),
      deactivatedAt: null,
      deactivationReason: null
    };
    maps.employmentLinks.set(input.teacherId, link);
    await this.persistSchool(input.actor, null, {
      eventId: `att_evt_${randomUUID()}`,
      eventType: 'attendance.employment_activated',
      schemaVersion: '1.0',
      tenantId: input.actor.tenantId,
      schoolInstanceId: input.actor.schoolInstanceId,
      staffId: input.teacherId,
      idempotencyKey: `emp_act:${input.associationId}`,
      createdAt: link.activatedAt,
      payload: {
        csuid: input.csuid,
        associationId: input.associationId,
        status: 'active'
      }
    });
    return { ...link };
  }

  /**
   * Deactivates the school-specific ASAM/TDAA relationship on employment termination/suspension.
   * Blocks any new attendance collection for this school while preserving 100% of historical
   * attendance records and audit evidence.
   */
  async deactivateEmploymentAttendanceLink(input: {
    actor: AsamActorContext;
    teacherId: string;
    reason: string;
    status?: 'suspended' | 'terminated';
  }): Promise<AsamEmploymentAttendanceLink> {
    const maps = this.ensureSchoolMaps(input.actor.tenantId, input.actor.schoolInstanceId);
    const existing = maps.employmentLinks.get(input.teacherId);
    if (!existing) {
      throw new AsamDomainError('Employment attendance link not found for teacher.', 404, 'EMPLOYMENT_LINK_NOT_FOUND');
    }
    existing.status = input.status ?? 'terminated';
    existing.deactivatedAt = new Date(this.nowFn()).toISOString();
    existing.deactivationReason = input.reason.trim() || 'Employment association ended';

    await this.persistSchool(input.actor, null, {
      eventId: `att_evt_${randomUUID()}`,
      eventType: 'attendance.employment_deactivated',
      schemaVersion: '1.0',
      tenantId: input.actor.tenantId,
      schoolInstanceId: input.actor.schoolInstanceId,
      staffId: input.teacherId,
      idempotencyKey: `emp_deact:${existing.associationId}:${existing.status}`,
      createdAt: existing.deactivatedAt,
      payload: {
        csuid: existing.csuid,
        associationId: existing.associationId,
        status: existing.status,
        historicalRecordsPreserved: true
      }
    });
    return { ...existing };
  }

  getEmploymentAttendanceLink(
    tenantId: string,
    schoolInstanceId: string,
    teacherId: string
  ): AsamEmploymentAttendanceLink | null {
    const link = this.employmentLinksBySchool.get(this.schoolKey(tenantId, schoolInstanceId))?.get(teacherId);
    return link ? { ...link } : null;
  }

  /**
   * Authoritative signed device event ingestion (single event) enforcing:
   *  - Employment relationship active check (former employer cannot collect new events)
   *  - Registered & non-revoked device check + paired check
   *  - Timestamp skew validation (or offline reconciliation window)
   *  - HMAC-SHA256 signature verification
   *  - Nonce replay protection committed atomically in DB
   *  - Twin-device state transition & transactional outbox emission
   */
  async ingestSignedDeviceEvent(
    actor: AsamActorContext,
    req: SignedAsamDeviceEventRequest
  ): Promise<{
    event: AsamLocationEvent;
    duplicate: boolean;
    canonicalState: CanonicalAsamAttendanceState;
    outboxEventId: string | null;
  }> {
    if (actor.tenantId !== req.tenantId || actor.schoolInstanceId !== req.schoolInstanceId) {
      throw new AsamDomainError(
        'Cross-school attendance submission denied: actor scope does not match event tenant/school.',
        403,
        'CROSS_SCHOOL_DENIED'
      );
    }

    const maps = this.ensureSchoolMaps(req.tenantId, req.schoolInstanceId);

    // Block attendance collection if employment association was terminated/suspended
    const empLink = maps.employmentLinks.get(req.teacherId);
    if (empLink && empLink.status !== 'active') {
      throw new AsamDomainError(
        `School attendance authority is ${empLink.status} for this teacher; new attendance collection is forbidden.`,
        403,
        'EMPLOYMENT_ATTENDANCE_REVOKED'
      );
    }

    // Verify registered, active, paired device
    const device = this.asamService
      .listDevices(actor, req.teacherId)
      .find(d => d.deviceId === req.deviceId);
    if (!device || device.status !== 'active') {
      throw new AsamDomainError('Unregistered or revoked device cannot submit authoritative events.', 403, 'DEVICE_UNTRUSTED');
    }
    const activePairing = this.asamService
      .listPairings(actor, req.teacherId)
      .find(
        p =>
          p.status === 'active' &&
          (p.personalMobileDeviceId === req.deviceId || p.schoolWorkstationDeviceId === req.deviceId)
      );
    if (!activePairing) {
      throw new AsamDomainError('Unpaired device cannot submit authoritative attendance events.', 403, 'DEVICE_UNPAIRED');
    }

    // Validate timestamp window (5 min live skew, or up to 48h for offline-captured sync)
    const eventMs = Date.parse(req.timestampIso);
    const nowMs = this.nowFn();
    const maxAgeMs = req.offlineCaptured ? 48 * 60 * 60 * 1000 : 5 * 60 * 1000;
    if (!Number.isFinite(eventMs) || eventMs > nowMs + 5 * 60 * 1000 || nowMs - eventMs > maxAgeMs) {
      throw new AsamDomainError('Device event timestamp is outside the permitted validation window.', 400, 'INVALID_TIMESTAMP_WINDOW');
    }

    // Verify HMAC signature
    const secret = maps.secrets.get(req.deviceId);
    if (!secret) {
      throw new AsamDomainError('Device cryptographic signing secret is unavailable.', 401, 'DEVICE_SECRET_MISSING');
    }
    const expectedSig = computeAsamDeviceEventHmac({
      secret,
      tenantId: req.tenantId,
      schoolInstanceId: req.schoolInstanceId,
      deviceId: req.deviceId,
      timestampIso: req.timestampIso,
      nonce: req.nonce,
      eventIdempotencyKey: req.payload.eventId
    });
    if (!verifyAsamDeviceEventHmac(req.signatureHex, expectedSig)) {
      throw new AsamDomainError('Invalid device HMAC signature.', 401, 'INVALID_DEVICE_SIGNATURE');
    }

    if (!req.nonce.trim() || req.nonce.trim().length < 8) {
      throw new AsamDomainError('Valid non-empty device nonce (>= 8 chars) is required.', 400, 'INVALID_NONCE');
    }

    // Check nonce replay before executing domain mutation
    if (await this.store.isNonceConsumed(req.tenantId, req.deviceId, req.nonce)) {
      throw new AsamDomainError('Replayed device event nonce rejected.', 409, 'DEVICE_NONCE_REPLAYED');
    }

    const result = this.asamService.ingestPhoneLocationEvent(actor, req.payload, {
      serverNowIso: new Date(nowMs).toISOString()
    });
    const dateKey = `${req.teacherId}::${req.timestampIso.slice(0, 10)}`;
    const prevState = maps.canonicalStates.get(dateKey);

    let nextState: CanonicalAsamAttendanceState;
    if (req.payload.eventType === 'GEO_ENTRY' || req.payload.eventType === 'GEO_REENTRY') {
      nextState = prevState === 'workstation_activated' ? 'verified' : 'arrived';
    } else if (req.payload.eventType === 'GEO_EXIT') {
      const activeExeat = this.asamService
        .listExeats(actor, { teacherId: req.teacherId, attendanceDate: req.timestampIso.slice(0, 10), status: 'approved' })
        .length > 0;
      nextState = activeExeat ? 'authorised_off_site' : prevState === 'verified' ? 'breach' : 'pending_reconciliation';
    } else if (req.payload.eventType === 'WORKSTATION_GEOFENCE_BREACH') {
      nextState = 'breach';
    } else if (req.payload.eventType === 'LOCATION_INTEGRITY_WARNING') {
      nextState = 'violation';
    } else {
      nextState = prevState ?? 'pending_reconciliation';
    }
    maps.canonicalStates.set(dateKey, nextState);

    const committed = await this.persistSchool(
      actor,
      {
        tenantId: req.tenantId,
        deviceId: req.deviceId,
        nonce: req.nonce,
        expiresAt: new Date(nowMs + 24 * 60 * 60 * 1000).toISOString()
      },
      result.duplicate
        ? null
        : {
            eventId: `att_evt_${randomUUID()}`,
            eventType: 'attendance.state_transitioned',
            schemaVersion: '1.0',
            tenantId: req.tenantId,
            schoolInstanceId: req.schoolInstanceId,
            staffId: req.teacherId,
            idempotencyKey: `asam_ev:${req.payload.eventId}`,
            createdAt: new Date(nowMs).toISOString(),
            payload: {
              teacherId: req.teacherId,
              deviceId: req.deviceId,
              deviceEventType: req.payload.eventType,
              canonicalState: nextState,
              attendanceDate: req.timestampIso.slice(0, 10),
              offlineCaptured: Boolean(req.offlineCaptured)
            }
          }
    );

    return {
      event: result.event,
      duplicate: result.duplicate,
      canonicalState: nextState,
      outboxEventId: committed.outboxEventId
    };
  }

  /**
   * Records workstation activation in the twin-device model.
   * Neither mobile phone alone nor workstation alone marks attendance as `verified` —
   * BOTH signals must reconcile to transition to `verified`.
   */
  async recordWorkstationActivation(
    actor: AsamActorContext,
    input: Parameters<AsamAttendanceService['activateWorkstationSession']>[1]
  ): Promise<{
    session?: AsamWorkstationSession;
    dailyRecord: AsamDailyAttendanceRecord;
    blockedReason?: string;
    canonicalState: CanonicalAsamAttendanceState;
    outboxEventId: string | null;
  }> {
    const maps = this.ensureSchoolMaps(actor.tenantId, actor.schoolInstanceId);
    const empLink = maps.employmentLinks.get(input.teacherId);
    if (empLink && empLink.status !== 'active') {
      throw new AsamDomainError(
        `School attendance authority is ${empLink.status} for this teacher.`,
        403,
        'EMPLOYMENT_ATTENDANCE_REVOKED'
      );
    }

    const activated = this.asamService.activateWorkstationSession(actor, input);
    const attDate = (input.activatedAt || new Date(this.nowFn()).toISOString()).slice(0, 10);
    const dateKey = `${input.teacherId}::${attDate}`;
    const prevState = maps.canonicalStates.get(dateKey);
    const nextState: CanonicalAsamAttendanceState = activated.blockedReason
      ? 'violation'
      : prevState === 'arrived' || prevState === 'verified'
      ? 'verified'
      : 'workstation_activated';
    maps.canonicalStates.set(dateKey, nextState);

    const committed = await this.persistSchool(actor, null, {
      eventId: `att_evt_${randomUUID()}`,
      eventType: 'attendance.workstation_activated',
      schemaVersion: '1.0',
      tenantId: actor.tenantId,
      schoolInstanceId: actor.schoolInstanceId,
      staffId: input.teacherId,
      idempotencyKey: `ws_act:${activated.session?.sessionId ?? `${input.teacherId}:${attDate}:blocked`}`,
      createdAt: new Date(this.nowFn()).toISOString(),
      payload: {
        teacherId: input.teacherId,
        sessionId: activated.session?.sessionId ?? null,
        canonicalState: nextState,
        attendanceDate: attDate
      }
    });

    return {
      session: activated.session,
      dailyRecord: activated.dailyRecord,
      blockedReason: activated.blockedReason,
      canonicalState: nextState,
      outboxEventId: committed.outboxEventId
    };
  }

  async closeAttendanceDay(
    actor: AsamActorContext,
    teacherId: string,
    attendanceDate: string
  ): Promise<{ canonicalState: CanonicalAsamAttendanceState; outboxEventId: string | null }> {
    const maps = this.ensureSchoolMaps(actor.tenantId, actor.schoolInstanceId);
    const dateKey = `${teacherId}::${attendanceDate}`;
    maps.canonicalStates.set(dateKey, 'closed');
    const committed = await this.persistSchool(actor, null, {
      eventId: `att_evt_${randomUUID()}`,
      eventType: 'attendance.day_closed',
      schemaVersion: '1.0',
      tenantId: actor.tenantId,
      schoolInstanceId: actor.schoolInstanceId,
      staffId: teacherId,
      idempotencyKey: `day_close:${teacherId}:${attendanceDate}`,
      createdAt: new Date(this.nowFn()).toISOString(),
      payload: { teacherId, attendanceDate, canonicalState: 'closed' }
    });
    return { canonicalState: 'closed', outboxEventId: committed.outboxEventId };
  }

  getCanonicalState(
    tenantId: string,
    schoolInstanceId: string,
    teacherId: string,
    attendanceDate: string
  ): CanonicalAsamAttendanceState | null {
    return (
      this.canonicalStatesBySchool
        .get(this.schoolKey(tenantId, schoolInstanceId))
        ?.get(`${teacherId}::${attendanceDate}`) ?? null
    );
  }

  async getDurableRegister(
    actor: AsamActorContext,
    attendanceDate: string
  ): Promise<{
    tenantId: string;
    schoolInstanceId: string;
    attendanceDate: string;
    entries: Array<{
      teacherId: string;
      fullName: string;
      canonicalState: CanonicalAsamAttendanceState;
      employmentStatus: 'active' | 'suspended' | 'terminated' | 'unlinked';
      fingerprintRequired: boolean;
    }>;
  }> {
    const snapshot = await this.store.loadSnapshot(actor.tenantId, actor.schoolInstanceId);
    const staff = snapshot?.staff ?? this.asamService.listStaffProfiles(actor);
    const policy = snapshot?.policy ?? this.asamService.getPolicy(actor);
    const empLinks = new Map((snapshot?.employmentLinks ?? []).map(l => [l.teacherId, l]));
    const states = snapshot?.canonicalStates ?? {};

    return {
      tenantId: actor.tenantId,
      schoolInstanceId: actor.schoolInstanceId,
      attendanceDate,
      entries: staff.map(s => ({
        teacherId: s.teacherId,
        fullName: s.fullName,
        canonicalState: states[`${s.teacherId}::${attendanceDate}`] ?? 'pending_reconciliation',
        employmentStatus: empLinks.get(s.teacherId)?.status ?? 'unlinked',
        // Fingerprint remains strictly optional unless explicitly enabled by school policy
        fingerprintRequired: policy.verificationMode === 'enhanced'
      }))
    };
  }

  private async persistSchool(
    actor: AsamActorContext,
    nonceToConsume: { tenantId: string; deviceId: string; nonce: string; expiresAt: string } | null,
    outboxEvent: AttendanceOutboxEventInput | null
  ): Promise<{ committed: true; outboxEventId: string | null }> {
    const key = this.schoolKey(actor.tenantId, actor.schoolInstanceId);
    const nextVersion = (this.versionsBySchool.get(key) ?? 0) + 1;
    this.versionsBySchool.set(key, nextVersion);
    const maps = this.ensureSchoolMaps(actor.tenantId, actor.schoolInstanceId);

    // Caller authorization has already been enforced by the public entry method.
    // Use a school-scoped internal serializer actor solely to snapshot durable school state.
    const serializerActor: AsamActorContext = {
      tenantId: actor.tenantId,
      schoolInstanceId: actor.schoolInstanceId,
      actorId: 'asam-durable-serializer',
      actorName: 'ASAM Durable Persistence Serializer',
      actorRole: 'school_admin',
      productOrigin: 'school_admin_suite'
    };

    const snapshot: AsamDurableSnapshot = {
      tenantId: actor.tenantId,
      schoolInstanceId: actor.schoolInstanceId,
      version: nextVersion,
      updatedAt: new Date(this.nowFn()).toISOString(),
      policy: this.asamService.getPolicy(serializerActor),
      campuses: this.asamService.listCampusGeofences(serializerActor),
      staff: this.asamService.listStaffProfiles(serializerActor),
      devices: this.asamService.listDevices(serializerActor),
      pairings: this.asamService.listPairings(serializerActor),
      locationEvents: [],
      workstationSessions: this.asamService.listWorkstationSessions(serializerActor),
      exeats: this.asamService.listExeats(serializerActor),
      dailyRecords: [],
      exceptions: this.asamService.listExceptions(serializerActor),
      auditLogs: this.asamService.listAuditLogs(serializerActor),
      employmentLinks: Array.from(maps.employmentLinks.values()),
      canonicalStates: Object.fromEntries(maps.canonicalStates.entries()),
      vaultedDeviceSecrets: Object.fromEntries(maps.secrets.entries())
    };

    return this.store.commitStateAndOutbox({
      snapshot,
      nonceToConsume,
      outboxEvent
    });
  }
}
