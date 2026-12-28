import { inTransaction } from '../db/adapters/databaseAdapter';
import type { DatabaseClient, DatabasePool } from '../db/adapters/databaseAdapter';
import type {
  WebsiteMediaAssetKind,
  WebsiteMediaAssetRecord,
  WebsiteScope
} from '../../src/types/homepageEngine';
import {
  WebsiteConcurrencyConflictError,
  computeConfigChecksum
} from './websiteSecurityAndValidation';

export interface DurableWebsiteConfigRow {
  websiteId: string;
  scope: WebsiteScope;
  tenantId: string;
  instanceId: string | null;
  siteKey: string;
  canonicalDomain: string;
  canonicalComponent: 'InstanceBrandedHomepage' | 'CurriculumServerPublicHome' | 'CurriculumFlowPublicHome';
  publicationStatus: 'draft' | 'published' | 'unpublished';
  domainVerified: boolean;
  publishedVersion: number;
  draftRevision: number;
  hasUnpublishedDraft: boolean;
  publishedConfig: unknown;
  draftConfig: unknown | null;
  accessPolicy: Record<string, unknown>;
  lastPublishedAt: string | null;
  lastPublishedBy: string | null;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

export interface DurableWebsiteVersionRow {
  versionId: string;
  websiteId: string;
  scope: WebsiteScope;
  tenantId: string;
  versionNumber: number;
  snapshot: unknown;
  publishedBy: string;
  publishedByRole: string;
  publishNote: string | null;
  rolledBackFromVersion: number | null;
  approvalId: string | null;
  checksumSha256: string;
  publishedAt: string;
}

export interface DurableWebsiteApprovalRow {
  approvalId: string;
  websiteId: string;
  scope: WebsiteScope;
  tenantId: string;
  changeType: string;
  status: 'pending_approval' | 'approved' | 'rejected' | 'superseded';
  submittedBy: string;
  submittedByRole: string;
  submittedAt: string;
  changeSummary: string;
  payload: unknown;
  reviewedBy: string | null;
  reviewedByRole: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  resultingVersion: number | null;
}

export interface DurableWebsiteAuditRow {
  auditId: string;
  websiteId: string;
  scope: WebsiteScope;
  tenantId: string;
  actorId: string;
  actorRole: string;
  operation: string;
  previousVersion: number | null;
  newVersion: number | null;
  approvalId: string | null;
  outcome: 'allowed' | 'denied' | 'conflict' | 'queued';
  correlationId: string | null;
  summary: string;
  occurredAt: string;
}

export interface AtomicPublishInput {
  websiteId: string;
  expectedPublishedVersion?: number;
  expectedDraftRevision?: number;
  nextPublishedConfig: unknown;
  nextDraftConfig: unknown;
  nextPublishedVersion: number;
  nextDraftRevision: number;
  publishedAt: string;
  publishedBy: string;
  versionRow: DurableWebsiteVersionRow;
  auditRow: DurableWebsiteAuditRow;
  approvalUpdate?: DurableWebsiteApprovalRow;
}

export interface WebsitePersistencePort {
  readonly backendKind: 'postgres' | 'in_memory_durable';
  getConfiguration(websiteId: string): Promise<DurableWebsiteConfigRow | null>;
  listConfigurations(filter?: { scope?: WebsiteScope; tenantId?: string }): Promise<DurableWebsiteConfigRow[]>;
  findConfigurationByDomain(domain: string): Promise<DurableWebsiteConfigRow | null>;
  saveConfiguration(
    row: DurableWebsiteConfigRow,
    concurrency?: { expectedDraftRevision?: number; expectedPublishedVersion?: number }
  ): Promise<DurableWebsiteConfigRow>;
  publishAtomically(input: AtomicPublishInput): Promise<DurableWebsiteConfigRow>;
  insertVersion(row: DurableWebsiteVersionRow): Promise<void>;
  listVersions(websiteId: string): Promise<DurableWebsiteVersionRow[]>;
  getVersion(websiteId: string, versionNumber: number): Promise<DurableWebsiteVersionRow | null>;
  upsertApproval(row: DurableWebsiteApprovalRow): Promise<void>;
  listApprovals(websiteId: string): Promise<DurableWebsiteApprovalRow[]>;
  getApproval(websiteId: string, approvalId: string): Promise<DurableWebsiteApprovalRow | null>;
  appendAudit(row: DurableWebsiteAuditRow): Promise<void>;
  listAudits(websiteId: string, limit?: number): Promise<DurableWebsiteAuditRow[]>;
  insertMediaAsset(asset: WebsiteMediaAssetRecord): Promise<void>;
  listMediaAssets(websiteId: string, tenantId?: string): Promise<WebsiteMediaAssetRecord[]>;
}

function deepClone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val));
}

/**
 * Shared transactional store implementing WebsitePersistencePort.
 * Enables deterministic multi-replica, restart-survival, concurrency-conflict,
 * and atomic-transaction verification in automated tests without writing local JSON files.
 */
export class InMemoryTransactionalWebsiteStore implements WebsitePersistencePort {
  public readonly backendKind = 'in_memory_durable' as const;
  private configs = new Map<string, DurableWebsiteConfigRow>();
  private versions = new Map<string, DurableWebsiteVersionRow[]>();
  private approvals = new Map<string, DurableWebsiteApprovalRow[]>();
  private audits = new Map<string, DurableWebsiteAuditRow[]>();
  private media = new Map<string, WebsiteMediaAssetRecord[]>();
  public simulateFailureOnNextPublish = false;

  async getConfiguration(websiteId: string): Promise<DurableWebsiteConfigRow | null> {
    const existing = this.configs.get(websiteId);
    return existing ? deepClone(existing) : null;
  }

  async listConfigurations(filter?: {
    scope?: WebsiteScope;
    tenantId?: string;
  }): Promise<DurableWebsiteConfigRow[]> {
    const out: DurableWebsiteConfigRow[] = [];
    for (const row of this.configs.values()) {
      if (filter?.scope && row.scope !== filter.scope) continue;
      if (filter?.tenantId && row.tenantId !== filter.tenantId) continue;
      out.push(deepClone(row));
    }
    return out;
  }

  async findConfigurationByDomain(domain: string): Promise<DurableWebsiteConfigRow | null> {
    const normalized = domain.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
    for (const row of this.configs.values()) {
      if (row.canonicalDomain.toLowerCase() === normalized) {
        return deepClone(row);
      }
      const cfg = row.publishedConfig as { aliasDomains?: string[] } | null;
      if (cfg?.aliasDomains?.some(d => d.toLowerCase() === normalized)) {
        return deepClone(row);
      }
    }
    return null;
  }

  async saveConfiguration(
    row: DurableWebsiteConfigRow,
    concurrency?: { expectedDraftRevision?: number; expectedPublishedVersion?: number }
  ): Promise<DurableWebsiteConfigRow> {
    const existing = this.configs.get(row.websiteId);
    if (existing && concurrency?.expectedDraftRevision !== undefined) {
      if (existing.draftRevision !== concurrency.expectedDraftRevision) {
        throw new WebsiteConcurrencyConflictError(
          concurrency.expectedDraftRevision,
          existing.draftRevision,
          `website '${row.websiteId}' draft`
        );
      }
    }
    if (existing && concurrency?.expectedPublishedVersion !== undefined) {
      if (existing.publishedVersion !== concurrency.expectedPublishedVersion) {
        throw new WebsiteConcurrencyConflictError(
          concurrency.expectedPublishedVersion,
          existing.publishedVersion,
          `website '${row.websiteId}' published version`
        );
      }
    }
    const stored = deepClone(row);
    this.configs.set(row.websiteId, stored);
    return deepClone(stored);
  }

  async publishAtomically(input: AtomicPublishInput): Promise<DurableWebsiteConfigRow> {
    const existing = this.configs.get(input.websiteId);
    if (!existing) {
      throw new Error(`WEBSITE_NOT_FOUND: Website '${input.websiteId}' does not exist.`);
    }
    if (
      input.expectedPublishedVersion !== undefined &&
      existing.publishedVersion !== input.expectedPublishedVersion
    ) {
      throw new WebsiteConcurrencyConflictError(
        input.expectedPublishedVersion,
        existing.publishedVersion,
        `website '${input.websiteId}' published version`
      );
    }
    if (
      input.expectedDraftRevision !== undefined &&
      existing.draftRevision !== input.expectedDraftRevision
    ) {
      throw new WebsiteConcurrencyConflictError(
        input.expectedDraftRevision,
        existing.draftRevision,
        `website '${input.websiteId}' draft`
      );
    }

    // Snapshot before commit for atomic rollback on simulated failure
    const prevConfig = deepClone(existing);
    const prevVersions = deepClone(this.versions.get(input.websiteId) || []);
    const prevApprovals = deepClone(this.approvals.get(input.websiteId) || []);
    const prevAudits = deepClone(this.audits.get(input.websiteId) || []);

    try {
      if (this.simulateFailureOnNextPublish) {
        this.simulateFailureOnNextPublish = false;
        throw new Error('SIMULATED_TRANSACTION_FAILURE: Atomic publish aborted before commit.');
      }

      const nextConfig: DurableWebsiteConfigRow = {
        ...prevConfig,
        publicationStatus: 'published',
        publishedVersion: input.nextPublishedVersion,
        draftRevision: input.nextDraftRevision,
        hasUnpublishedDraft: false,
        publishedConfig: deepClone(input.nextPublishedConfig),
        draftConfig: deepClone(input.nextDraftConfig),
        lastPublishedAt: input.publishedAt,
        lastPublishedBy: input.publishedBy,
        updatedAt: input.publishedAt,
        updatedBy: input.publishedBy
      };

      this.configs.set(input.websiteId, nextConfig);

      const nextVersions = [deepClone(input.versionRow), ...prevVersions];
      this.versions.set(input.websiteId, nextVersions);

      if (input.approvalUpdate) {
        const idx = prevApprovals.findIndex(a => a.approvalId === input.approvalUpdate!.approvalId);
        if (idx >= 0) {
          prevApprovals[idx] = deepClone(input.approvalUpdate);
        } else {
          prevApprovals.unshift(deepClone(input.approvalUpdate));
        }
        this.approvals.set(input.websiteId, prevApprovals);
      }

      const nextAudits = [deepClone(input.auditRow), ...prevAudits];
      this.audits.set(input.websiteId, nextAudits);

      return deepClone(nextConfig);
    } catch (error) {
      // Atomic rollback
      this.configs.set(input.websiteId, prevConfig);
      this.versions.set(input.websiteId, prevVersions);
      this.approvals.set(input.websiteId, prevApprovals);
      this.audits.set(input.websiteId, prevAudits);
      throw error;
    }
  }

  async insertVersion(row: DurableWebsiteVersionRow): Promise<void> {
    const existing = this.versions.get(row.websiteId) || [];
    if (existing.some(v => v.versionNumber === row.versionNumber)) return;
    existing.unshift(deepClone(row));
    existing.sort((a, b) => b.versionNumber - a.versionNumber);
    this.versions.set(row.websiteId, existing);
  }

  async listVersions(websiteId: string): Promise<DurableWebsiteVersionRow[]> {
    return deepClone(this.versions.get(websiteId) || []);
  }

  async getVersion(websiteId: string, versionNumber: number): Promise<DurableWebsiteVersionRow | null> {
    const found = (this.versions.get(websiteId) || []).find(v => v.versionNumber === versionNumber);
    return found ? deepClone(found) : null;
  }

  async upsertApproval(row: DurableWebsiteApprovalRow): Promise<void> {
    const existing = this.approvals.get(row.websiteId) || [];
    const idx = existing.findIndex(a => a.approvalId === row.approvalId);
    if (idx >= 0) {
      existing[idx] = deepClone(row);
    } else {
      existing.unshift(deepClone(row));
    }
    this.approvals.set(row.websiteId, existing);
  }

  async listApprovals(websiteId: string): Promise<DurableWebsiteApprovalRow[]> {
    return deepClone(this.approvals.get(websiteId) || []);
  }

  async getApproval(websiteId: string, approvalId: string): Promise<DurableWebsiteApprovalRow | null> {
    const found = (this.approvals.get(websiteId) || []).find(a => a.approvalId === approvalId);
    return found ? deepClone(found) : null;
  }

  async appendAudit(row: DurableWebsiteAuditRow): Promise<void> {
    const existing = this.audits.get(row.websiteId) || [];
    existing.unshift(deepClone(row));
    this.audits.set(row.websiteId, existing);
  }

  async listAudits(websiteId: string, limit = 100): Promise<DurableWebsiteAuditRow[]> {
    return deepClone((this.audits.get(websiteId) || []).slice(0, limit));
  }

  async insertMediaAsset(asset: WebsiteMediaAssetRecord): Promise<void> {
    const existing = this.media.get(asset.websiteId) || [];
    existing.unshift(deepClone(asset));
    this.media.set(asset.websiteId, existing);
  }

  async listMediaAssets(websiteId: string, tenantId?: string): Promise<WebsiteMediaAssetRecord[]> {
    const all = this.media.get(websiteId) || [];
    const filtered = tenantId ? all.filter(m => m.tenantId === tenantId) : all;
    return deepClone(filtered);
  }
}

/**
 * Authoritative PostgreSQL implementation of WebsitePersistencePort
 * backed by Migration 105 tables with FORCE RLS and parameterized SQL.
 */
export class PostgresWebsiteRepository implements WebsitePersistencePort {
  public readonly backendKind = 'postgres' as const;
  private readonly getPool: () => DatabasePool | undefined;

  constructor(getPool: () => DatabasePool | undefined) {
    this.getPool = getPool;
  }

  private requirePool(): DatabasePool {
    const pool = this.getPool();
    if (!pool) {
      throw new Error('POSTGRES_POOL_UNAVAILABLE: Durable PostgreSQL database pool is not configured.');
    }
    return pool;
  }

  private async setControlPlaneRlsContext(client: DatabaseClient): Promise<void> {
    await client.query(`SELECT set_config('app.authorization_context_kind', 'control_plane', true)`);
    await client.query(`SELECT set_config('app.is_control_plane_verified', 'true', true)`);
  }

  private mapConfigRow(raw: Record<string, unknown>): DurableWebsiteConfigRow {
    return {
      websiteId: String(raw.website_id),
      scope: raw.scope as WebsiteScope,
      tenantId: String(raw.tenant_id),
      instanceId: raw.instance_id ? String(raw.instance_id) : null,
      siteKey: String(raw.site_key),
      canonicalDomain: String(raw.canonical_domain),
      canonicalComponent: raw.canonical_component as DurableWebsiteConfigRow['canonicalComponent'],
      publicationStatus: raw.publication_status as DurableWebsiteConfigRow['publicationStatus'],
      domainVerified: Boolean(raw.domain_verified),
      publishedVersion: Number(raw.published_version),
      draftRevision: Number(raw.draft_revision),
      hasUnpublishedDraft: Boolean(raw.has_unpublished_draft),
      publishedConfig: raw.published_config_json,
      draftConfig: raw.draft_config_json ?? null,
      accessPolicy: (raw.access_policy_json as Record<string, unknown>) || {},
      lastPublishedAt: raw.last_published_at ? new Date(String(raw.last_published_at)).toISOString() : null,
      lastPublishedBy: raw.last_published_by ? String(raw.last_published_by) : null,
      createdAt: new Date(String(raw.created_at)).toISOString(),
      updatedAt: new Date(String(raw.updated_at)).toISOString(),
      updatedBy: String(raw.updated_by)
    };
  }

  async getConfiguration(websiteId: string): Promise<DurableWebsiteConfigRow | null> {
    return inTransaction(this.requirePool(), async client => {
      await this.setControlPlaneRlsContext(client);
      const res = await client.query(
        `SELECT * FROM production.website_configurations WHERE website_id = $1`,
        [websiteId]
      );
      return res.rows[0] ? this.mapConfigRow(res.rows[0] as Record<string, unknown>) : null;
    });
  }

  async listConfigurations(filter?: {
    scope?: WebsiteScope;
    tenantId?: string;
  }): Promise<DurableWebsiteConfigRow[]> {
    return inTransaction(this.requirePool(), async client => {
      await this.setControlPlaneRlsContext(client);
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (filter?.scope) {
        params.push(filter.scope);
        conditions.push(`scope = $${params.length}`);
      }
      if (filter?.tenantId) {
        params.push(filter.tenantId);
        conditions.push(`tenant_id = $${params.length}`);
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const res = await client.query(
        `SELECT * FROM production.website_configurations ${whereClause} ORDER BY updated_at DESC`,
        params
      );
      return res.rows.map(r => this.mapConfigRow(r as Record<string, unknown>));
    });
  }

  async findConfigurationByDomain(domain: string): Promise<DurableWebsiteConfigRow | null> {
    const normalized = domain.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
    return inTransaction(this.requirePool(), async client => {
      await this.setControlPlaneRlsContext(client);
      const res = await client.query(
        `SELECT * FROM production.website_configurations WHERE lower(canonical_domain) = $1 LIMIT 1`,
        [normalized]
      );
      return res.rows[0] ? this.mapConfigRow(res.rows[0] as Record<string, unknown>) : null;
    });
  }

  async saveConfiguration(
    row: DurableWebsiteConfigRow,
    concurrency?: { expectedDraftRevision?: number; expectedPublishedVersion?: number }
  ): Promise<DurableWebsiteConfigRow> {
    return inTransaction(this.requirePool(), async client => {
      await this.setControlPlaneRlsContext(client);
      const existingRes = await client.query(
        `SELECT published_version, draft_revision FROM production.website_configurations WHERE website_id = $1 FOR UPDATE`,
        [row.websiteId]
      );
      if (existingRes.rows[0]) {
        const curDraftRev = Number((existingRes.rows[0] as Record<string, unknown>).draft_revision);
        const curPubVer = Number((existingRes.rows[0] as Record<string, unknown>).published_version);
        if (concurrency?.expectedDraftRevision !== undefined && curDraftRev !== concurrency.expectedDraftRevision) {
          throw new WebsiteConcurrencyConflictError(concurrency.expectedDraftRevision, curDraftRev);
        }
        if (
          concurrency?.expectedPublishedVersion !== undefined &&
          curPubVer !== concurrency.expectedPublishedVersion
        ) {
          throw new WebsiteConcurrencyConflictError(concurrency.expectedPublishedVersion, curPubVer);
        }
      }

      const upsertRes = await client.query(
        `INSERT INTO production.website_configurations (
          website_id, scope, tenant_id, instance_id, site_key, canonical_domain, canonical_component,
          publication_status, domain_verified, published_version, draft_revision, has_unpublished_draft,
          published_config_json, draft_config_json, access_policy_json,
          last_published_at, last_published_by, created_at, updated_at, updated_by
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12,
          $13::jsonb, $14::jsonb, $15::jsonb,
          $16, $17, $18, $19, $20
        )
        ON CONFLICT (website_id) DO UPDATE SET
          canonical_domain = EXCLUDED.canonical_domain,
          publication_status = EXCLUDED.publication_status,
          domain_verified = EXCLUDED.domain_verified,
          published_version = EXCLUDED.published_version,
          draft_revision = EXCLUDED.draft_revision,
          has_unpublished_draft = EXCLUDED.has_unpublished_draft,
          published_config_json = EXCLUDED.published_config_json,
          draft_config_json = EXCLUDED.draft_config_json,
          access_policy_json = EXCLUDED.access_policy_json,
          last_published_at = EXCLUDED.last_published_at,
          last_published_by = EXCLUDED.last_published_by,
          updated_at = EXCLUDED.updated_at,
          updated_by = EXCLUDED.updated_by
        RETURNING *`,
        [
          row.websiteId,
          row.scope,
          row.tenantId,
          row.instanceId,
          row.siteKey,
          row.canonicalDomain,
          row.canonicalComponent,
          row.publicationStatus,
          row.domainVerified,
          row.publishedVersion,
          row.draftRevision,
          row.hasUnpublishedDraft,
          JSON.stringify(row.publishedConfig),
          row.draftConfig ? JSON.stringify(row.draftConfig) : null,
          JSON.stringify(row.accessPolicy || {}),
          row.lastPublishedAt,
          row.lastPublishedBy,
          row.createdAt,
          row.updatedAt,
          row.updatedBy
        ]
      );
      return this.mapConfigRow(upsertRes.rows[0] as Record<string, unknown>);
    });
  }

  async publishAtomically(input: AtomicPublishInput): Promise<DurableWebsiteConfigRow> {
    return inTransaction(this.requirePool(), async client => {
      await this.setControlPlaneRlsContext(client);
      const lockRes = await client.query(
        `SELECT * FROM production.website_configurations WHERE website_id = $1 FOR UPDATE`,
        [input.websiteId]
      );
      if (!lockRes.rows[0]) {
        throw new Error(`WEBSITE_NOT_FOUND: Website '${input.websiteId}' not found.`);
      }
      const existing = this.mapConfigRow(lockRes.rows[0] as Record<string, unknown>);
      if (
        input.expectedPublishedVersion !== undefined &&
        existing.publishedVersion !== input.expectedPublishedVersion
      ) {
        throw new WebsiteConcurrencyConflictError(
          input.expectedPublishedVersion,
          existing.publishedVersion
        );
      }
      if (
        input.expectedDraftRevision !== undefined &&
        existing.draftRevision !== input.expectedDraftRevision
      ) {
        throw new WebsiteConcurrencyConflictError(input.expectedDraftRevision, existing.draftRevision);
      }

      const updatedRes = await client.query(
        `UPDATE production.website_configurations
         SET publication_status = 'published',
             published_version = $2,
             draft_revision = $3,
             has_unpublished_draft = false,
             published_config_json = $4::jsonb,
             draft_config_json = $5::jsonb,
             last_published_at = $6,
             last_published_by = $7,
             updated_at = $6,
             updated_by = $7
         WHERE website_id = $1
         RETURNING *`,
        [
          input.websiteId,
          input.nextPublishedVersion,
          input.nextDraftRevision,
          JSON.stringify(input.nextPublishedConfig),
          JSON.stringify(input.nextDraftConfig),
          input.publishedAt,
          input.publishedBy
        ]
      );

      const v = input.versionRow;
      await client.query(
        `INSERT INTO production.website_versions (
          version_id, website_id, scope, tenant_id, version_number, snapshot_json,
          published_by, published_by_role, publish_note, rolled_back_from_version,
          approval_id, checksum_sha256, published_at
        ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13)`,
        [
          v.versionId,
          v.websiteId,
          v.scope,
          v.tenantId,
          v.versionNumber,
          JSON.stringify(v.snapshot),
          v.publishedBy,
          v.publishedByRole,
          v.publishNote,
          v.rolledBackFromVersion,
          v.approvalId,
          v.checksumSha256 || computeConfigChecksum(v.snapshot),
          v.publishedAt
        ]
      );

      if (input.approvalUpdate) {
        const a = input.approvalUpdate;
        await client.query(
          `UPDATE production.website_approvals
           SET status = $2, reviewed_by = $3, reviewed_by_role = $4,
               reviewed_at = $5, review_note = $6, resulting_version = $7
           WHERE approval_id = $1 AND website_id = $8`,
          [
            a.approvalId,
            a.status,
            a.reviewedBy,
            a.reviewedByRole,
            a.reviewedAt,
            a.reviewNote,
            a.resultingVersion,
            a.websiteId
          ]
        );
      }

      const au = input.auditRow;
      await client.query(
        `INSERT INTO production.website_audit_logs (
          audit_id, website_id, scope, tenant_id, actor_id, actor_role, operation,
          previous_version, new_version, approval_id, outcome, correlation_id, summary, occurred_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          au.auditId,
          au.websiteId,
          au.scope,
          au.tenantId,
          au.actorId,
          au.actorRole,
          au.operation,
          au.previousVersion,
          au.newVersion,
          au.approvalId,
          au.outcome,
          au.correlationId,
          au.summary,
          au.occurredAt
        ]
      );

      return this.mapConfigRow(updatedRes.rows[0] as Record<string, unknown>);
    });
  }

  async insertVersion(row: DurableWebsiteVersionRow): Promise<void> {
    await inTransaction(this.requirePool(), async client => {
      await this.setControlPlaneRlsContext(client);
      await client.query(
        `INSERT INTO production.website_versions (
          version_id, website_id, scope, tenant_id, version_number, snapshot_json,
          published_by, published_by_role, publish_note, rolled_back_from_version,
          approval_id, checksum_sha256, published_at
        ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT (website_id, version_number) DO NOTHING`,
        [
          row.versionId,
          row.websiteId,
          row.scope,
          row.tenantId,
          row.versionNumber,
          JSON.stringify(row.snapshot),
          row.publishedBy,
          row.publishedByRole,
          row.publishNote,
          row.rolledBackFromVersion,
          row.approvalId,
          row.checksumSha256,
          row.publishedAt
        ]
      );
    });
  }

  async listVersions(websiteId: string): Promise<DurableWebsiteVersionRow[]> {
    return inTransaction(this.requirePool(), async client => {
      await this.setControlPlaneRlsContext(client);
      const res = await client.query(
        `SELECT * FROM production.website_versions WHERE website_id = $1 ORDER BY version_number DESC`,
        [websiteId]
      );
      return res.rows.map(raw => {
        const r = raw as Record<string, unknown>;
        return {
          versionId: String(r.version_id),
          websiteId: String(r.website_id),
          scope: r.scope as WebsiteScope,
          tenantId: String(r.tenant_id),
          versionNumber: Number(r.version_number),
          snapshot: r.snapshot_json,
          publishedBy: String(r.published_by),
          publishedByRole: String(r.published_by_role),
          publishNote: r.publish_note ? String(r.publish_note) : null,
          rolledBackFromVersion: r.rolled_back_from_version ? Number(r.rolled_back_from_version) : null,
          approvalId: r.approval_id ? String(r.approval_id) : null,
          checksumSha256: String(r.checksum_sha256),
          publishedAt: new Date(String(r.published_at)).toISOString()
        };
      });
    });
  }

  async getVersion(websiteId: string, versionNumber: number): Promise<DurableWebsiteVersionRow | null> {
    const versions = await this.listVersions(websiteId);
    return versions.find(v => v.versionNumber === versionNumber) ?? null;
  }

  async upsertApproval(row: DurableWebsiteApprovalRow): Promise<void> {
    await inTransaction(this.requirePool(), async client => {
      await this.setControlPlaneRlsContext(client);
      await client.query(
        `INSERT INTO production.website_approvals (
          approval_id, website_id, scope, tenant_id, change_type, status,
          submitted_by, submitted_by_role, submitted_at, change_summary, payload_json,
          reviewed_by, reviewed_by_role, reviewed_at, review_note, resulting_version
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16)
        ON CONFLICT (approval_id) DO UPDATE SET
          status = EXCLUDED.status,
          reviewed_by = EXCLUDED.reviewed_by,
          reviewed_by_role = EXCLUDED.reviewed_by_role,
          reviewed_at = EXCLUDED.reviewed_at,
          review_note = EXCLUDED.review_note,
          resulting_version = EXCLUDED.resulting_version`,
        [
          row.approvalId,
          row.websiteId,
          row.scope,
          row.tenantId,
          row.changeType,
          row.status,
          row.submittedBy,
          row.submittedByRole,
          row.submittedAt,
          row.changeSummary,
          JSON.stringify(row.payload),
          row.reviewedBy,
          row.reviewedByRole,
          row.reviewedAt,
          row.reviewNote,
          row.resultingVersion
        ]
      );
    });
  }

  async listApprovals(websiteId: string): Promise<DurableWebsiteApprovalRow[]> {
    return inTransaction(this.requirePool(), async client => {
      await this.setControlPlaneRlsContext(client);
      const res = await client.query(
        `SELECT * FROM production.website_approvals WHERE website_id = $1 ORDER BY submitted_at DESC`,
        [websiteId]
      );
      return res.rows.map(raw => {
        const r = raw as Record<string, unknown>;
        return {
          approvalId: String(r.approval_id),
          websiteId: String(r.website_id),
          scope: r.scope as WebsiteScope,
          tenantId: String(r.tenant_id),
          changeType: String(r.change_type),
          status: r.status as DurableWebsiteApprovalRow['status'],
          submittedBy: String(r.submitted_by),
          submittedByRole: String(r.submitted_by_role),
          submittedAt: new Date(String(r.submitted_at)).toISOString(),
          changeSummary: String(r.change_summary),
          payload: r.payload_json,
          reviewedBy: r.reviewed_by ? String(r.reviewed_by) : null,
          reviewedByRole: r.reviewed_by_role ? String(r.reviewed_by_role) : null,
          reviewedAt: r.reviewed_at ? new Date(String(r.reviewed_at)).toISOString() : null,
          reviewNote: r.review_note ? String(r.review_note) : null,
          resultingVersion: r.resulting_version ? Number(r.resulting_version) : null
        };
      });
    });
  }

  async getApproval(websiteId: string, approvalId: string): Promise<DurableWebsiteApprovalRow | null> {
    const all = await this.listApprovals(websiteId);
    return all.find(a => a.approvalId === approvalId) ?? null;
  }

  async appendAudit(row: DurableWebsiteAuditRow): Promise<void> {
    await inTransaction(this.requirePool(), async client => {
      await this.setControlPlaneRlsContext(client);
      await client.query(
        `INSERT INTO production.website_audit_logs (
          audit_id, website_id, scope, tenant_id, actor_id, actor_role, operation,
          previous_version, new_version, approval_id, outcome, correlation_id, summary, occurred_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          row.auditId,
          row.websiteId,
          row.scope,
          row.tenantId,
          row.actorId,
          row.actorRole,
          row.operation,
          row.previousVersion,
          row.newVersion,
          row.approvalId,
          row.outcome,
          row.correlationId,
          row.summary,
          row.occurredAt
        ]
      );
    });
  }

  async listAudits(websiteId: string, limit = 100): Promise<DurableWebsiteAuditRow[]> {
    return inTransaction(this.requirePool(), async client => {
      await this.setControlPlaneRlsContext(client);
      const res = await client.query(
        `SELECT * FROM production.website_audit_logs WHERE website_id = $1 ORDER BY occurred_at DESC LIMIT $2`,
        [websiteId, Math.max(1, Math.min(500, limit))]
      );
      return res.rows.map(raw => {
        const r = raw as Record<string, unknown>;
        return {
          auditId: String(r.audit_id),
          websiteId: String(r.website_id),
          scope: r.scope as WebsiteScope,
          tenantId: String(r.tenant_id),
          actorId: String(r.actor_id),
          actorRole: String(r.actor_role),
          operation: String(r.operation),
          previousVersion: r.previous_version !== null && r.previous_version !== undefined ? Number(r.previous_version) : null,
          newVersion: r.new_version !== null && r.new_version !== undefined ? Number(r.new_version) : null,
          approvalId: r.approval_id ? String(r.approval_id) : null,
          outcome: r.outcome as DurableWebsiteAuditRow['outcome'],
          correlationId: r.correlation_id ? String(r.correlation_id) : null,
          summary: String(r.summary),
          occurredAt: new Date(String(r.occurred_at)).toISOString()
        };
      });
    });
  }

  async insertMediaAsset(asset: WebsiteMediaAssetRecord): Promise<void> {
    await inTransaction(this.requirePool(), async client => {
      await this.setControlPlaneRlsContext(client);
      await client.query(
        `INSERT INTO production.website_media_assets (
          asset_id, website_id, scope, tenant_id, asset_kind, file_name, mime_type,
          byte_size, storage_object_key, public_url, checksum_sha256, uploaded_by, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          asset.assetId,
          asset.websiteId,
          asset.scope,
          asset.tenantId,
          asset.assetKind,
          asset.fileName,
          asset.mimeType,
          asset.byteSize,
          asset.storageObjectKey,
          asset.publicUrl,
          asset.checksumSha256,
          asset.uploadedBy,
          asset.createdAt
        ]
      );
    });
  }

  async listMediaAssets(websiteId: string, tenantId?: string): Promise<WebsiteMediaAssetRecord[]> {
    return inTransaction(this.requirePool(), async client => {
      await this.setControlPlaneRlsContext(client);
      const params: unknown[] = [websiteId];
      let sql = `SELECT * FROM production.website_media_assets WHERE website_id = $1`;
      if (tenantId) {
        params.push(tenantId);
        sql += ` AND tenant_id = $2`;
      }
      sql += ` ORDER BY created_at DESC`;
      const res = await client.query(sql, params);
      return res.rows.map(raw => {
        const r = raw as Record<string, unknown>;
        return {
          assetId: String(r.asset_id),
          websiteId: String(r.website_id),
          scope: r.scope as WebsiteScope,
          tenantId: String(r.tenant_id),
          assetKind: r.asset_kind as WebsiteMediaAssetKind,
          fileName: String(r.file_name),
          mimeType: String(r.mime_type),
          byteSize: Number(r.byte_size),
          storageObjectKey: String(r.storage_object_key),
          publicUrl: String(r.public_url),
          checksumSha256: String(r.checksum_sha256),
          uploadedBy: String(r.uploaded_by),
          createdAt: new Date(String(r.created_at)).toISOString()
        };
      });
    });
  }
}
