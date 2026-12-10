import type { DatabaseClient } from '../db/postgres';
import type { GatewayChannel } from './types';
import { getCommercialPlatformEngine, type CommercialPlatformEngine } from '../commercial/commercialPlatformEngine';
import {
  getPaygServiceBillingEngine,
  type PaygServiceBillingEngine,
  type SmsDestinationCategory,
  type WhatsAppBillingCategory
} from '../billing/paygServiceBillingEngine';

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

export interface CmagUsageRecordResult {
  insertedEvent: boolean;
  dailyAggregated: boolean;
  legacySynced: boolean;
  commercialEventId?: string;
  commercialDuplicate?: boolean;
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
 */
export async function recordIdempotentCmagUsage(
  client: DatabaseClient,
  params: CmagUsageRecordParams,
  commercialEngine?: CommercialPlatformEngine,
  paygEngine?: PaygServiceBillingEngine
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
  } catch (err: any) {
    const msg = String(err?.message || '');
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
  } catch (err: any) {
    const msg = String(err?.message || '');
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

  // Step 4: Feed commercial usage metering engine idempotently on dispatch/failure
  let commercialEventId: string | undefined;
  let commercialDuplicate: boolean | undefined;
  if (params.billableToCommercialEngine !== false && params.phase !== 'delivered') {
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

      // Also feed authoritative central PAYG consumption ledger for SMS & WhatsApp
      const normalizedChannel = String(params.channel || '').toLowerCase();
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
      } else if (normalizedChannel === 'whatsapp') {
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
    } catch {
      // Never block message delivery if commercial billing persistence is unavailable
    }
  }

  return {
    insertedEvent,
    dailyAggregated,
    legacySynced,
    commercialEventId,
    commercialDuplicate
  };
}
