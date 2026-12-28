/**
 * Phase 3 — Transactional Attendance Outbox, Pub/Sub Dispatcher & Independent CMAG Consumer.
 *
 * Architecture & Security Invariants:
 *  - Attendance state changes and outbox intents commit atomically in PostgreSQL.
 *  - Events are NEVER published to Pub/Sub before their source database transaction commits.
 *  - Pub/Sub is strictly an event transport, NEVER the authoritative attendance database.
 *  - Derived minimal topic/subscription inventory:
 *      * Topic:        `curriculum-attendance-events`
 *      * Subscription: `curriculum-attendance-cmag-notifications-sub`
 *      * Dead-letter:  `curriculum-attendance-events-dlq`
 *  - The independent CMAG consumer receives ONLY authorized notification fields, enforces
 *    school communication policy & recipient consent, suppresses duplicates, dispatches
 *    through the WhatsApp/CMAG provider port (never from inside the attendance DB transaction),
 *    and CANNOT mutate authoritative attendance records.
 */

import { randomUUID } from 'node:crypto';

export const ATTENDANCE_PUBSUB_TOPICS = Object.freeze({
  attendanceEvents: 'curriculum-attendance-events',
  attendanceEventsDlq: 'curriculum-attendance-events-dlq'
});

export const ATTENDANCE_PUBSUB_SUBSCRIPTIONS = Object.freeze({
  cmagNotifications: 'curriculum-attendance-cmag-notifications-sub'
});

export type AttendanceOutboxStatus = 'pending' | 'leased' | 'published' | 'dead_letter';

export interface AttendanceOutboxEventInput {
  eventId?: string;
  eventType:
    | 'attendance.state_transitioned'
    | 'attendance.workstation_activated'
    | 'attendance.day_closed'
    | 'attendance.employment_activated'
    | 'attendance.employment_deactivated';
  schemaVersion: '1.0';
  tenantId: string;
  schoolInstanceId: string;
  staffId: string;
  idempotencyKey: string;
  createdAt: string;
  payload: Record<string, unknown>;
}

export interface AttendanceOutboxRecord extends AttendanceOutboxEventInput {
  eventId: string;
  status: AttendanceOutboxStatus;
  retryCount: number;
  maxRetries: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  lastError: string | null;
  publishedAt: string | null;
  deadLetteredAt: string | null;
}

export interface PubSubPublishedEnvelope {
  messageId: string;
  topic: string;
  attributes: Record<string, string>;
  data: {
    eventId: string;
    eventType: AttendanceOutboxEventInput['eventType'];
    schemaVersion: '1.0';
    tenantId: string;
    schoolInstanceId: string;
    staffId: string;
    createdAt: string;
    payload: Record<string, unknown>;
  };
}

export interface PubSubPublisherPort {
  publish(topic: string, envelope: Omit<PubSubPublishedEnvelope, 'messageId'>): Promise<{ messageId: string }>;
}

export interface OutboxRepositoryPort {
  claimPendingBatch(workerId: string, batchSize: number, leaseDurationMs: number, nowMs: number): Promise<AttendanceOutboxRecord[]>;
  markPublished(eventId: string, workerId: string, publishedAtIso: string): Promise<void>;
  recordPublishFailure(eventId: string, workerId: string, errorMessage: string, nowMs: number): Promise<AttendanceOutboxRecord>;
}

/**
 * In-memory outbox repository mirroring PostgreSQL `production.asam_attendance_outbox_events`
 * transactional lease & dead-letter semantics for tests and local verification.
 */
export class InMemoryAttendanceOutboxRepository implements OutboxRepositoryPort {
  private readonly rows = new Map<string, AttendanceOutboxRecord>();
  private readonly idempotencyKeys = new Set<string>();

  enqueueCommitted(input: AttendanceOutboxEventInput, maxRetries = 3): AttendanceOutboxRecord | null {
    const key = `${input.tenantId}::${input.idempotencyKey}`;
    if (this.idempotencyKeys.has(key)) return null;
    this.idempotencyKeys.add(key);

    const record: AttendanceOutboxRecord = {
      ...input,
      eventId: input.eventId || `att_evt_${randomUUID()}`,
      status: 'pending',
      retryCount: 0,
      maxRetries,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: null,
      publishedAt: null,
      deadLetteredAt: null
    };
    this.rows.set(record.eventId, record);
    return structuredClone(record);
  }

  async claimPendingBatch(
    workerId: string,
    batchSize: number,
    leaseDurationMs: number,
    nowMs: number
  ): Promise<AttendanceOutboxRecord[]> {
    const claimed: AttendanceOutboxRecord[] = [];
    for (const row of this.rows.values()) {
      if (claimed.length >= batchSize) break;
      const leaseExpired =
        row.status === 'leased' && row.leaseExpiresAt !== null && Date.parse(row.leaseExpiresAt) <= nowMs;
      if (row.status === 'pending' || leaseExpired) {
        row.status = 'leased';
        row.leaseOwner = workerId;
        row.leaseExpiresAt = new Date(nowMs + leaseDurationMs).toISOString();
        claimed.push(structuredClone(row));
      }
    }
    return claimed;
  }

  async markPublished(eventId: string, workerId: string, publishedAtIso: string): Promise<void> {
    const row = this.rows.get(eventId);
    if (!row || row.leaseOwner !== workerId) return;
    row.status = 'published';
    row.publishedAt = publishedAtIso;
    row.leaseOwner = null;
    row.leaseExpiresAt = null;
  }

  async recordPublishFailure(
    eventId: string,
    workerId: string,
    errorMessage: string,
    nowMs: number
  ): Promise<AttendanceOutboxRecord> {
    const row = this.rows.get(eventId);
    if (!row || row.leaseOwner !== workerId) {
      throw new Error(`Outbox lease ownership mismatch for event '${eventId}'.`);
    }
    row.retryCount += 1;
    row.lastError = errorMessage;
    row.leaseOwner = null;
    row.leaseExpiresAt = null;
    if (row.retryCount >= row.maxRetries) {
      row.status = 'dead_letter';
      row.deadLetteredAt = new Date(nowMs).toISOString();
    } else {
      row.status = 'pending';
    }
    return structuredClone(row);
  }

  listAll(): AttendanceOutboxRecord[] {
    return Array.from(this.rows.values()).map(r => structuredClone(r));
  }
}

/**
 * Outbox dispatcher publishing committed attendance events to Pub/Sub with lease ownership,
 * retry handling, and dead-letter routing.
 */
export class AttendanceOutboxDispatcher {
  constructor(
    private readonly outboxRepo: OutboxRepositoryPort,
    private readonly publisher: PubSubPublisherPort,
    private readonly workerId: string = `outbox-worker-${randomUUID().slice(0, 8)}`,
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  async dispatchBatch(batchSize = 25, leaseDurationMs = 30_000): Promise<{
    claimed: number;
    published: number;
    failed: number;
    deadLettered: number;
  }> {
    const nowMs = this.nowFn();
    const claimed = await this.outboxRepo.claimPendingBatch(this.workerId, batchSize, leaseDurationMs, nowMs);
    let published = 0;
    let failed = 0;
    let deadLettered = 0;

    for (const row of claimed) {
      const envelope: Omit<PubSubPublishedEnvelope, 'messageId'> = {
        topic: ATTENDANCE_PUBSUB_TOPICS.attendanceEvents,
        attributes: {
          eventId: row.eventId,
          eventType: row.eventType,
          schemaVersion: row.schemaVersion,
          tenantId: row.tenantId,
          schoolInstanceId: row.schoolInstanceId,
          correlationId: row.idempotencyKey
        },
        data: {
          eventId: row.eventId,
          eventType: row.eventType,
          schemaVersion: row.schemaVersion,
          tenantId: row.tenantId,
          schoolInstanceId: row.schoolInstanceId,
          staffId: row.staffId,
          createdAt: row.createdAt,
          payload: row.payload
        }
      };

      try {
        await this.publisher.publish(ATTENDANCE_PUBSUB_TOPICS.attendanceEvents, envelope);
        await this.outboxRepo.markPublished(row.eventId, this.workerId, new Date(this.nowFn()).toISOString());
        published += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Pub/Sub publish failure';
        const updated = await this.outboxRepo.recordPublishFailure(row.eventId, this.workerId, msg, this.nowFn());
        failed += 1;
        if (updated.status === 'dead_letter') {
          deadLettered += 1;
          await this.publisher
            .publish(ATTENDANCE_PUBSUB_TOPICS.attendanceEventsDlq, {
              ...envelope,
              topic: ATTENDANCE_PUBSUB_TOPICS.attendanceEventsDlq,
              attributes: { ...envelope.attributes, deadLetterReason: msg }
            })
            .catch(() => {});
        }
      }
    }

    return { claimed: claimed.length, published, failed, deadLettered };
  }
}

export interface CmagSchoolNotificationPolicy {
  readonly tenantId: string;
  readonly schoolInstanceId: string;
  readonly whatsappEnabled: boolean;
  readonly recipientPhone: string;
  readonly consentVerified: boolean;
  readonly allowedEventTypes: readonly AttendanceOutboxEventInput['eventType'][];
}

export interface CmagWhatsAppDispatchPort {
  sendAttendanceNotification(input: {
    tenantId: string;
    schoolInstanceId: string;
    recipientPhone: string;
    message: string;
    idempotencyKey: string;
  }): Promise<{ providerMessageId: string }>;
}

/**
 * Independent read-only CMAG Attendance Notification Consumer.
 * - Receives ONLY authorized Pub/Sub attendance event envelopes.
 * - Suppresses duplicate deliveries by `eventId`.
 * - Enforces school communication policy and recipient consent.
 * - Structurally holds NO reference to authoritative attendance repositories (cannot alter records).
 */
export class CmagAttendanceNotificationConsumer {
  private readonly processedEventIds = new Set<string>();
  private readonly deliveryLog: Array<{
    eventId: string;
    tenantId: string;
    outcome: 'delivered' | 'duplicate_suppressed' | 'blocked_policy_or_consent' | 'failed';
    providerMessageId: string | null;
    reason: string;
  }> = [];

  constructor(
    private readonly resolvePolicy: (
      tenantId: string,
      schoolInstanceId: string
    ) => Promise<CmagSchoolNotificationPolicy | null>,
    private readonly whatsAppPort: CmagWhatsAppDispatchPort
  ) {}

  async handleMessage(envelope: PubSubPublishedEnvelope): Promise<{
    ack: boolean;
    outcome: 'delivered' | 'duplicate_suppressed' | 'blocked_policy_or_consent' | 'failed';
    providerMessageId: string | null;
  }> {
    const { eventId, eventType, tenantId, schoolInstanceId, staffId, payload } = envelope.data;

    if (this.processedEventIds.has(eventId)) {
      this.deliveryLog.push({
        eventId,
        tenantId,
        outcome: 'duplicate_suppressed',
        providerMessageId: null,
        reason: 'Duplicate Pub/Sub delivery suppressed by eventId.'
      });
      return { ack: true, outcome: 'duplicate_suppressed', providerMessageId: null };
    }

    const policy = await this.resolvePolicy(tenantId, schoolInstanceId);
    if (
      !policy ||
      !policy.whatsappEnabled ||
      !policy.consentVerified ||
      !policy.allowedEventTypes.includes(eventType)
    ) {
      this.processedEventIds.add(eventId);
      this.deliveryLog.push({
        eventId,
        tenantId,
        outcome: 'blocked_policy_or_consent',
        providerMessageId: null,
        reason: 'Blocked by school communication policy or missing recipient consent.'
      });
      return { ack: true, outcome: 'blocked_policy_or_consent', providerMessageId: null };
    }

    const stateLabel = String(payload.canonicalState ?? payload.status ?? 'updated');
    const message = `Attendance update (${eventType}) for staff ${staffId}: status is now ${stateLabel}.`;

    try {
      const dispatched = await this.whatsAppPort.sendAttendanceNotification({
        tenantId,
        schoolInstanceId,
        recipientPhone: policy.recipientPhone,
        message,
        idempotencyKey: `cmag_att:${eventId}`
      });
      this.processedEventIds.add(eventId);
      this.deliveryLog.push({
        eventId,
        tenantId,
        outcome: 'delivered',
        providerMessageId: dispatched.providerMessageId,
        reason: 'Delivered via CMAG WhatsApp channel.'
      });
      return { ack: true, outcome: 'delivered', providerMessageId: dispatched.providerMessageId };
    } catch (err) {
      this.deliveryLog.push({
        eventId,
        tenantId,
        outcome: 'failed',
        providerMessageId: null,
        reason: err instanceof Error ? err.message : 'WhatsApp delivery failed'
      });
      // Nack so Pub/Sub retries with backoff
      return { ack: false, outcome: 'failed', providerMessageId: null };
    }
  }

  getDeliveryLog() {
    return this.deliveryLog.map(entry => ({ ...entry }));
  }
}
