/**
 * School Intelligence Layer (SIL) — Persistence Repository
 *
 * Supports both PostgreSQL (Forced RLS via withTenantTransaction /
 * withControlPlaneTransaction / active provisioning transaction client)
 * and an isolated in-memory store (with snapshot export/import for restart tests).
 *
 * Every query is strictly parameterized and tenant-scoped.
 */

import type { QueryResultRow } from 'pg';
import type {
  SchoolSilConfiguration,
  SilAuditEventRecord,
  SilReadinessAssessment,
  SilReadinessState,
  SilUsageLedgerEntry
} from '../../packages/shared-types/src/schoolIntelligenceLayer';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import {
  createVerifiedTenantPrincipal,
  withControlPlaneTransaction,
  withTenantTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';

export interface SilPersistenceStore {
  getConfig(
    tenantId: string,
    applicationInstanceId?: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<SchoolSilConfiguration | null>;

  upsertConfig(
    config: SchoolSilConfiguration,
    options?: { client?: DatabaseClient; principal?: VerifiedTenantPrincipal }
  ): Promise<SchoolSilConfiguration>;

  updateReadinessStatus(
    tenantId: string,
    applicationInstanceId: string,
    status: SilReadinessState,
    verifiedAt: string,
    options?: { client?: DatabaseClient; principal?: VerifiedTenantPrincipal }
  ): Promise<SchoolSilConfiguration | null>;

  saveReadinessAssessment(
    assessment: SilReadinessAssessment,
    options?: { client?: DatabaseClient; principal?: VerifiedTenantPrincipal }
  ): Promise<void>;

  getLatestReadinessAssessment(
    tenantId: string,
    applicationInstanceId?: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<SilReadinessAssessment | null>;

  appendAuditEvent(
    event: SilAuditEventRecord,
    options?: { client?: DatabaseClient; principal?: VerifiedTenantPrincipal }
  ): Promise<void>;

  listAuditEvents(
    tenantId: string,
    applicationInstanceId?: string,
    limit?: number,
    principal?: VerifiedTenantPrincipal
  ): Promise<SilAuditEventRecord[]>;

  appendUsageEntry(
    entry: SilUsageLedgerEntry,
    options?: { principal?: VerifiedTenantPrincipal }
  ): Promise<void>;

  listUsageEntries(
    tenantId: string,
    billingPeriod: string,
    applicationInstanceId?: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<SilUsageLedgerEntry[]>;
}

export interface InMemorySilSnapshot {
  configs: SchoolSilConfiguration[];
  readiness: SilReadinessAssessment[];
  audits: SilAuditEventRecord[];
  usage: SilUsageLedgerEntry[];
}

export class InMemorySilStore implements SilPersistenceStore {
  private readonly configs = new Map<string, SchoolSilConfiguration>();
  private readonly readiness = new Map<string, SilReadinessAssessment[]>();
  private readonly audits: SilAuditEventRecord[] = [];
  private readonly usage: SilUsageLedgerEntry[] = [];

  constructor(initialSnapshot?: InMemorySilSnapshot) {
    if (initialSnapshot) {
      for (const c of initialSnapshot.configs) {
        this.configs.set(this.key(c.tenantId, c.applicationInstanceId), structuredClone(c));
      }
      for (const r of initialSnapshot.readiness) {
        const k = this.key(r.tenantId, r.applicationInstanceId);
        const list = this.readiness.get(k) ?? [];
        list.push(structuredClone(r));
        this.readiness.set(k, list);
      }
      for (const a of initialSnapshot.audits) {
        this.audits.push(structuredClone(a));
      }
      for (const u of initialSnapshot.usage) {
        this.usage.push(structuredClone(u));
      }
    }
  }

  private key(tenantId: string, applicationInstanceId: string): string {
    return `${tenantId.trim().toLowerCase()}::${applicationInstanceId.trim().toLowerCase()}`;
  }

  exportSnapshot(): InMemorySilSnapshot {
    return {
      configs: [...this.configs.values()].map(c => structuredClone(c)),
      readiness: [...this.readiness.values()].flat().map(r => structuredClone(r)),
      audits: this.audits.map(a => structuredClone(a)),
      usage: this.usage.map(u => structuredClone(u))
    };
  }

  async getConfig(tenantId: string, applicationInstanceId?: string): Promise<SchoolSilConfiguration | null> {
    const normalizedTenant = tenantId.trim().toLowerCase();
    if (applicationInstanceId?.trim()) {
      const exact = this.configs.get(this.key(tenantId, applicationInstanceId));
      return exact ? structuredClone(exact) : null;
    }
    for (const cfg of this.configs.values()) {
      if (cfg.tenantId.toLowerCase() === normalizedTenant) {
        return structuredClone(cfg);
      }
    }
    return null;
  }

  async upsertConfig(config: SchoolSilConfiguration): Promise<SchoolSilConfiguration> {
    const copy = structuredClone(config);
    this.configs.set(this.key(copy.tenantId, copy.applicationInstanceId), copy);
    return structuredClone(copy);
  }

  async updateReadinessStatus(
    tenantId: string,
    applicationInstanceId: string,
    status: SilReadinessState,
    verifiedAt: string
  ): Promise<SchoolSilConfiguration | null> {
    const k = this.key(tenantId, applicationInstanceId);
    const existing = this.configs.get(k);
    if (!existing) return null;
    const updated: SchoolSilConfiguration = {
      ...existing,
      readinessStatus: status,
      lastReadinessVerifiedAt: verifiedAt,
      updatedAt: verifiedAt
    };
    this.configs.set(k, updated);
    return structuredClone(updated);
  }

  async saveReadinessAssessment(assessment: SilReadinessAssessment): Promise<void> {
    const k = this.key(assessment.tenantId, assessment.applicationInstanceId);
    const list = this.readiness.get(k) ?? [];
    list.push(structuredClone(assessment));
    this.readiness.set(k, list);
  }

  async getLatestReadinessAssessment(
    tenantId: string,
    applicationInstanceId?: string
  ): Promise<SilReadinessAssessment | null> {
    const normalizedTenant = tenantId.trim().toLowerCase();
    if (applicationInstanceId?.trim()) {
      const list = this.readiness.get(this.key(tenantId, applicationInstanceId));
      if (!list || list.length === 0) return null;
      return structuredClone(list[list.length - 1]);
    }
    let latest: SilReadinessAssessment | null = null;
    for (const list of this.readiness.values()) {
      for (const item of list) {
        if (item.tenantId.toLowerCase() === normalizedTenant) {
          if (!latest || item.verifiedAt >= latest.verifiedAt) {
            latest = item;
          }
        }
      }
    }
    return latest ? structuredClone(latest) : null;
  }

  async appendAuditEvent(event: SilAuditEventRecord): Promise<void> {
    this.audits.push(structuredClone(event));
  }

  async listAuditEvents(
    tenantId: string,
    applicationInstanceId?: string,
    limit = 50
  ): Promise<SilAuditEventRecord[]> {
    const normalizedTenant = tenantId.trim().toLowerCase();
    const normalizedInstance = applicationInstanceId?.trim().toLowerCase();
    return this.audits
      .filter(
        e =>
          e.tenantId.toLowerCase() === normalizedTenant &&
          (!normalizedInstance || e.applicationInstanceId.toLowerCase() === normalizedInstance)
      )
      .slice(-Math.max(1, Math.min(limit, 200)))
      .reverse()
      .map(e => structuredClone(e));
  }

  async appendUsageEntry(entry: SilUsageLedgerEntry): Promise<void> {
    this.usage.push(structuredClone(entry));
  }

  async listUsageEntries(
    tenantId: string,
    billingPeriod: string,
    applicationInstanceId?: string
  ): Promise<SilUsageLedgerEntry[]> {
    const normalizedTenant = tenantId.trim().toLowerCase();
    const normalizedInstance = applicationInstanceId?.trim().toLowerCase();
    return this.usage
      .filter(
        u =>
          u.tenantId.toLowerCase() === normalizedTenant &&
          u.billingPeriod === billingPeriod &&
          (!normalizedInstance || u.applicationInstanceId.toLowerCase() === normalizedInstance)
      )
      .map(u => structuredClone(u));
  }
}

interface SilConfigRow extends QueryResultRow {
  id: string;
  tenant_id: string;
  school_id: string;
  application_instance_id: string;
  sil_service_identity: string;
  enabled: boolean;
  display_name: string;
  default_display_name: string;
  config_version: string;
  ai_gateway_service_id: 'central_ai_gateway';
  model_config_ref: SchoolSilConfiguration['modelConfigRef'];
  knowledge_context: SchoolSilConfiguration['knowledgeContext'];
  role_profiles: SchoolSilConfiguration['roleProfiles'];
  permission_authority: SchoolSilConfiguration['permissionAuthority'];
  entitlement_config: SchoolSilConfiguration['entitlement'];
  usage_quota: SchoolSilConfiguration['usageQuota'];
  audit_config: SchoolSilConfiguration['auditConfig'];
  preferences: SchoolSilConfiguration['preferences'];
  readiness_status: SilReadinessState;
  last_readiness_verified_at: Date | string | null;
  updated_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapConfigRow(row: SilConfigRow): SchoolSilConfiguration {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    applicationInstanceId: String(row.application_instance_id),
    silServiceIdentity: String(row.sil_service_identity),
    enabled: Boolean(row.enabled),
    displayName: String(row.display_name),
    defaultDisplayName: String(row.default_display_name),
    configVersion: String(row.config_version),
    aiGatewayServiceId: 'central_ai_gateway',
    modelConfigRef: row.model_config_ref,
    knowledgeContext: row.knowledge_context,
    roleProfiles: Array.isArray(row.role_profiles) ? row.role_profiles : [],
    permissionAuthority: 'school_rbac_production_role_permissions',
    entitlement: row.entitlement_config,
    usageQuota: row.usage_quota,
    auditConfig: row.audit_config,
    preferences: row.preferences,
    readinessStatus: row.readiness_status,
    lastReadinessVerifiedAt: row.last_readiness_verified_at
      ? new Date(String(row.last_readiness_verified_at)).toISOString()
      : null,
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
    updatedBy: String(row.updated_by)
  };
}

const SYSTEM_CONTROL_PLANE_PRINCIPAL: VerifiedTenantPrincipal = createVerifiedTenantPrincipal({
  valid: true,
  context: {
    tenantId: 'platform-control-plane',
    role: 'super_admin',
    email: 'sil-system@curriculumserver.local',
    userId: 'sil-control-plane-system'
  } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
});

export class PostgresSilStore implements SilPersistenceStore {
  constructor(private readonly pool: DatabasePool) {}

  private async runWithContext<T>(
    options: { client?: DatabaseClient; principal?: VerifiedTenantPrincipal } | undefined,
    fn: (client: DatabaseClient) => Promise<T>
  ): Promise<T> {
    if (options?.client) return fn(options.client);
    if (options?.principal) {
      return withTenantTransaction(this.pool, options.principal, fn);
    }
    return withControlPlaneTransaction(this.pool, SYSTEM_CONTROL_PLANE_PRINCIPAL, fn);
  }

  async getConfig(
    tenantId: string,
    applicationInstanceId?: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<SchoolSilConfiguration | null> {
    return this.runWithContext({ principal }, async client => {
      const res = applicationInstanceId?.trim()
        ? await client.query<SilConfigRow>(
            `SELECT * FROM production.school_sil_configurations
             WHERE tenant_id = $1 AND application_instance_id = $2
             LIMIT 1`,
            [tenantId, applicationInstanceId]
          )
        : await client.query<SilConfigRow>(
            `SELECT * FROM production.school_sil_configurations
             WHERE tenant_id = $1
             ORDER BY created_at DESC
             LIMIT 1`,
            [tenantId]
          );
      return res.rows[0] ? mapConfigRow(res.rows[0]) : null;
    });
  }

  async upsertConfig(
    config: SchoolSilConfiguration,
    options?: { client?: DatabaseClient; principal?: VerifiedTenantPrincipal }
  ): Promise<SchoolSilConfiguration> {
    return this.runWithContext(options, async client => {
      const res = await client.query<SilConfigRow>(
        `INSERT INTO production.school_sil_configurations (
           tenant_id, school_id, application_instance_id, sil_service_identity,
           enabled, display_name, default_display_name, config_version,
           ai_gateway_service_id, model_config_ref, knowledge_context,
           role_profiles, permission_authority, entitlement_config,
           usage_quota, audit_config, preferences,
           readiness_status, last_readiness_verified_at, updated_by, updated_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10::jsonb, $11::jsonb,
           $12::jsonb, $13, $14::jsonb,
           $15::jsonb, $16::jsonb, $17::jsonb,
           $18, $19, $20, now()
         )
         ON CONFLICT (tenant_id, application_instance_id) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           display_name = EXCLUDED.display_name,
           config_version = EXCLUDED.config_version,
           model_config_ref = EXCLUDED.model_config_ref,
           knowledge_context = EXCLUDED.knowledge_context,
           role_profiles = EXCLUDED.role_profiles,
           entitlement_config = EXCLUDED.entitlement_config,
           usage_quota = EXCLUDED.usage_quota,
           audit_config = EXCLUDED.audit_config,
           preferences = EXCLUDED.preferences,
           readiness_status = EXCLUDED.readiness_status,
           last_readiness_verified_at = EXCLUDED.last_readiness_verified_at,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
         RETURNING *`,
        [
          config.tenantId,
          config.schoolId,
          config.applicationInstanceId,
          config.silServiceIdentity,
          config.enabled,
          config.displayName,
          config.defaultDisplayName,
          config.configVersion,
          config.aiGatewayServiceId,
          JSON.stringify(config.modelConfigRef),
          JSON.stringify(config.knowledgeContext),
          JSON.stringify(config.roleProfiles),
          config.permissionAuthority,
          JSON.stringify(config.entitlement),
          JSON.stringify(config.usageQuota),
          JSON.stringify(config.auditConfig),
          JSON.stringify(config.preferences),
          config.readinessStatus,
          config.lastReadinessVerifiedAt,
          config.updatedBy
        ]
      );
      return mapConfigRow(res.rows[0]);
    });
  }

  async updateReadinessStatus(
    tenantId: string,
    applicationInstanceId: string,
    status: SilReadinessState,
    verifiedAt: string,
    options?: { client?: DatabaseClient; principal?: VerifiedTenantPrincipal }
  ): Promise<SchoolSilConfiguration | null> {
    return this.runWithContext(options, async client => {
      const res = await client.query<SilConfigRow>(
        `UPDATE production.school_sil_configurations
         SET readiness_status = $3,
             last_readiness_verified_at = $4::timestamptz,
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2
         RETURNING *`,
        [tenantId, applicationInstanceId, status, verifiedAt]
      );
      return res.rows[0] ? mapConfigRow(res.rows[0]) : null;
    });
  }

  async saveReadinessAssessment(
    assessment: SilReadinessAssessment,
    options?: { client?: DatabaseClient; principal?: VerifiedTenantPrincipal }
  ): Promise<void> {
    await this.runWithContext(options, async client => {
      await client.query(
        `INSERT INTO production.school_sil_readiness_assessments (
           assessment_id, tenant_id, school_id, application_instance_id,
           sil_config_version, status, passed, accepted_by_policy,
           checks, failed_checks, warning_checks, remediation_instructions,
           correlation_id, verified_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9::jsonb, $10::jsonb, $11::jsonb, $12::jsonb,
           $13, $14::timestamptz
         )
         ON CONFLICT (tenant_id, assessment_id) DO NOTHING`,
        [
          assessment.assessmentId,
          assessment.tenantId,
          assessment.schoolId,
          assessment.applicationInstanceId,
          assessment.silConfigVersion,
          assessment.status,
          assessment.passed,
          assessment.acceptedByPolicy,
          JSON.stringify(assessment.checks),
          JSON.stringify(assessment.failedChecks),
          JSON.stringify(assessment.warningChecks),
          JSON.stringify(assessment.remediationInstructions),
          assessment.correlationId,
          assessment.verifiedAt
        ]
      );
    });
  }

  async getLatestReadinessAssessment(
    tenantId: string,
    applicationInstanceId?: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<SilReadinessAssessment | null> {
    return this.runWithContext({ principal }, async client => {
      const res = applicationInstanceId?.trim()
        ? await client.query<Record<string, unknown>>(
            `SELECT * FROM production.school_sil_readiness_assessments
             WHERE tenant_id = $1 AND application_instance_id = $2
             ORDER BY verified_at DESC LIMIT 1`,
            [tenantId, applicationInstanceId]
          )
        : await client.query<Record<string, unknown>>(
            `SELECT * FROM production.school_sil_readiness_assessments
             WHERE tenant_id = $1
             ORDER BY verified_at DESC LIMIT 1`,
            [tenantId]
          );
      const row = res.rows[0];
      if (!row) return null;
      return {
        assessmentId: String(row.assessment_id),
        status: String(row.status) as SilReadinessState,
        tenantId: String(row.tenant_id),
        schoolId: String(row.school_id),
        applicationInstanceId: String(row.application_instance_id),
        silConfigVersion: row.sil_config_version ? String(row.sil_config_version) : null,
        verifiedAt: new Date(String(row.verified_at)).toISOString(),
        passed: Boolean(row.passed),
        acceptedByPolicy: Boolean(row.accepted_by_policy),
        checks: Array.isArray(row.checks) ? row.checks : [],
        failedChecks: Array.isArray(row.failed_checks) ? row.failed_checks : [],
        warningChecks: Array.isArray(row.warning_checks) ? row.warning_checks : [],
        remediationInstructions: Array.isArray(row.remediation_instructions)
          ? row.remediation_instructions.map(String)
          : [],
        correlationId: String(row.correlation_id)
      };
    });
  }

  async appendAuditEvent(
    event: SilAuditEventRecord,
    options?: { client?: DatabaseClient; principal?: VerifiedTenantPrincipal }
  ): Promise<void> {
    await this.runWithContext(options, async client => {
      await client.query(
        `INSERT INTO production.school_sil_audit_events (
           event_id, tenant_id, school_id, application_instance_id,
           event_type, actor_user_id, actor_role, summary,
           metadata, correlation_id, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::timestamptz)
         ON CONFLICT (tenant_id, event_id) DO NOTHING`,
        [
          event.eventId,
          event.tenantId,
          event.schoolId,
          event.applicationInstanceId,
          event.eventType,
          event.actorUserId,
          event.actorRole,
          event.summary,
          JSON.stringify(event.metadata),
          event.correlationId,
          event.createdAt
        ]
      );
    });
  }

  async listAuditEvents(
    tenantId: string,
    applicationInstanceId?: string,
    limit = 50,
    principal?: VerifiedTenantPrincipal
  ): Promise<SilAuditEventRecord[]> {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    return this.runWithContext({ principal }, async client => {
      const res = applicationInstanceId?.trim()
        ? await client.query<Record<string, unknown>>(
            `SELECT * FROM production.school_sil_audit_events
             WHERE tenant_id = $1 AND application_instance_id = $2
             ORDER BY created_at DESC LIMIT $3`,
            [tenantId, applicationInstanceId, safeLimit]
          )
        : await client.query<Record<string, unknown>>(
            `SELECT * FROM production.school_sil_audit_events
             WHERE tenant_id = $1
             ORDER BY created_at DESC LIMIT $2`,
            [tenantId, safeLimit]
          );
      return res.rows.map(row => ({
        eventId: String(row.event_id),
        tenantId: String(row.tenant_id),
        schoolId: String(row.school_id),
        applicationInstanceId: String(row.application_instance_id),
        eventType: String(row.event_type) as SilAuditEventRecord['eventType'],
        actorUserId: String(row.actor_user_id),
        actorRole: String(row.actor_role),
        summary: String(row.summary),
        metadata: (row.metadata && typeof row.metadata === 'object'
          ? row.metadata
          : {}) as Record<string, unknown>,
        correlationId: String(row.correlation_id),
        createdAt: new Date(String(row.created_at)).toISOString()
      }));
    });
  }

  async appendUsageEntry(
    entry: SilUsageLedgerEntry,
    options?: { principal?: VerifiedTenantPrincipal }
  ): Promise<void> {
    await this.runWithContext(options, async client => {
      await client.query(
        `INSERT INTO production.school_sil_usage_ledger (
           usage_id, tenant_id, school_id, application_instance_id,
           user_id, user_role, role_profile_id, capability,
           model_id, prompt_tokens, candidates_tokens, total_tokens,
           billing_period, correlation_id, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::timestamptz)
         ON CONFLICT (tenant_id, usage_id) DO NOTHING`,
        [
          entry.usageId,
          entry.tenantId,
          entry.schoolId,
          entry.applicationInstanceId,
          entry.userId,
          entry.userRole,
          entry.roleProfileId,
          entry.capability,
          entry.modelId,
          entry.promptTokens,
          entry.candidatesTokens,
          entry.totalTokens,
          entry.billingPeriod,
          entry.correlationId,
          entry.createdAt
        ]
      );
    });
  }

  async listUsageEntries(
    tenantId: string,
    billingPeriod: string,
    applicationInstanceId?: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<SilUsageLedgerEntry[]> {
    return this.runWithContext({ principal }, async client => {
      const res = applicationInstanceId?.trim()
        ? await client.query<Record<string, unknown>>(
            `SELECT * FROM production.school_sil_usage_ledger
             WHERE tenant_id = $1 AND billing_period = $2 AND application_instance_id = $3
             ORDER BY created_at DESC`,
            [tenantId, billingPeriod, applicationInstanceId]
          )
        : await client.query<Record<string, unknown>>(
            `SELECT * FROM production.school_sil_usage_ledger
             WHERE tenant_id = $1 AND billing_period = $2
             ORDER BY created_at DESC`,
            [tenantId, billingPeriod]
          );
      return res.rows.map(row => ({
        usageId: String(row.usage_id),
        tenantId: String(row.tenant_id),
        schoolId: String(row.school_id),
        applicationInstanceId: String(row.application_instance_id),
        userId: String(row.user_id),
        userRole: String(row.user_role),
        roleProfileId: String(row.role_profile_id) as SilUsageLedgerEntry['roleProfileId'],
        capability: String(row.capability),
        modelId: String(row.model_id),
        promptTokens: Number(row.prompt_tokens),
        candidatesTokens: Number(row.candidates_tokens),
        totalTokens: Number(row.total_tokens),
        billingPeriod: String(row.billing_period),
        correlationId: String(row.correlation_id),
        createdAt: new Date(String(row.created_at)).toISOString()
      }));
    });
  }
}
