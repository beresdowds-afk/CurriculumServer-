import { randomUUID } from 'node:crypto';
import type { DatabaseClient } from '../db/postgres';
import { ServerSecretVault } from '../storageAndDatabaseManager';
import type {
  HrCommunicationChannel,
  HrCommunicationEventType,
  HrCommunicationLogRecord
} from '../../packages/shared-types/src/hrManagement';

// Architectural Boundary Guarantee:
// This service manages SCHOOL-INSTANCE-OWNED HR email and messaging delivery ONLY.
// It MUST NEVER import or invoke CMAG (server/messaging/*) or Central IAM.

export type HrChannelProviderType =
  | 'school_resend'
  | 'school_smtp'
  | 'school_sms_http'
  | 'school_whatsapp_http';

export interface ConfigureSchoolHrChannelInput {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  channel: HrCommunicationChannel;
  providerType: HrChannelProviderType;
  senderName: string;
  senderAddress: string;
  providerEndpoint?: string;
  providerApiKey?: string;
  enabled: boolean;
  actorUserId: string;
}

export interface SendSchoolHrCommunicationInput {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  channel: HrCommunicationChannel;
  eventType: HrCommunicationEventType;
  recipientType: 'applicant' | 'employee';
  recipientId: string;
  recipientAddress: string;
  hasConsent: boolean;
  variables: Record<string, string>;
  subjectOverride?: string;
  bodyOverride?: string;
  actorUserId?: string;
}

export interface SchoolHrProviderTransportResult {
  delivered: boolean;
  providerMessageId?: string;
  error?: string;
}

export type SchoolHrProviderTransport = (params: {
  channel: HrCommunicationChannel;
  providerType: HrChannelProviderType;
  providerEndpoint: string;
  apiKey: string;
  senderName: string;
  senderAddress: string;
  recipientAddress: string;
  subject: string;
  body: string;
}) => Promise<SchoolHrProviderTransportResult>;

const DEFAULT_TEMPLATES: Record<HrCommunicationEventType, { subject: string; body: string }> = {
  application_acknowledgement: {
    subject: 'Application Received — {{vacancyTitle}} ({{referenceNumber}})',
    body: 'Dear {{recipientName}}, {{schoolName}} has received your application for {{vacancyTitle}}. Reference: {{referenceNumber}}.'
  },
  application_status_update: {
    subject: 'Application Status Update — {{vacancyTitle}}',
    body: 'Dear {{recipientName}}, your application ({{referenceNumber}}) at {{schoolName}} has moved to stage: {{stage}}.'
  },
  interview_invitation: {
    subject: 'Interview Invitation — {{vacancyTitle}} at {{schoolName}}',
    body: 'Dear {{recipientName}}, you are invited to {{stageName}} on {{scheduledAt}} at {{locationOrLink}}.'
  },
  interview_reminder: {
    subject: 'Interview Reminder — {{vacancyTitle}}',
    body: 'Reminder: Your interview with {{schoolName}} is scheduled for {{scheduledAt}}.'
  },
  document_request: {
    subject: 'Additional Documentation Required — {{referenceNumber}}',
    body: 'Dear {{recipientName}}, please upload the requested supporting documents for your application at {{schoolName}}.'
  },
  recruitment_decision: {
    subject: 'Recruitment Update — {{vacancyTitle}} at {{schoolName}}',
    body: 'Dear {{recipientName}}, {{schoolName}} has updated the status of your application ({{referenceNumber}}) to {{stage}}.'
  },
  offer_letter: {
    subject: 'Employment Offer — {{designation}} at {{schoolName}}',
    body: 'Dear {{recipientName}}, {{schoolName}} is pleased to offer you appointment as {{designation}} starting {{proposedStartDate}}.'
  },
  offer_acceptance_confirmation: {
    subject: 'Offer Acceptance Confirmed — {{schoolName}}',
    body: 'Dear {{recipientName}}, thank you for accepting your offer with {{schoolName}}. Onboarding instructions will follow.'
  },
  onboarding_instructions: {
    subject: 'Welcome & Onboarding — {{schoolName}}',
    body: 'Welcome to {{schoolName}}, {{recipientName}}. Your employee number is {{staffNumber}}.'
  },
  contract_expiry_reminder: {
    subject: 'Contract Renewal Notice — {{schoolName}}',
    body: 'Dear {{recipientName}}, your employment contract ({{contractNumber}}) expires on {{endDate}}.'
  },
  leave_notification: {
    subject: 'Leave Status Update — {{schoolName}}',
    body: 'Dear {{recipientName}}, your {{leaveType}} leave request ({{startDate}} to {{endDate}}) status is: {{status}}.'
  },
  employment_notification: {
    subject: 'Employment Record Update — {{schoolName}}',
    body: 'Dear {{recipientName}}, {{schoolName}} HR has recorded an employment lifecycle update: {{eventType}}.'
  },
  probation_confirmation: {
    subject: 'Probation Confirmation — {{schoolName}}',
    body: 'Dear {{recipientName}}, {{schoolName}} confirms your appointment effective {{effectiveDate}}.'
  },
  separation_notification: {
    subject: 'Employment Separation Notice — {{schoolName}}',
    body: 'Dear {{recipientName}}, {{schoolName}} has recorded your {{separationType}} effective {{effectiveDate}}.'
  },
  hr_announcement: {
    subject: 'HR Notice from {{schoolName}}',
    body: '{{message}}'
  }
};

function interpolateTemplate(template: string, variables: Record<string, string>): string {
  return template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_match, key: string) => {
    return key in variables ? String(variables[key]) : '';
  });
}

function validateProviderEndpoint(urlRaw: string): string {
  const parsed = new URL(urlRaw);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('INVALID_PROVIDER_ENDPOINT_SCHEME');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '169.254.169.254' ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    throw new Error('BLOCKED_PRIVATE_PROVIDER_ENDPOINT');
  }
  return parsed.toString();
}

export class SchoolHrCommunicationService {
  private readonly transport: SchoolHrProviderTransport;
  private readonly encryptFn: (plaintext: string) => string;
  private readonly decryptFn: (envelope: string) => string;

  constructor(options?: {
    transport?: SchoolHrProviderTransport;
    encryptFn?: (plaintext: string) => string;
    decryptFn?: (envelope: string) => string;
  }) {
    this.transport = options?.transport ?? SchoolHrCommunicationService.defaultLiveTransport;
    this.encryptFn = options?.encryptFn ?? ((plain: string) => ServerSecretVault.encrypt(plain));
    this.decryptFn = options?.decryptFn ?? ((env: string) => ServerSecretVault.decrypt(env));
  }

  private static async defaultLiveTransport(params: {
    channel: HrCommunicationChannel;
    providerType: HrChannelProviderType;
    providerEndpoint: string;
    apiKey: string;
    senderName: string;
    senderAddress: string;
    recipientAddress: string;
    subject: string;
    body: string;
  }): Promise<SchoolHrProviderTransportResult> {
    if (!params.providerEndpoint || !params.apiKey) {
      return {
        delivered: false,
        error: 'SCHOOL_PROVIDER_CREDENTIALS_NOT_CONFIGURED'
      };
    }
    try {
      const safeEndpoint = validateProviderEndpoint(params.providerEndpoint);
      const response = await fetch(safeEndpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${params.apiKey}`
        },
        body: JSON.stringify({
          from: `${params.senderName} <${params.senderAddress}>`,
          to: params.recipientAddress,
          subject: params.subject,
          text: params.body,
          channel: params.channel
        })
      });
      if (!response.ok) {
        return {
          delivered: false,
          error: `SCHOOL_PROVIDER_HTTP_${response.status}`
        };
      }
      const data = (await response.json().catch(() => ({}))) as { id?: string; messageId?: string };
      return {
        delivered: true,
        providerMessageId: data.id || data.messageId || `hr_msg_${randomUUID()}`
      };
    } catch (err) {
      return {
        delivered: false,
        error: err instanceof Error ? err.message : 'SCHOOL_PROVIDER_DISPATCH_FAILED'
      };
    }
  }

  async seedDefaultTemplatesInTransaction(
    client: DatabaseClient,
    params: { tenantId: string; schoolId: string; applicationInstanceId: string }
  ): Promise<void> {
    for (const [eventType, tpl] of Object.entries(DEFAULT_TEMPLATES)) {
      await client.query(
        `INSERT INTO production.hr_communication_templates (
           tenant_id, school_id, application_instance_id, event_type, channel,
           subject_template, body_template, active
         ) VALUES ($1, $2, $3, $4, 'email', $5, $6, true)
         ON CONFLICT (tenant_id, school_id, application_instance_id, event_type, channel) DO NOTHING`,
        [
          params.tenantId,
          params.schoolId,
          params.applicationInstanceId,
          eventType,
          tpl.subject,
          tpl.body
        ]
      );
    }
  }

  async configureChannelInTransaction(
    client: DatabaseClient,
    input: ConfigureSchoolHrChannelInput
  ): Promise<{
    id: string;
    channel: HrCommunicationChannel;
    providerType: HrChannelProviderType;
    senderName: string;
    senderAddress: string;
    providerEndpoint: string | null;
    hasCredentials: boolean;
    enabled: boolean;
  }> {
    const safeEndpoint = input.providerEndpoint?.trim()
      ? validateProviderEndpoint(input.providerEndpoint.trim())
      : null;

    const scope = `${input.tenantId}:${input.applicationInstanceId}:hr:${input.channel}`;
    const encryptedEnvelope = input.providerApiKey?.trim()
      ? {
          version: 1,
          envelope: this.encryptFn(
            JSON.stringify({ scope, apiKey: input.providerApiKey.trim() })
          )
        }
      : null;

    const res = await client.query<{
      id: string;
      channel: HrCommunicationChannel;
      provider_type: HrChannelProviderType;
      sender_name: string;
      sender_address: string;
      provider_endpoint: string | null;
      encrypted_credentials_json: unknown;
      enabled: boolean;
    }>(
      `INSERT INTO production.hr_communication_channels (
         tenant_id, school_id, application_instance_id, channel, provider_type,
         sender_name, sender_address, provider_endpoint, encrypted_credentials_json,
         enabled, updated_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
       ON CONFLICT (tenant_id, school_id, application_instance_id, channel)
       DO UPDATE SET
         provider_type = EXCLUDED.provider_type,
         sender_name = EXCLUDED.sender_name,
         sender_address = EXCLUDED.sender_address,
         provider_endpoint = EXCLUDED.provider_endpoint,
         encrypted_credentials_json = COALESCE(EXCLUDED.encrypted_credentials_json, production.hr_communication_channels.encrypted_credentials_json),
         enabled = EXCLUDED.enabled,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()
       RETURNING id, channel, provider_type, sender_name, sender_address, provider_endpoint, encrypted_credentials_json, enabled`,
      [
        input.tenantId,
        input.schoolId,
        input.applicationInstanceId,
        input.channel,
        input.providerType,
        input.senderName.trim(),
        input.senderAddress.trim(),
        safeEndpoint,
        encryptedEnvelope ? JSON.stringify(encryptedEnvelope) : null,
        input.enabled,
        input.actorUserId
      ]
    );
    const row = res.rows[0];
    return {
      id: row.id,
      channel: row.channel,
      providerType: row.provider_type,
      senderName: row.sender_name,
      senderAddress: row.sender_address,
      providerEndpoint: row.provider_endpoint,
      hasCredentials: Boolean(row.encrypted_credentials_json),
      enabled: Boolean(row.enabled)
    };
  }

  async dispatchSchoolHrMessageInTransaction(
    client: DatabaseClient,
    input: SendSchoolHrCommunicationInput
  ): Promise<HrCommunicationLogRecord> {
    const tplRes = await client.query<{ subject_template: string; body_template: string }>(
      `SELECT subject_template, body_template
       FROM production.hr_communication_templates
       WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
         AND event_type = $4 AND channel = $5 AND active = true
       LIMIT 1`,
      [input.tenantId, input.schoolId, input.applicationInstanceId, input.eventType, input.channel]
    );
    const fallback = DEFAULT_TEMPLATES[input.eventType] ?? {
      subject: 'HR Notification',
      body: '{{message}}'
    };
    const subject = interpolateTemplate(
      input.subjectOverride || tplRes.rows[0]?.subject_template || fallback.subject,
      input.variables
    );
    const body = interpolateTemplate(
      input.bodyOverride || tplRes.rows[0]?.body_template || fallback.body,
      input.variables
    );
    const bodyPreview = body.slice(0, 240);

    if (!input.hasConsent && input.recipientType === 'applicant') {
      const skipped = await client.query<Record<string, unknown>>(
        `INSERT INTO production.hr_communication_logs (
           tenant_id, school_id, application_instance_id, channel, event_type,
           recipient_type, recipient_id, recipient_address, subject, body_preview,
           provider_type, delivery_status, attempt_count, last_error, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'school_local_policy', 'skipped_no_consent', 0, 'Applicant did not grant communication consent.', $11)
         RETURNING *`,
        [
          input.tenantId,
          input.schoolId,
          input.applicationInstanceId,
          input.channel,
          input.eventType,
          input.recipientType,
          input.recipientId,
          input.recipientAddress,
          subject,
          bodyPreview,
          input.actorUserId ?? null
        ]
      );
      return mapCommLog(skipped.rows[0]);
    }

    const channelRes = await client.query<{
      provider_type: HrChannelProviderType;
      sender_name: string;
      sender_address: string;
      provider_endpoint: string | null;
      encrypted_credentials_json: string | { envelope: string } | null;
      enabled: boolean;
    }>(
      `SELECT provider_type, sender_name, sender_address, provider_endpoint, encrypted_credentials_json, enabled
       FROM production.hr_communication_channels
       WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 AND channel = $4
       LIMIT 1`,
      [input.tenantId, input.schoolId, input.applicationInstanceId, input.channel]
    );
    const ch = channelRes.rows[0];

    let deliveryStatus: HrCommunicationLogRecord['deliveryStatus'] = 'retry_scheduled';
    const providerType = ch?.provider_type ?? (input.channel === 'email' ? 'school_resend' : 'school_sms_http');
    let providerMessageId: string | null = null;
    let lastError: string | null = null;
    let sentAt: Date | null = null;
    let nextRetryAt: Date | null = new Date(Date.now() + 5 * 60 * 1000);

    if (!ch || !ch.enabled) {
      lastError = `School-instance ${input.channel} channel is not configured or disabled.`;
    } else if (!ch.provider_endpoint || !ch.encrypted_credentials_json) {
      lastError = `School-instance ${input.channel} provider endpoint or encrypted credentials are not configured.`;
    } else {
      let apiKey = '';
      try {
        const stored = (
          typeof ch.encrypted_credentials_json === 'string'
            ? JSON.parse(ch.encrypted_credentials_json)
            : ch.encrypted_credentials_json
        ) as { envelope: string };
        const decrypted = JSON.parse(this.decryptFn(stored.envelope)) as {
          scope?: string;
          apiKey?: string;
        };
        const expectedScope = `${input.tenantId}:${input.applicationInstanceId}:hr:${input.channel}`;
        if (decrypted.scope !== expectedScope || !decrypted.apiKey) {
          throw new Error('SCHOOL_CHANNEL_CREDENTIAL_SCOPE_MISMATCH');
        }
        apiKey = decrypted.apiKey;
      } catch {
        lastError = 'Failed to decrypt or verify school-instance provider credentials.';
      }

      if (!lastError) {
        const outcome = await this.transport({
          channel: input.channel,
          providerType: ch.provider_type,
          providerEndpoint: ch.provider_endpoint,
          apiKey,
          senderName: ch.sender_name,
          senderAddress: ch.sender_address,
          recipientAddress: input.recipientAddress,
          subject,
          body
        });
        if (outcome.delivered) {
          deliveryStatus = 'sent';
          providerMessageId = outcome.providerMessageId ?? null;
          nextRetryAt = null;
          sentAt = new Date();
        } else {
          deliveryStatus = 'retry_scheduled';
          lastError = outcome.error || 'Provider dispatch failed.';
        }
      }
    }

    const inserted = await client.query<Record<string, unknown>>(
      `INSERT INTO production.hr_communication_logs (
         tenant_id, school_id, application_instance_id, channel, event_type,
         recipient_type, recipient_id, recipient_address, subject, body_preview,
         provider_type, delivery_status, attempt_count, provider_message_id,
         last_error, next_retry_at, sent_at, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13, $14, $15, $16, $17)
       RETURNING *`,
      [
        input.tenantId,
        input.schoolId,
        input.applicationInstanceId,
        input.channel,
        input.eventType,
        input.recipientType,
        input.recipientId,
        input.recipientAddress,
        subject,
        bodyPreview,
        providerType,
        deliveryStatus,
        providerMessageId,
        lastError,
        nextRetryAt,
        sentAt,
        input.actorUserId ?? null
      ]
    );

    return mapCommLog(inserted.rows[0]);
  }

  /**
   * Processes due school-local HR messages in `retry_scheduled` status using exponential backoff.
   * Exhausted messages transition honestly to terminal `failed` status; never fakes delivery and never invokes CMAG.
   */
  async retryScheduledMessagesInTransaction(
    client: DatabaseClient,
    params: {
      tenantId: string;
      schoolId: string;
      applicationInstanceId: string;
      maxBatch?: number;
      maxAttempts?: number;
    }
  ): Promise<{
    processed: number;
    delivered: number;
    rescheduled: number;
    permanentlyFailed: number;
    logs: HrCommunicationLogRecord[];
  }> {
    const limit = Math.max(1, Math.min(50, params.maxBatch ?? 20));
    const maxAttempts = Math.max(1, Math.min(10, params.maxAttempts ?? 3));

    const pendingRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM production.hr_communication_logs
       WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3
         AND delivery_status = 'retry_scheduled'
       ORDER BY created_at ASC
       LIMIT $4`,
      [params.tenantId, params.schoolId, params.applicationInstanceId, limit]
    );

    let delivered = 0;
    let rescheduled = 0;
    let permanentlyFailed = 0;
    const logs: HrCommunicationLogRecord[] = [];

    for (const row of pendingRes.rows) {
      const channel = String(row.channel) as HrCommunicationChannel;
      const attemptCount = Number(row.attempt_count ?? 1) + 1;
      const channelRes = await client.query<{
        provider_type: HrChannelProviderType;
        sender_name: string;
        sender_address: string;
        provider_endpoint: string | null;
        encrypted_credentials_json: string | { envelope: string } | null;
        enabled: boolean;
      }>(
        `SELECT provider_type, sender_name, sender_address, provider_endpoint, encrypted_credentials_json, enabled
         FROM production.hr_communication_channels
         WHERE tenant_id = $1 AND school_id = $2 AND application_instance_id = $3 AND channel = $4
         LIMIT 1`,
        [params.tenantId, params.schoolId, params.applicationInstanceId, channel]
      );
      const ch = channelRes.rows[0];

      let nextStatus: HrCommunicationLogRecord['deliveryStatus'] =
        attemptCount >= maxAttempts ? 'failed' : 'retry_scheduled';
      let providerMessageId: string | null = null;
      let lastError: string | null = null;
      let sentAt: Date | null = null;
      let nextRetryAt: Date | null =
        nextStatus === 'retry_scheduled'
          ? new Date(Date.now() + Math.pow(2, attemptCount) * 5 * 60 * 1000)
          : null;

      if (!ch || !ch.enabled || !ch.provider_endpoint || !ch.encrypted_credentials_json) {
        lastError = `School-instance ${channel} provider is not configured or enabled.`;
      } else {
        try {
          const stored = (
            typeof ch.encrypted_credentials_json === 'string'
              ? JSON.parse(ch.encrypted_credentials_json)
              : ch.encrypted_credentials_json
          ) as { envelope: string };
          const decrypted = JSON.parse(this.decryptFn(stored.envelope)) as {
            scope?: string;
            apiKey?: string;
          };
          const expectedScope = `${params.tenantId}:${params.applicationInstanceId}:hr:${channel}`;
          if (decrypted.scope !== expectedScope || !decrypted.apiKey) {
            throw new Error('SCHOOL_CHANNEL_CREDENTIAL_SCOPE_MISMATCH');
          }
          const outcome = await this.transport({
            channel,
            providerType: ch.provider_type,
            providerEndpoint: ch.provider_endpoint,
            apiKey: decrypted.apiKey,
            senderName: ch.sender_name,
            senderAddress: ch.sender_address,
            recipientAddress: String(row.recipient_address),
            subject: String(row.subject),
            body: String(row.body_preview || row.subject)
          });
          if (outcome.delivered) {
            nextStatus = 'sent';
            providerMessageId = outcome.providerMessageId ?? null;
            sentAt = new Date();
            nextRetryAt = null;
            lastError = null;
          } else {
            lastError = outcome.error || 'Provider retry dispatch failed.';
          }
        } catch (err) {
          lastError = err instanceof Error ? err.message : 'Retry credential or dispatch error.';
        }
      }

      if (nextStatus === 'sent') delivered++;
      else if (nextStatus === 'failed') permanentlyFailed++;
      else rescheduled++;

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.hr_communication_logs
         SET delivery_status = $1,
             attempt_count = $2,
             provider_message_id = COALESCE($3, provider_message_id),
             last_error = $4,
             next_retry_at = $5,
             sent_at = COALESCE($6, sent_at)
         WHERE tenant_id = $7 AND school_id = $8 AND application_instance_id = $9 AND id = $10
         RETURNING *`,
        [
          nextStatus,
          attemptCount,
          providerMessageId,
          lastError,
          nextRetryAt,
          sentAt,
          params.tenantId,
          params.schoolId,
          params.applicationInstanceId,
          String(row.id)
        ]
      );
      if (updated.rows[0]) {
        logs.push(mapCommLog(updated.rows[0]));
      }
    }

    return {
      processed: pendingRes.rows.length,
      delivered,
      rescheduled,
      permanentlyFailed,
      logs
    };
  }
}

export function mapCommLog(row: Record<string, unknown>): HrCommunicationLogRecord {
  return {
    id: String(row.id),
    channel: String(row.channel) as HrCommunicationLogRecord['channel'],
    eventType: String(row.event_type) as HrCommunicationLogRecord['eventType'],
    recipientAddress: String(row.recipient_address),
    recipientType: String(row.recipient_type) as HrCommunicationLogRecord['recipientType'],
    recipientId: String(row.recipient_id),
    subject: String(row.subject),
    deliveryStatus: String(row.delivery_status) as HrCommunicationLogRecord['deliveryStatus'],
    providerType: String(row.provider_type),
    attemptCount: Number(row.attempt_count ?? 0),
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: new Date(row.created_at ? String(row.created_at) : Date.now()).toISOString(),
    sentAt: row.sent_at ? new Date(String(row.sent_at)).toISOString() : null
  };
}
