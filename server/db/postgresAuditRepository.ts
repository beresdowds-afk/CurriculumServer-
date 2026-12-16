import crypto from 'node:crypto';
import type { DatabaseClient, DatabasePool } from './postgres';
import { inTransaction } from './postgres';
import { applyControlPlaneContextIfConfigured } from './tenantContext';
import {
  type AuditSigningAlgorithm,
  type AuditSigningCapability,
  AuditSigningGovernanceError,
  type AuditSigningKeyGovernanceService,
  LEGACY_HMAC_DEFAULT_KEY_VERSION
} from '../security/auditSigningKeyGovernance';
import {
  buildCanonicalCheckpointManifest,
  verifyAuditCheckpointsAsync
} from '../security/auditCheckpointVerifier';
import {
  type AuditLedgerIntegrityResult,
  type AuditLogOptions,
  type EnterpriseAuditEvent,
  UNKNOWN_CLIENT_IP,
  buildCanonicalAuditPayload,
  canonicalDeterministicStringify,
  escapeCsvAuditCell,
  getAuditSigningKey,
  sanitizeAuditEventForExport,
  sanitizeAuditInput
} from '../../src/services/tamperEvidentAuditService';

export interface AuditCheckpoint {
  checkpointId: string;
  startSequence: number;
  endSequence: number;
  eventCount: number;
  chainedRootHash: string;
  timestamp: string;
  signedBy: string;
  signature: string;
  signingKeyVersion?: string;
  signingAlgorithm?: AuditSigningAlgorithm;
}

export interface AuditQueryFilters {
  tenantId?: string;
  actor?: string;
  action?: string;
  startDate?: string;
  endDate?: string;
  limit?: number;
}

export interface PostgresAuditRepositoryOptions {
  chainId?: string;
  checkpointInterval?: number;
  instanceId?: string;
  autoBootstrapGenesis?: boolean;
  keyGovernance?: AuditSigningKeyGovernanceService;
  callerService?: string;
}

export const CENTRAL_AUDIT_GENESIS_PREV_HASH =
  '0000000000000000000000000000000000000000000000000000000000000000';
export const CENTRAL_AUDIT_DEFAULT_CHAIN_ID = 'global';
export const CENTRAL_AUDIT_ADVISORY_LOCK_KEY = 737_294_001;
export const CENTRAL_AUDIT_CHECKPOINT_INTERVAL = 10;
const LEGACY_CHECKPOINT_SIGNER = 'CurriculumServer Audit Authority (HMAC-SHA256)';
const KMS_CHECKPOINT_SIGNER = 'CurriculumServer Audit Authority (Cloud KMS ECDSA-P256-SHA256)';

interface ChainHeadRow {
  chain_id: string;
  last_sequence_number: string | number;
  last_entry_hash: string;
  last_checkpoint_sequence: string | number;
}

interface AuditEventRow {
  sequence_number: string | number;
  event_id: string;
  chain_id: string;
  recorded_at: string | Date;
  timestamp_iso: string;
  actor: string;
  actor_id: string;
  actor_role: string;
  action: string;
  target: string;
  result: string;
  outcome: 'SUCCESS' | 'FAILURE' | 'BLOCKED';
  details: string;
  reason: string;
  tenant_id: string;
  tenant_school_name: string | null;
  resource_type: string;
  resource_id: string;
  correlation_id: string;
  ip_address: string;
  device_metadata: string;
  redacted_metadata: Record<string, unknown> | string | null;
  previous_entry_hash: string;
  entry_hash: string;
  signature: string;
  signing_key_version?: string | null;
  signing_algorithm?: AuditSigningAlgorithm | null;
  writer_instance_id: string | null;
}

interface AuditCheckpointRow {
  checkpoint_id: string;
  chain_id: string;
  start_sequence: string | number;
  end_sequence: string | number;
  event_count: string | number;
  chained_root_hash: string;
  timestamp_iso: string;
  signed_by: string;
  signature: string;
  signing_key_version?: string | null;
  signing_algorithm?: AuditSigningAlgorithm | null;
}

function computeSha256(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function computeHmac(secret: string, content: string): string {
  return crypto.createHmac('sha256', secret).update(content, 'utf8').digest('hex');
}

function safeCompare(a: string, b: string): boolean {
  try {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, ch => `\\${ch}`);
}

function parseRedactedMetadata(raw: AuditEventRow['redacted_metadata']): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function mapEventRow(row: AuditEventRow): EnterpriseAuditEvent {
  return {
    id: row.event_id,
    sequenceNumber: Number(row.sequence_number),
    timestamp: row.timestamp_iso,
    actor: row.actor,
    actorId: row.actor_id,
    actorRole: row.actor_role,
    action: row.action as EnterpriseAuditEvent['action'],
    target: row.target,
    result: row.result,
    outcome: row.outcome,
    details: row.details,
    reason: row.reason,
    tenantId: row.tenant_id,
    tenantSchoolName: row.tenant_school_name ?? undefined,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    correlationId: row.correlation_id,
    ipAddress: row.ip_address,
    deviceMetadata: row.device_metadata,
    redactedMetadata: parseRedactedMetadata(row.redacted_metadata),
    previousEntryHash: row.previous_entry_hash.trim(),
    entryHash: row.entry_hash.trim(),
    signature: row.signature.trim(),
    signingKeyVersion: row.signing_key_version?.trim() || LEGACY_HMAC_DEFAULT_KEY_VERSION,
    signingAlgorithm: row.signing_algorithm || 'LEGACY_HMAC_SHA256'
  };
}

function mapCheckpointRow(row: AuditCheckpointRow): AuditCheckpoint {
  return {
    checkpointId: row.checkpoint_id,
    startSequence: Number(row.start_sequence),
    endSequence: Number(row.end_sequence),
    eventCount: Number(row.event_count),
    chainedRootHash: row.chained_root_hash.trim(),
    timestamp: row.timestamp_iso,
    signedBy: row.signed_by,
    signature: row.signature.trim(),
    signingKeyVersion: row.signing_key_version?.trim() || LEGACY_HMAC_DEFAULT_KEY_VERSION,
    signingAlgorithm: row.signing_algorithm || 'LEGACY_HMAC_SHA256'
  };
}

export function buildCheckpointManifestCanonical(checkpoint: {
  checkpointId: string;
  startSequence: number;
  endSequence: number;
  eventCount: number;
  chainedRootHash: string;
  timestamp: string;
  signedBy: string;
}): string {
  return buildCanonicalCheckpointManifest(checkpoint);
}

export function verifySignedCheckpoint(checkpoint: AuditCheckpoint, secret: string): boolean {
  const manifestToSign = buildCheckpointManifestCanonical(checkpoint);
  const expectedSignature = computeHmac(secret, manifestToSign);
  return safeCompare(checkpoint.signature, expectedSignature);
}

/**
 * Durable, multi-instance, concurrency-safe PostgreSQL repository for the central
 * tamper-evident audit ledger and its transactionally-bound cryptographic checkpoints.
 *
 * Integrates with `AuditSigningKeyGovernanceService` for Cloud KMS asymmetric
 * ECDSA-P256-SHA256 signing, key-version tagging, safe rotation, and historical
 * verification across both rotated KMS versions and pre-migration legacy HMAC records.
 */
export class PostgresAuditRepository {
  private readonly chainId: string;
  private readonly checkpointInterval: number;
  private readonly instanceId: string;
  private readonly autoBootstrapGenesis: boolean;
  private readonly callerService: string;
  private keyGovernance: AuditSigningKeyGovernanceService | null;
  private signingCapability: AuditSigningCapability | null = null;

  constructor(
    private readonly pool: DatabasePool,
    options: PostgresAuditRepositoryOptions = {}
  ) {
    this.chainId = options.chainId || CENTRAL_AUDIT_DEFAULT_CHAIN_ID;
    this.checkpointInterval = options.checkpointInterval ?? CENTRAL_AUDIT_CHECKPOINT_INTERVAL;
    this.instanceId =
      options.instanceId ||
      process.env.K_REVISION ||
      process.env.HOSTNAME ||
      `pid-${process.pid}`;
    this.autoBootstrapGenesis = options.autoBootstrapGenesis ?? true;
    this.callerService = options.callerService || 'curriculum-server-audit-ledger';
    this.keyGovernance = options.keyGovernance ?? null;
    if (this.keyGovernance) {
      this.signingCapability = this.keyGovernance.issueSigningCapability(this.callerService);
    }
  }

  public attachKeyGovernance(governance: AuditSigningKeyGovernanceService): void {
    this.keyGovernance = governance;
    this.signingCapability = governance.issueSigningCapability(this.callerService);
  }

  public getKeyGovernance(): AuditSigningKeyGovernanceService | null {
    return this.keyGovernance;
  }

  private async signAuditPayload(
    purpose: 'audit_event' | 'audit_checkpoint',
    payload: string
  ): Promise<{
    signature: string;
    signingKeyVersion: string;
    signingAlgorithm: AuditSigningAlgorithm;
  }> {
    if (this.keyGovernance && this.keyGovernance.hasActiveKmsSigningKey()) {
      const proof = await this.keyGovernance.signPayload(payload, {
        callerService: this.callerService,
        purpose,
        actorPrincipal: this.instanceId,
        capability: this.signingCapability ?? undefined
      });
      return proof;
    }

    // Production fail-closed guard: never sign with legacy HMAC or fallback keys in production
    if (process.env.NODE_ENV === 'production') {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_CONFIG_MISSING',
        'FATAL SECURITY ERROR: Production audit signing requires an active Cloud KMS signing key version. Refusing to sign without Cloud KMS governance.',
        503
      );
    }

    // Non-production local development / testing fallback
    const secret = getAuditSigningKey();
    return {
      signature: computeHmac(secret, payload),
      signingKeyVersion: LEGACY_HMAC_DEFAULT_KEY_VERSION,
      signingAlgorithm: 'LEGACY_HMAC_SHA256'
    };
  }

  private async buildSignedCheckpointAsync(
    startSequence: number,
    endSequence: number,
    chainedRootHash: string
  ): Promise<AuditCheckpoint> {
    const now = new Date().toISOString();
    const eventCount = endSequence - startSequence + 1;
    const checkpointId = `chk_seq_${String(endSequence).padStart(6, '0')}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const useKms = Boolean(this.keyGovernance?.hasActiveKmsSigningKey());
    const signedBy = useKms ? KMS_CHECKPOINT_SIGNER : LEGACY_CHECKPOINT_SIGNER;

    const manifestCanonical = buildCheckpointManifestCanonical({
      checkpointId,
      startSequence,
      endSequence,
      eventCount,
      chainedRootHash,
      timestamp: now,
      signedBy
    });

    const proof = await this.signAuditPayload('audit_checkpoint', manifestCanonical);

    return {
      checkpointId,
      startSequence,
      endSequence,
      eventCount,
      chainedRootHash,
      timestamp: now,
      signedBy,
      signature: proof.signature,
      signingKeyVersion: proof.signingKeyVersion,
      signingAlgorithm: proof.signingAlgorithm
    };
  }

  private async lockChainHead(client: DatabaseClient): Promise<{
    lastSequenceNumber: number;
    lastEntryHash: string;
    lastCheckpointSequence: number;
  }> {
    await client.query('SELECT pg_advisory_xact_lock($1)', [CENTRAL_AUDIT_ADVISORY_LOCK_KEY]);
    await client.query(
      `INSERT INTO control_plane.central_audit_chain_head (
         chain_id, last_sequence_number, last_entry_hash, last_checkpoint_sequence
       ) VALUES ($1, 0, $2, 0)
       ON CONFLICT (chain_id) DO NOTHING`,
      [this.chainId, CENTRAL_AUDIT_GENESIS_PREV_HASH]
    );
    const headResult = await client.query<ChainHeadRow>(
      `SELECT chain_id, last_sequence_number, last_entry_hash, last_checkpoint_sequence
       FROM control_plane.central_audit_chain_head
       WHERE chain_id = $1
       FOR UPDATE`,
      [this.chainId]
    );
    const head = headResult.rows[0];
    if (!head) {
      throw new Error(`Central audit chain head "${this.chainId}" could not be locked.`);
    }
    return {
      lastSequenceNumber: Number(head.last_sequence_number),
      lastEntryHash: head.last_entry_hash.trim(),
      lastCheckpointSequence: Number(head.last_checkpoint_sequence)
    };
  }

  private async insertEventRow(client: DatabaseClient, entry: EnterpriseAuditEvent): Promise<void> {
    await client.query(
      `INSERT INTO control_plane.central_audit_events (
         sequence_number,
         event_id,
         chain_id,
         recorded_at,
         timestamp_iso,
         actor,
         actor_id,
         actor_role,
         action,
         target,
         result,
         outcome,
         details,
         reason,
         tenant_id,
         tenant_school_name,
         resource_type,
         resource_id,
         correlation_id,
         ip_address,
         device_metadata,
         redacted_metadata,
         previous_entry_hash,
         entry_hash,
         signature,
         writer_instance_id,
         signing_key_version,
         signing_algorithm
       ) VALUES (
         $1, $2, $3, $4::timestamptz, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
         $15, $16, $17, $18, $19, $20, $21, $22::jsonb, $23, $24, $25, $26, $27, $28
       )`,
      [
        entry.sequenceNumber,
        entry.id,
        this.chainId,
        entry.timestamp,
        entry.timestamp,
        entry.actor,
        entry.actorId || entry.actor,
        entry.actorRole,
        entry.action,
        entry.target,
        entry.result,
        entry.outcome || 'SUCCESS',
        entry.details,
        entry.reason || entry.details,
        entry.tenantId || 'global',
        entry.tenantSchoolName ?? null,
        entry.resourceType || 'general',
        entry.resourceId || entry.target,
        entry.correlationId || `corr_${entry.id}`,
        entry.ipAddress || UNKNOWN_CLIENT_IP,
        entry.deviceMetadata || 'Node Express Server',
        JSON.stringify(entry.redactedMetadata || {}),
        entry.previousEntryHash,
        entry.entryHash,
        entry.signature,
        this.instanceId,
        entry.signingKeyVersion || LEGACY_HMAC_DEFAULT_KEY_VERSION,
        entry.signingAlgorithm || 'LEGACY_HMAC_SHA256'
      ]
    );
  }

  private async insertCheckpointRow(client: DatabaseClient, checkpoint: AuditCheckpoint): Promise<void> {
    await client.query(
      `INSERT INTO control_plane.central_audit_checkpoints (
         checkpoint_id,
         chain_id,
         start_sequence,
         end_sequence,
         event_count,
         chained_root_hash,
         timestamp_iso,
         signed_by,
         signature,
         signing_key_version,
         signing_algorithm
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        checkpoint.checkpointId,
        this.chainId,
        checkpoint.startSequence,
        checkpoint.endSequence,
        checkpoint.eventCount,
        checkpoint.chainedRootHash,
        checkpoint.timestamp,
        checkpoint.signedBy,
        checkpoint.signature,
        checkpoint.signingKeyVersion || LEGACY_HMAC_DEFAULT_KEY_VERSION,
        checkpoint.signingAlgorithm || 'LEGACY_HMAC_SHA256'
      ]
    );
  }

  private async buildGenesisEntryAsync(): Promise<EnterpriseAuditEvent> {
    const now = new Date().toISOString();
    const canonicalPayload = buildCanonicalAuditPayload({
      sequenceNumber: 1,
      previousEntryHash: CENTRAL_AUDIT_GENESIS_PREV_HASH,
      timestamp: now,
      actor: 'system.genesis_orchestrator',
      actorRole: 'system_root',
      action: 'audit_ledger_initialized',
      target: 'curriculumserver:audit_ledger',
      result: 'SUCCESS',
      details: 'Enterprise tamper-evident audit ledger genesis root established.',
      tenantId: 'platform_control_plane',
      outcome: 'SUCCESS',
      redactedMetadata: { genesis: true, platform: 'CurriculumServer-3.2', storage: 'postgresql' }
    });
    const entryHash = computeSha256(canonicalDeterministicStringify(canonicalPayload));
    const proof = await this.signAuditPayload('audit_event', entryHash);

    return {
      id: `evt_aud_genesis_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      sequenceNumber: 1,
      timestamp: now,
      actor: 'system.genesis_orchestrator',
      actorRole: 'system_root',
      action: 'audit_ledger_initialized',
      target: 'curriculumserver:audit_ledger',
      result: 'SUCCESS',
      details: 'Enterprise tamper-evident audit ledger genesis root established.',
      tenantId: 'platform_control_plane',
      actorId: 'system_root',
      resourceType: 'system',
      resourceId: 'curriculumserver:audit_ledger',
      outcome: 'SUCCESS',
      reason: 'Initial platform genesis bootstrap',
      correlationId: 'corr_genesis_001',
      redactedMetadata: { genesis: true, platform: 'CurriculumServer-3.2', storage: 'postgresql' },
      previousEntryHash: CENTRAL_AUDIT_GENESIS_PREV_HASH,
      entryHash,
      signature: proof.signature,
      signingKeyVersion: proof.signingKeyVersion,
      signingAlgorithm: proof.signingAlgorithm,
      ipAddress: 'system_internal',
      deviceMetadata: 'System Kernel'
    };
  }

  /**
   * Idempotently ensures the genesis audit event (sequence 1) and its signed genesis
   * checkpoint exist in PostgreSQL under a concurrency-safe transaction lock.
   */
  private withControlPlaneTransaction<T>(
    operation: (client: DatabaseClient) => Promise<T>
  ): Promise<T> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, 'central-audit-ledger');
      return operation(client);
    });
  }

  public async ensureGenesisEvent(): Promise<EnterpriseAuditEvent> {
    return this.withControlPlaneTransaction(async client => {
      const head = await this.lockChainHead(client);
      if (head.lastSequenceNumber >= 1) {
        const existing = await client.query<AuditEventRow>(
          `SELECT * FROM control_plane.central_audit_events
           WHERE chain_id = $1 AND sequence_number = 1`,
          [this.chainId]
        );
        if (existing.rows[0]) {
          return sanitizeAuditEventForExport(mapEventRow(existing.rows[0]));
        }
        throw new Error('Central audit chain head is non-zero but genesis sequence 1 is missing.');
      }

      const genesisEntry = await this.buildGenesisEntryAsync();
      const genesisCheckpoint = await this.buildSignedCheckpointAsync(1, 1, genesisEntry.entryHash);

      await this.insertEventRow(client, genesisEntry);
      await this.insertCheckpointRow(client, genesisCheckpoint);
      await client.query(
        `UPDATE control_plane.central_audit_chain_head
         SET last_sequence_number = $1,
             last_entry_hash = $2,
             last_checkpoint_sequence = $3,
             updated_at = now()
         WHERE chain_id = $4`,
        [1, genesisEntry.entryHash, 1, this.chainId]
      );

      return sanitizeAuditEventForExport(genesisEntry);
    });
  }

  /**
   * Transactionally sanitizes, sequence-allocates, hashes, signs (via active Cloud KMS key
   * version when configured), and persists an audit event (plus periodic checkpoint) atomically.
   */
  public async appendEvent(record: AuditLogOptions): Promise<EnterpriseAuditEvent> {
    // Sanitize BEFORE entering DB transaction so zero secret values ever cross the DB boundary
    const sanitized = sanitizeAuditInput(record, 'Node Express Server');

    return this.withControlPlaneTransaction(async client => {
      const head = await this.lockChainHead(client);
      let currentSeq = head.lastSequenceNumber;
      let prevHash = head.lastEntryHash;
      let latestCheckpointSeq = head.lastCheckpointSequence;

      if (currentSeq === 0 && this.autoBootstrapGenesis) {
        const genesisEntry = await this.buildGenesisEntryAsync();
        const genesisCheckpoint = await this.buildSignedCheckpointAsync(1, 1, genesisEntry.entryHash);
        await this.insertEventRow(client, genesisEntry);
        await this.insertCheckpointRow(client, genesisCheckpoint);
        currentSeq = 1;
        prevHash = genesisEntry.entryHash;
        latestCheckpointSeq = 1;
      }

      const nextSeq = currentSeq + 1;
      const now = new Date().toISOString();
      const id = `evt_aud_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;

      const canonicalPayload = buildCanonicalAuditPayload({
        sequenceNumber: nextSeq,
        previousEntryHash: prevHash,
        timestamp: now,
        actor: sanitized.actor,
        actorRole: sanitized.actorRole,
        action: sanitized.action,
        target: sanitized.target,
        result: sanitized.result,
        details: sanitized.details,
        tenantId: sanitized.tenantId,
        outcome: sanitized.outcome,
        redactedMetadata: sanitized.redactedMetadata
      });

      const entryHash = computeSha256(canonicalDeterministicStringify(canonicalPayload));
      const proof = await this.signAuditPayload('audit_event', entryHash);

      const entry: EnterpriseAuditEvent = {
        id,
        timestamp: now,
        sequenceNumber: nextSeq,
        previousEntryHash: prevHash,
        entryHash,
        signature: proof.signature,
        signingKeyVersion: proof.signingKeyVersion,
        signingAlgorithm: proof.signingAlgorithm,
        actor: sanitized.actor,
        actorRole: sanitized.actorRole,
        action: sanitized.action,
        target: sanitized.target,
        result: sanitized.result,
        details: sanitized.details,
        tenantId: sanitized.tenantId || 'global',
        tenantSchoolName: sanitized.tenantSchoolName,
        actorId: sanitized.actorId,
        resourceType: sanitized.resourceType,
        resourceId: sanitized.resourceId,
        outcome: sanitized.outcome,
        reason: sanitized.reason,
        correlationId: sanitized.correlationId || `corr_${id}`,
        redactedMetadata: sanitized.redactedMetadata,
        ipAddress: sanitized.ipAddress,
        deviceMetadata: sanitized.deviceMetadata
      };

      await this.insertEventRow(client, entry);

      if (nextSeq % this.checkpointInterval === 0) {
        const startSeq = Math.max(1, nextSeq - this.checkpointInterval + 1);
        const checkpoint = await this.buildSignedCheckpointAsync(startSeq, nextSeq, entryHash);
        await this.insertCheckpointRow(client, checkpoint);
        latestCheckpointSeq = nextSeq;
      }

      await client.query(
        `UPDATE control_plane.central_audit_chain_head
         SET last_sequence_number = $1,
             last_entry_hash = $2,
             last_checkpoint_sequence = $3,
             updated_at = now()
         WHERE chain_id = $4`,
        [nextSeq, entryHash, latestCheckpointSeq, this.chainId]
      );

      return sanitizeAuditEventForExport(entry);
    });
  }

  public async queryAuditEvents(filters: AuditQueryFilters = {}): Promise<EnterpriseAuditEvent[]> {
    const conditions: string[] = ['chain_id = $1'];
    const params: unknown[] = [this.chainId];

    if (filters.tenantId && filters.tenantId.trim()) {
      params.push(filters.tenantId.trim().toLowerCase());
      conditions.push(`lower(tenant_id) = $${params.length}`);
    }

    if (filters.actor && filters.actor.trim()) {
      params.push(`%${escapeSqlLikePattern(filters.actor.trim().toLowerCase())}%`);
      conditions.push(`(lower(actor) LIKE $${params.length} ESCAPE '\\' OR lower(actor_id) LIKE $${params.length} ESCAPE '\\')`);
    }

    if (filters.action && filters.action.trim()) {
      params.push(filters.action.trim());
      conditions.push(`action = $${params.length}`);
    }

    if (filters.startDate && filters.startDate.trim()) {
      const startDate = new Date(filters.startDate);
      if (!Number.isNaN(startDate.getTime())) {
        params.push(startDate.toISOString());
        conditions.push(`recorded_at >= $${params.length}::timestamptz`);
      }
    }

    if (filters.endDate && filters.endDate.trim()) {
      const endDate = new Date(filters.endDate);
      if (!Number.isNaN(endDate.getTime())) {
        params.push(endDate.toISOString());
        conditions.push(`recorded_at <= $${params.length}::timestamptz`);
      }
    }

    let limitClause = '';
    if (typeof filters.limit === 'number' && Number.isFinite(filters.limit) && filters.limit > 0) {
      const boundedLimit = Math.min(5000, Math.floor(filters.limit));
      params.push(boundedLimit);
      limitClause = ` LIMIT $${params.length}`;
    }

    const sql = `SELECT *
                 FROM control_plane.central_audit_events
                 WHERE ${conditions.join(' AND ')}
                 ORDER BY sequence_number DESC${limitClause}`;

    const result = await this.withControlPlaneTransaction(client =>
      client.query<AuditEventRow>(sql, params)
    );
    return result.rows.map(row => sanitizeAuditEventForExport(mapEventRow(row)));
  }

  public async getAuditRecords(tenantId?: string): Promise<EnterpriseAuditEvent[]> {
    return this.queryAuditEvents(tenantId ? { tenantId } : {});
  }

  public async getCheckpoints(): Promise<AuditCheckpoint[]> {
    const result = await this.withControlPlaneTransaction(client =>
      client.query<AuditCheckpointRow>(
        `SELECT *
         FROM control_plane.central_audit_checkpoints
         WHERE chain_id = $1
         ORDER BY end_sequence DESC`,
        [this.chainId]
      )
    );
    return result.rows.map(mapCheckpointRow);
  }

  private async verifyRecordSignature(
    targetType: 'audit_event' | 'audit_checkpoint',
    payload: string,
    signature: string,
    signingKeyVersion?: string,
    signingAlgorithm?: AuditSigningAlgorithm
  ): Promise<{ valid: boolean; reason?: string }> {
    if (this.keyGovernance) {
      const verification = await this.keyGovernance.verifySignature({
        targetType,
        payload,
        signature,
        signingKeyVersion,
        signingAlgorithm
      });
      return { valid: verification.valid, reason: verification.reason };
    }

    if (signingAlgorithm && signingAlgorithm !== 'LEGACY_HMAC_SHA256') {
      return {
        valid: false,
        reason: `Cannot verify ${signingAlgorithm} signature without AuditSigningKeyGovernanceService attached.`
      };
    }

    const secret = getAuditSigningKey();
    const expected = computeHmac(secret, payload);
    return safeCompare(signature, expected)
      ? { valid: true }
      : { valid: false, reason: 'Cryptographic HMAC-SHA256 signature verification failed.' };
  }

  /**
   * Verifies the complete cryptographic hash chain, versioned signatures (across active KMS,
   * rotated/retired KMS, and historical legacy HMAC records), sequence continuity, chain head
   * consistency, and signed periodic checkpoints directly against PostgreSQL.
   */
  public async verifyLedgerIntegrity(): Promise<AuditLedgerIntegrityResult> {
    const { eventsResult, checkpointsResult, headResult } = await this.withControlPlaneTransaction(async client => {
      const eventsResult = await client.query<AuditEventRow>(
        `SELECT *
         FROM control_plane.central_audit_events
         WHERE chain_id = $1
         ORDER BY sequence_number ASC`,
        [this.chainId]
      );
      const checkpointsResult = await client.query<AuditCheckpointRow>(
        `SELECT *
         FROM control_plane.central_audit_checkpoints
         WHERE chain_id = $1
         ORDER BY end_sequence ASC`,
        [this.chainId]
      );
      const headResult = await client.query<ChainHeadRow>(
        `SELECT chain_id, last_sequence_number, last_entry_hash, last_checkpoint_sequence
         FROM control_plane.central_audit_chain_head
         WHERE chain_id = $1`,
        [this.chainId]
      );
      return { eventsResult, checkpointsResult, headResult };
    });

    const events = eventsResult.rows.map(mapEventRow);
    const checkpoints = checkpointsResult.rows.map(mapCheckpointRow);
    const head = headResult.rows[0];

    if (events.length === 0) {
      if (head && Number(head.last_sequence_number) > 0) {
        return {
          isValid: false,
          totalRecords: 0,
          corruptedAtSequence: 1,
          failureCode: 'LEDGER_TRUNCATED',
          reason: `Audit ledger truncation detected: chain head reports sequence ${head.last_sequence_number} but zero audit events exist.`
        };
      }
      if (checkpoints.length > 0 || (head && Number(head.last_checkpoint_sequence) > 0)) {
        const emptyCheckpointVerification = await verifyAuditCheckpointsAsync(
          {
            totalEvents: 0,
            eventHashBySequence: new Map(),
            checkpoints,
            checkpointInterval: this.checkpointInterval,
            includeGenesisCheckpoint: this.autoBootstrapGenesis,
            chainHeadLastCheckpointSequence: head ? Number(head.last_checkpoint_sequence) : undefined,
            enforceInputOrder: true
          },
          async (cp, canonicalManifest) =>
            this.verifyRecordSignature(
              'audit_checkpoint',
              canonicalManifest,
              cp.signature,
              cp.signingKeyVersion,
              cp.signingAlgorithm
            )
        );
        if (!emptyCheckpointVerification.isValid) {
          return {
            isValid: false,
            totalRecords: 0,
            corruptedAtSequence: emptyCheckpointVerification.corruptedAtSequence,
            corruptedCheckpointId: emptyCheckpointVerification.corruptedCheckpointId,
            failureCode: emptyCheckpointVerification.failureCode,
            reason: emptyCheckpointVerification.reason,
            checkpointVerification: emptyCheckpointVerification
          };
        }
      }
      return {
        isValid: true,
        totalRecords: 0,
        lastCheckpointSequence: 0,
        checkpointVerification: {
          isValid: true,
          totalCheckpoints: 0,
          expectedCheckpointCount: 0,
          verifiedCheckpointCount: 0,
          expectedCheckpointSequences: [],
          missingCheckpointSequences: [],
          highestVerifiedCheckpointSequence: 0
        }
      };
    }

    let expectedPrevHash = CENTRAL_AUDIT_GENESIS_PREV_HASH;
    const hashBySequence = new Map<number, string>();

    for (let i = 0; i < events.length; i += 1) {
      const entry = events[i];
      const expectedSeq = i + 1;

      if (entry.sequenceNumber !== expectedSeq) {
        return {
          isValid: false,
          totalRecords: events.length,
          corruptedAtSequence: expectedSeq,
          failureCode: 'EVENT_SEQUENCE_BROKEN',
          reason: `Broken sequence ordering at position ${expectedSeq}. Expected sequence ${expectedSeq} but found ${entry.sequenceNumber}.`
        };
      }

      if (entry.previousEntryHash !== expectedPrevHash) {
        return {
          isValid: false,
          totalRecords: events.length,
          corruptedAtSequence: entry.sequenceNumber,
          failureCode: 'EVENT_HASH_POINTER_MISMATCH',
          reason: `Hash pointer mismatch at sequence ${entry.sequenceNumber}. Stored previousEntryHash does not match preceding block hash.`
        };
      }

      const canonicalPayload = buildCanonicalAuditPayload({
        sequenceNumber: entry.sequenceNumber,
        previousEntryHash: entry.previousEntryHash,
        timestamp: entry.timestamp,
        actor: entry.actor,
        actorRole: entry.actorRole,
        action: entry.action,
        target: entry.target,
        result: entry.result,
        details: entry.details,
        tenantId: entry.tenantId,
        outcome: entry.outcome,
        redactedMetadata: entry.redactedMetadata
      });

      const calculatedHash = computeSha256(canonicalDeterministicStringify(canonicalPayload));
      if (calculatedHash !== entry.entryHash) {
        return {
          isValid: false,
          totalRecords: events.length,
          corruptedAtSequence: entry.sequenceNumber,
          failureCode: 'EVENT_PAYLOAD_TAMPERED',
          reason: `Payload tamper detected at sequence ${entry.sequenceNumber}. Recalculated SHA-256 (${calculatedHash}) does not match stored hash (${entry.entryHash}).`
        };
      }

      const sigCheck = await this.verifyRecordSignature(
        'audit_event',
        entry.entryHash,
        entry.signature,
        entry.signingKeyVersion,
        entry.signingAlgorithm
      );
      if (!sigCheck.valid) {
        return {
          isValid: false,
          totalRecords: events.length,
          corruptedAtSequence: entry.sequenceNumber,
          failureCode: 'EVENT_SIGNATURE_INVALID',
          reason: `Cryptographic signature verification failed at sequence ${entry.sequenceNumber}: ${sigCheck.reason || 'invalid signature'}`
        };
      }

      hashBySequence.set(entry.sequenceNumber, entry.entryHash);
      expectedPrevHash = entry.entryHash;
    }

    if (head) {
      const headSeq = Number(head.last_sequence_number);
      const headHash = head.last_entry_hash.trim();
      if (headSeq !== events.length || headHash !== expectedPrevHash) {
        return {
          isValid: false,
          totalRecords: events.length,
          corruptedAtSequence: events.length,
          failureCode: 'CHAIN_HEAD_MISMATCH',
          reason: `Chain head mismatch: authoritative head reports seq=${headSeq} hash=${headHash}, but verified ledger ends at seq=${events.length} hash=${expectedPrevHash}.`
        };
      }
    }

    const checkpointVerification = await verifyAuditCheckpointsAsync(
      {
        totalEvents: events.length,
        eventHashBySequence: hashBySequence,
        checkpoints,
        checkpointInterval: this.checkpointInterval,
        includeGenesisCheckpoint: this.autoBootstrapGenesis,
        chainHeadLastCheckpointSequence: head ? Number(head.last_checkpoint_sequence) : undefined,
        enforceInputOrder: true
      },
      async (cp, canonicalManifest) =>
        this.verifyRecordSignature(
          'audit_checkpoint',
          canonicalManifest,
          cp.signature,
          cp.signingKeyVersion,
          cp.signingAlgorithm
        )
    );

    if (!checkpointVerification.isValid) {
      return {
        isValid: false,
        totalRecords: events.length,
        corruptedAtSequence: checkpointVerification.corruptedAtSequence,
        corruptedCheckpointId: checkpointVerification.corruptedCheckpointId,
        failureCode: checkpointVerification.failureCode,
        reason: checkpointVerification.reason,
        checkpointVerification
      };
    }

    return {
      isValid: true,
      totalRecords: events.length,
      lastVerifiedHash: expectedPrevHash,
      lastCheckpointSequence: checkpointVerification.highestVerifiedCheckpointSequence,
      checkpointVerification
    };
  }

  public async exportAuditReport(
    tenantId?: string,
    format: 'json' | 'csv' = 'json'
  ): Promise<string> {
    const [events, integrity] = await Promise.all([
      this.queryAuditEvents(tenantId ? { tenantId } : {}),
      this.verifyLedgerIntegrity()
    ]);

    if (format === 'csv') {
      const headers = [
        'Sequence',
        'ID',
        'Timestamp',
        'Actor',
        'Role',
        'Tenant',
        'Action',
        'Target',
        'Result',
        'Outcome',
        'SHA256_Hash',
        'Signature',
        'SigningKeyVersion',
        'SigningAlgorithm'
      ];
      const rows = events.map(e => [
        e.sequenceNumber,
        escapeCsvAuditCell(e.id, false),
        escapeCsvAuditCell(e.timestamp, false),
        escapeCsvAuditCell(e.actor),
        escapeCsvAuditCell(e.actorRole),
        escapeCsvAuditCell(e.tenantId || ''),
        escapeCsvAuditCell(e.action),
        escapeCsvAuditCell(e.target),
        escapeCsvAuditCell(e.result),
        escapeCsvAuditCell(e.outcome || ''),
        escapeCsvAuditCell(e.entryHash, false),
        escapeCsvAuditCell(e.signature, false),
        escapeCsvAuditCell(e.signingKeyVersion || LEGACY_HMAC_DEFAULT_KEY_VERSION, false),
        escapeCsvAuditCell(e.signingAlgorithm || 'LEGACY_HMAC_SHA256', false)
      ]);
      return [headers.join(','), ...rows.map(r => r.join(','))].join('\r\n');
    }

    return JSON.stringify(
      {
        exportTimestamp: new Date().toISOString(),
        tenantScope: tenantId || 'ALL_TENANTS',
        storageBackend: 'postgresql',
        signingKeyGovernance: this.keyGovernance ? this.keyGovernance.getPublicGovernanceStatus() : undefined,
        totalRecords: events.length,
        cryptographicChainIntegrity: integrity,
        records: events
      },
      null,
      2
    );
  }
}
