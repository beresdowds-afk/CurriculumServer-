import type { DatabaseClient } from '../db/postgres';
import type { GatewayChannel } from './types';
import { getCommercialPlatformEngine, type CommercialPlatformEngine } from '../commercial/commercialPlatformEngine';
import {
  getPaygServiceBillingEngine,
  type PaygServiceBillingEngine,
  type SmsDestinationCategory,
  type WhatsAppBillingCategory
} from '../billing/paygServiceBillingEngine';

import {
  isDurablePersistenceUnavailableError,
  SAFE_DURABLE_PERSISTENCE_CLIENT_MESSAGE,
  sanitizeClientErrorMessage
} from '../security/httpErrorMapper';

export interface CmagUsageRecordParams {
  tenantId: string;
  applicationId: string;
  outboxId?: string | null;
  providerId?: string | null;
  providerMessageId?: string | null;
  channel: GatewayChannel | string;
  classification: string;
  phase: 'dispatched' | 'delivered' | 'failed';
  sentDelta: number;
  deliveredDelta: number;
  failedDelta: number;
  providerCostMinor: number;
  currency: string;
  idempotencyKey: string;
  billableToCommercialEngine?: boolean;
}

export interface CmagCommercialPersistenceFailureContext {
  target: 'commercial_engine' | 'payg_engine';
  tenantId: string;
  applicationId: string;
  channel: string;
  phase: 'dispatched' | 'delivered' | 'failed';
  idempotencyKey: string;
  errorCode: string;
  errorMessage: string;
  isDurablePersistenceUnavailable: boolean;
  reconciliationRequired: true;
}

export interface CmagUsageBridgeOptions {
  onCommercialPersistenceError?: (ctx: CmagCommercialPersistenceFailureContext) => void;
}

export interface CmagUsageRecordResult {
  insertedEvent: boolean;
  dailyAggregated: boolean;
  legacySynced: boolean;
  commercialEventId?: string;
  commercialDuplicate?: boolean;
  commercialPersistenceFailed?: boolean;
  commercialPersistenceErrorCode?: string;
  commercialPersistenceErrorMessage?: string;
  paygPersistenceFailed?: boolean;
  paygPersistenceErrorCode?: string;
  paygPersistenceErrorMessage?: string;
  reconciliationRequired?: boolean;
}

function extractSafePersistenceFailure(
  err: unknown,
  fallbackCode: string
): {
  errorCode: string;
  errorMessage: string;
  isDurablePersistenceUnavailable: boolean;
} {
  if (isDurablePersistenceUnavailableError(err)) {
    return {
      errorCode: 'DURABLE_PERSISTENCE_UNAVAILABLE',
      errorMessage: SAFE_DURABLE_PERSISTENCE_CLIENT_MESSAGE,
      isDurablePersistenceUnavailable: true
    };
  }
  const candidateCode =
    typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code.trim()
      : '';
  const errorCode = /^[A-Z0-9_]{2,64}$/.test(candidateCode) ? candidateCode : fallbackCode;
  const rawMessage = err instanceof Error ? err.message : '';
  const redactedMessage = rawMessage
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/(?:api[_-]?key|secret|token|password)\s*[:=]\s*\S+/gi, '[REDACTED]')
    .slice(0, 200);
  const errorMessage = sanitizeClientErrorMessage(
    redactedMessage,
    'Commercial usage persistence failed; reconciliation required.'
  );
  return {
    errorCode,
    errorMessage,
    isDurablePersistenceUnavailable: false
  };
}

function notifyCommercialPersistenceFailure(
  ctx: CmagCommercialPersistenceFailureContext,
  options?: CmagUsageBridgeOptions
): void {
  console.warn(
    `[CmagCommercialUsageBridge] Nonblocking ${ctx.target} persistence failure ` +
      `code=${ctx.errorCode} tenantId=${ctx.tenantId} channel=${ctx.channel} ` +
      `phase=${ctx.phase} idempotencyKey=${ctx.idempotencyKey} reconciliationRequired=true`
  );
  if (options?.onCommercialPersistenceError) {
    try {
      options.onCommercialPersistenceError(ctx);
    } catch {
      // Never allow an observability callback to block message delivery
    }
  }
}

function mapChannelToCommercialService(
  channel: string,
  classification: string
): { serviceId: string; meterId: string; unit: string } {
  const normalizedChannel = String(channel || '').toLowerCase();
  const normalizedClass = String(classification || '').toLowerCase();
  if (normalizedClass.includes('otp') || normalizedClass.includes('auth')) {
    return { serviceId: 'COMM_OTP_VERIFICATION', meterId: 'meter_cmag_otp', unit: 'otp_message' };
  }
  if (normalizedChannel === 'whatsapp') {
    return { serviceId: 'COMM_WHATSAPP_BUSINESS', meterId: 'meter_cmag_whatsapp', unit: 'whatsapp_message' };
  }
  if (normalizedChannel === 'email') {
    return { serviceId: 'COMM_EMAIL_DELIVERY', meterId: 'meter_cmag_email', unit: 'email_message' };
  }
  return { serviceId: 'COMM_SMS_STANDARD', meterId: 'meter_cmag_sms', unit: 'sms_message' };
}

/**
 * PR 3 — Authoritative CMAG Schema Alignment & Commercial Usage Bridge.
 *
 * 1. Inserts an idempotent event-level row into `production.cmag_usage_events`
 *    (UNIQUE `(tenant_id, idempotency_key)`).
 * 2. Only when the event is genuinely new (not a duplicate retry/replay), upserts
 *    the authoritative daily aggregate in `production.cmag_usage_daily` AND preserves
 *    non-destructive compatibility in `production.cmag_usage_records`.
 * 3. Feeds the commercial usage metering engine (`billing.commercial_usage_events`)
 *    idempotently, ensuring failed messages are explicitly recorded as
 *    `failed_non_billable` and never charged to a school wallet or invoice.
 * 4. Commercial/PAYG persistence failures are nonblocking so message delivery
 *    is never interrupted, while emitting structured observability metadata,
 *    a safe warning log, and an optional reconciliation hook.
 */
export async function recordIdempotentCmagUsage(
  client: DatabaseClient,
  params: CmagUsageRecordParams,
  commercialEngine?: CommercialPlatformEngine,
  paygEngine?: PaygServiceBillingEngine,
  options?: CmagUsageBridgeOptions
): Promise<CmagUsageRecordResult> {
  const eventType =
    params.phase === 'delivered'
      ? 'message_delivered'
      : params.phase === 'failed'
        ? 'message_failed'
        : 'message_sent';

  let insertedEvent = true;
  let dailyAggregated = false;
  let legacySynced = false;

  // Step 1: Event-level idempotent insert (`production.cmag_usage_events`)
  try {
    const eventInsert = await client.query<{ id: string }>(
      `INSERT INTO production.cmag_usage_events (
         tenant_id, application_id, outbox_id, idempotency_key,
         channel, classification, provider_id, provider_message_id,
         event_type, units, provider_cost_minor, currency, billable, billing_status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, $10, $11, $12, $13)
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [
        params.tenantId,
        params.applicationId || 'app_curriculum_flow',
        params.outboxId ?? null,
        params.idempotencyKey,
        params.channel,
        params.classification || 'transactional',
        params.providerId ?? null,
        params.providerMessageId ?? null,
        eventType,
        Math.max(0, Math.round(params.providerCostMinor || 0)),
        params.currency || 'NGN',
        params.phase !== 'failed',
        params.phase === 'failed' ? 'non_billable' : 'recorded'
      ]
    );
    insertedEvent = (eventInsert.rowCount ?? eventInsert.rows.length) > 0;
  } catch (err: unknown) {
    const msg = String((err instanceof Error ? err.message : String(err)) || '');
    if (!/cmag_usage_events|unsupported|does not exist/i.test(msg)) {
      throw err;
    }
    insertedEvent = true;
  }

  // Duplicate retry / webhook replay: do NOT double-increment daily aggregates or billing!
  if (!insertedEvent) {
    return {
      insertedEvent: false,
      dailyAggregated: false,
      legacySynced: false,
      commercialDuplicate: true
    };
  }

  // Step 2: Authoritative daily aggregate (`production.cmag_usage_daily`)
  try {
    await client.query(
      `INSERT INTO production.cmag_usage_daily (
         tenant_id, application_id, usage_date, channel, classification,
         sent_count, delivered_count, failed_count, cost_minor, currency
       ) VALUES ($1, $2, CURRENT_DATE, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (tenant_id, application_id, usage_date, channel, classification) DO UPDATE SET
         sent_count = production.cmag_usage_daily.sent_count + EXCLUDED.sent_count,
         delivered_count = production.cmag_usage_daily.delivered_count + EXCLUDED.delivered_count,
         failed_count = production.cmag_usage_daily.failed_count + EXCLUDED.failed_count,
         cost_minor = production.cmag_usage_daily.cost_minor + EXCLUDED.cost_minor,
         updated_at = now()`,
      [
        params.tenantId,
        params.applicationId || 'app_curriculum_flow',
        params.channel,
        params.classification || 'transactional',
        params.sentDelta,
        params.deliveredDelta,
        params.failedDelta,
        Math.max(0, Math.round(params.providerCostMinor || 0)),
        params.currency || 'NGN'
      ]
    );
    dailyAggregated = true;
  } catch (err: unknown) {
    const msg = String((err instanceof Error ? err.message : String(err)) || '');
    if (!/cmag_usage_daily|unsupported|does not exist/i.test(msg)) {
      throw err;
    }
  }

  // Step 3: Non-destructive compatibility sync with legacy `production.cmag_usage_records`
  if (params.phase === 'delivered') {
    await client.query(
      `INSERT INTO production.cmag_usage_records (
         tenant_id, application_id, usage_date, channel, classification, delivered_count
       ) VALUES ($1, $2, CURRENT_DATE, $3, $4, 1)
       ON CONFLICT (tenant_id, application_id, usage_date, channel, classification) DO UPDATE SET
         delivered_count = production.cmag_usage_records.delivered_count + 1,
         updated_at = now()`,
      [
        params.tenantId,
        params.applicationId || 'app_curriculum_flow',
        params.channel,
        params.classification || 'transactional'
      ]
    );
    legacySynced = true;
  } else {
    await client.query(
      `INSERT INTO production.cmag_usage_records (
         tenant_id, application_id, usage_date, channel, classification,
         sent_count, failed_count, cost_minor, currency
       ) VALUES ($1, $2, CURRENT_DATE, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (tenant_id, application_id, usage_date, channel, classification) DO UPDATE SET
         sent_count = production.cmag_usage_records.sent_count + EXCLUDED.sent_count,
         failed_count = production.cmag_usage_records.failed_count + EXCLUDED.failed_count,
         cost_minor = production.cmag_usage_records.cost_minor + EXCLUDED.cost_minor,
         updated_at = now()`,
      [
        params.tenantId,
        params.applicationId || 'app_curriculum_flow',
        params.channel,
        params.classification || 'transactional',
        params.sentDelta,
        params.failedDelta,
        Math.max(0, Math.round(params.providerCostMinor || 0)),
        params.currency || 'NGN'
      ]
    );
    legacySynced = true;
  }

  // Step 4: Feed commercial usage metering engine & PAYG ledger idempotently on dispatch/failure.
  // Isolated try/catch blocks ensure neither engine failure blocks message delivery or hides the other.
  let commercialEventId: string | undefined;
  let commercialDuplicate: boolean | undefined;
  let commercialPersistenceFailed: boolean | undefined;
  let commercialPersistenceErrorCode: string | undefined;
  let commercialPersistenceErrorMessage: string | undefined;
  let paygPersistenceFailed: boolean | undefined;
  let paygPersistenceErrorCode: string | undefined;
  let paygPersistenceErrorMessage: string | undefined;
  let reconciliationRequired: boolean | undefined;

  if (params.billableToCommercialEngine !== false && params.phase !== 'delivered') {
    const applicationId = params.applicationId || 'app_curriculum_flow';

    try {
      const engine = commercialEngine ?? getCommercialPlatformEngine();
      const mapped = mapChannelToCommercialService(params.channel, params.classification);
      const record = engine.recordUsageEvent({
        tenantId: params.tenantId,
        serviceId: mapped.serviceId,
        meterId: mapped.meterId,
        providerId: params.providerId || 'cmag_provider',
        quantity: 1,
        unit: mapped.unit,
        providerCostMinor: Math.max(0, Math.round(params.providerCostMinor || 0)),
        currency: params.currency || 'NGN',
        idempotencyKey: params.idempotencyKey,
        sourceSystem: 'cmag_messaging',
        sourceReference: params.outboxId || params.providerMessageId || params.idempotencyKey,
        processingStatus: params.phase === 'failed' ? 'failed_non_billable' : 'completed_billable'
      });
      commercialEventId = record.id;
      commercialDuplicate = false;
    } catch (err: unknown) {
      // Never block message delivery if commercial billing persistence is unavailable
      const failure = extractSafePersistenceFailure(err, 'COMMERCIAL_PERSISTENCE_FAILED');
      commercialPersistenceFailed = true;
      commercialPersistenceErrorCode = failure.errorCode;
      commercialPersistenceErrorMessage = failure.errorMessage;
      reconciliationRequired = true;
      notifyCommercialPersistenceFailure(
        {
          target: 'commercial_engine',
          tenantId: params.tenantId,
          applicationId,
          channel: String(params.channel || ''),
          phase: params.phase,
          idempotencyKey: params.idempotencyKey,
          errorCode: failure.errorCode,
          errorMessage: failure.errorMessage,
          isDurablePersistenceUnavailable: failure.isDurablePersistenceUnavailable,
          reconciliationRequired: true
        },
        options
      );
    }

    // Also feed authoritative central PAYG consumption ledger for SMS & WhatsApp
    const normalizedChannel = String(params.channel || '').toLowerCase();
    if (normalizedChannel === 'sms' || normalizedChannel === 'whatsapp') {
      try {
        const payg = paygEngine ?? getPaygServiceBillingEngine();
        const usageTs = new Date().toISOString();
        const providerRef = params.providerMessageId || params.idempotencyKey;
        const sourceRef = params.outboxId || params.idempotencyKey;
        if (normalizedChannel === 'sms') {
          const destCat: SmsDestinationCategory = String(params.classification || '').toLowerCase().includes('dnd')
            ? 'dnd_route'
            : 'local_ng';
          payg.ingestSmsUsageEvent({
            tenantId: params.tenantId,
            schoolId: params.applicationId || params.tenantId,
            provider: params.providerId || 'termii',
            providerMessageRef: providerRef,
            sourceRecordRef: sourceRef,
            destinationCategory: destCat,
            messageUnits: 1,
            deliveryStatus: params.phase === 'failed' ? 'failed' : 'accepted',
            providerActualCostMinor: Math.max(0, Math.round(params.providerCostMinor || 0)),
            currency: params.currency || 'NGN',
            usageTimestamp: usageTs
          });
        } else {
          const cls = String(params.classification || '').toLowerCase();
          const waCat: WhatsAppBillingCategory = cls.includes('auth') || cls.includes('otp')
            ? 'authentication'
            : cls.includes('market')
              ? 'marketing'
              : cls.includes('service')
                ? 'service'
                : 'utility';
          payg.ingestWhatsAppUsageEvent({
            tenantId: params.tenantId,
            schoolId: params.applicationId || params.tenantId,
            provider: params.providerId || 'meta_whatsapp',
            providerMessageRef: providerRef,
            sourceRecordRef: sourceRef,
            billingCategory: waCat,
            providerBillingClassification: params.classification || 'utility',
            deliveryStatus: params.phase === 'failed' ? 'failed' : 'sent',
            providerActualCostMinor: Math.max(0, Math.round(params.providerCostMinor || 0)),
            currency: params.currency || 'NGN',
            usageTimestamp: usageTs
          });
        }
      } catch (err: unknown) {
        // Never block message delivery if PAYG billing persistence is unavailable
        const failure = extractSafePersistenceFailure(err, 'PAYG_PERSISTENCE_FAILED');
        paygPersistenceFailed = true;
        paygPersistenceErrorCode = failure.errorCode;
        paygPersistenceErrorMessage = failure.errorMessage;
        reconciliationRequired = true;
        notifyCommercialPersistenceFailure(
          {
            target: 'payg_engine',
            tenantId: params.tenantId,
            applicationId,
            channel: normalizedChannel,
            phase: params.phase,
            idempotencyKey: params.idempotencyKey,
            errorCode: failure.errorCode,
            errorMessage: failure.errorMessage,
            isDurablePersistenceUnavailable: failure.isDurablePersistenceUnavailable,
            reconciliationRequired: true
          },
          options
        );
      }
    }
  }

  return {
    insertedEvent,
    dailyAggregated,
    legacySynced,
    commercialEventId,
    commercialDuplicate,
    ...(commercialPersistenceFailed !== undefined ? { commercialPersistenceFailed } : {}),
    ...(commercialPersistenceErrorCode !== undefined ? { commercialPersistenceErrorCode } : {}),
    ...(commercialPersistenceErrorMessage !== undefined ? { commercialPersistenceErrorMessage } : {}),
    ...(paygPersistenceFailed !== undefined ? { paygPersistenceFailed } : {}),
    ...(paygPersistenceErrorCode !== undefined ? { paygPersistenceErrorCode } : {}),
    ...(paygPersistenceErrorMessage !== undefined ? { paygPersistenceErrorMessage } : {}),
    ...(reconciliationRequired !== undefined ? { reconciliationRequired } : {})
  };
}
