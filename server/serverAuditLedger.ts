import fs from 'fs';
import path from 'path';
import { lazySingleton } from './lazySingleton';
import crypto from 'crypto';
import type { DatabasePool } from './db/postgres';
import {
  type AuditCheckpoint,
  type AuditQueryFilters,
  CENTRAL_AUDIT_CHECKPOINT_INTERVAL,
  CENTRAL_AUDIT_GENESIS_PREV_HASH,
  PostgresAuditRepository,
  type PostgresAuditRepositoryOptions
} from './db/postgresAuditRepository';
import {
  type AuditSigningKeyGovernanceService,
  LEGACY_HMAC_DEFAULT_KEY_VERSION
} from './security/auditSigningKeyGovernance';
import {
  buildCanonicalCheckpointManifest,
  computeExpectedCheckpointSpecs,
  loadCheckpointsFromDirectory,
  verifyAuditCheckpointsSync,
  writeFileAtomically
} from './security/auditCheckpointVerifier';
import {
  assertDurablePersistenceAllowed,
  isProductionPersistenceMode
} from './security/durablePersistenceGuard';
import {
  EnterpriseAuditEvent,
  AuditLogOptions,
  AuditLedgerIntegrityResult,
  IServerAuditBackend,
  buildCanonicalAuditPayload,
  canonicalDeterministicStringify,
  escapeCsvAuditCell,
  getAuditSigningKey,
  sanitizeAuditEventForExport,
  sanitizeAuditInput
} from '../src/services/tamperEvidentAuditService';

export type { AuditCheckpoint, AuditQueryFilters };

export type AuditStorageMode = 'postgresql' | 'file_local_dev';

export interface ServerAuditLedgerOptions extends PostgresAuditRepositoryOptions {
  pool?: DatabasePool;
  baseDir?: string;
}

const DEFAULT_LEDGER_BASE_DIR = path.join(process.cwd(), 'data', 'audit_ledger');
const GENESIS_PREV_HASH = CENTRAL_AUDIT_GENESIS_PREV_HASH;
const CHECKPOINT_INTERVAL = CENTRAL_AUDIT_CHECKPOINT_INTERVAL;

export class ServerAuditLedger implements IServerAuditBackend {
  private inMemoryCache: EnterpriseAuditEvent[] = [];
  private isInitialized = false;
  private postgresRepository: PostgresAuditRepository | null = null;
  private keyGovernance: AuditSigningKeyGovernanceService | null = null;
  private pendingDurableWriteChain: Promise<void> = Promise.resolve();
  private pendingWriteCount = 0;
  private lastDurableWriteError: Error | null = null;

  private readonly baseDir: string;
  private readonly streamFile: string;
  private readonly checkpointsDir: string;
  private readonly archiveDir: string;
  private readonly checkpointInterval: number;
  private readonly repoOptions: PostgresAuditRepositoryOptions;

  constructor(options: ServerAuditLedgerOptions = {}) {
    this.baseDir = options.baseDir || DEFAULT_LEDGER_BASE_DIR;
    this.streamFile = path.join(this.baseDir, 'ledger.jsonl');
    this.checkpointsDir = path.join(this.baseDir, 'checkpoints');
    this.archiveDir = path.join(this.baseDir, 'archive');
    this.checkpointInterval = options.checkpointInterval ?? CHECKPOINT_INTERVAL;
    this.keyGovernance = options.keyGovernance ?? null;
    this.repoOptions = {
      chainId: options.chainId,
      checkpointInterval: this.checkpointInterval,
      instanceId: options.instanceId,
      autoBootstrapGenesis: options.autoBootstrapGenesis,
      keyGovernance: options.keyGovernance,
      callerService: options.callerService
    };

    if (options.pool) {
      this.postgresRepository = new PostgresAuditRepository(options.pool, this.repoOptions);
    } else if (!isProductionPersistenceMode()) {
      this.ensureStorageDirectories();
      this.initializeLedger();
    }
  }

  /**
   * Attaches the shared PostgreSQL pool so this instance operates in authoritative
   * multi-instance durable mode (no local JSONL file writes).
   */
  public attachPostgresPool(
    pool: DatabasePool,
    options: PostgresAuditRepositoryOptions = {}
  ): void {
    this.postgresRepository = new PostgresAuditRepository(pool, {
      ...this.repoOptions,
      ...options,
      keyGovernance: options.keyGovernance ?? this.keyGovernance ?? undefined
    });
    this.lastDurableWriteError = null;
  }

  /**
   * Attaches the Cloud KMS Audit Signing Key Governance Service to this ledger
   * and its underlying PostgreSQL repository.
   */
  public attachKeyGovernance(governance: AuditSigningKeyGovernanceService): void {
    this.keyGovernance = governance;
    if (this.postgresRepository) {
      this.postgresRepository.attachKeyGovernance(governance);
    }
  }

  public getKeyGovernance(): AuditSigningKeyGovernanceService | null {
    return this.keyGovernance;
  }

  /**
   * Detaches PostgreSQL mode (primarily for local development / unit testing).
   */
  public detachPostgresPool(): void {
    this.postgresRepository = null;
  }

  public getStorageMode(): AuditStorageMode {
    return this.postgresRepository ? 'postgresql' : 'file_local_dev';
  }

  public getPostgresRepository(): PostgresAuditRepository | null {
    return this.postgresRepository;
  }

  public getLastDurableWriteError(): Error | null {
    return this.lastDurableWriteError;
  }

  public getPendingDurableWriteCount(): number {
    return this.pendingWriteCount;
  }

  private ensureStorageDirectories(): void {
    if (!fs.existsSync(this.baseDir)) fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(this.checkpointsDir)) fs.mkdirSync(this.checkpointsDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(this.archiveDir)) fs.mkdirSync(this.archiveDir, { recursive: true, mode: 0o700 });
  }

  private computeSha256(content: string): string {
    return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
  }

  private computeHmac(secret: string, content: string): string {
    return crypto.createHmac('sha256', secret).update(content, 'utf8').digest('hex');
  }

  private safeCompare(a: string, b: string): boolean {
    try {
      const bufA = Buffer.from(a, 'utf8');
      const bufB = Buffer.from(b, 'utf8');
      if (bufA.length !== bufB.length) return false;
      return crypto.timingSafeEqual(bufA, bufB);
    } catch {
      return false;
    }
  }

  public initializeLedger(): void {
    if (this.postgresRepository) {
      // In PostgreSQL mode, genesis & chain head live authoritatively in PostgreSQL.
      this.isInitialized = true;
      return;
    }
    assertDurablePersistenceAllowed('ServerAuditLedger', this.streamFile);
    if (this.isInitialized) return;
    this.ensureStorageDirectories();

    this.inMemoryCache = [];
    if (fs.existsSync(this.streamFile)) {
      const lines = fs.readFileSync(this.streamFile, 'utf8').split('\n').filter(Boolean);
      for (const line of lines) {
        try {
          const entry: EnterpriseAuditEvent = JSON.parse(line);
          this.inMemoryCache.push(entry);
        } catch (e) {
          console.error('Corrupted line in ledger.jsonl skipped:', e);
        }
      }
    }

    // Genesis event creation if local file ledger is fresh
    if (this.inMemoryCache.length === 0) {
      const now = new Date().toISOString();
      const genesisPayload = {
        sequenceNumber: 1,
        previousEntryHash: GENESIS_PREV_HASH,
        timestamp: now,
        actor: 'system.genesis_orchestrator',
        actorRole: 'system_root',
        action: 'audit_ledger_initialized',
        target: 'curriculumserver:audit_ledger',
        result: 'SUCCESS',
        details: 'Enterprise tamper-evident audit ledger genesis root established.',
        tenantId: 'platform_control_plane',
        outcome: 'SUCCESS',
        redactedMetadata: { genesis: true, platform: 'CurriculumServer-3.2' }
      };

      const canonicalStr = canonicalDeterministicStringify(genesisPayload);
      const entryHash = this.computeSha256(canonicalStr);
      const secret = getAuditSigningKey();
      const signature = this.computeHmac(secret, entryHash);

      const genesisEntry: EnterpriseAuditEvent = {
        id: `evt_aud_genesis_${Date.now()}`,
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
        redactedMetadata: { genesis: true, platform: 'CurriculumServer-3.2' },
        previousEntryHash: GENESIS_PREV_HASH,
        entryHash,
        signature,
        ipAddress: 'system_internal',
        deviceMetadata: 'System Kernel'
      };

      this.inMemoryCache.push(genesisEntry);
      fs.writeFileSync(this.streamFile, JSON.stringify(genesisEntry) + '\n', { mode: 0o600 });
      this.createSignedCheckpoint(1, 1, entryHash);
    }

    this.isInitialized = true;
  }

  private createSignedCheckpoint(startSeq: number, endSeq: number, rootHash: string): AuditCheckpoint {
    const now = new Date().toISOString();
    const count = endSeq - startSeq + 1;
    const checkpointId = `chk_seq_${String(endSeq).padStart(6, '0')}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const secret = getAuditSigningKey();
    const signedBy = 'CurriculumServer Audit Authority (HMAC-SHA256)';

    const manifestToSign = buildCanonicalCheckpointManifest({
      checkpointId,
      startSequence: startSeq,
      endSequence: endSeq,
      eventCount: count,
      chainedRootHash: rootHash,
      timestamp: now,
      signedBy
    });

    const signature = this.computeHmac(secret, manifestToSign);

    const checkpoint: AuditCheckpoint = {
      checkpointId,
      startSequence: startSeq,
      endSequence: endSeq,
      eventCount: count,
      chainedRootHash: rootHash,
      timestamp: now,
      signedBy,
      signature
    };

    const checkpointPath = path.join(this.checkpointsDir, `${checkpointId}.json`);
    const archivePath = path.join(this.archiveDir, `${checkpointId}.archive.json`);
    const jsonStr = JSON.stringify(checkpoint, null, 2);

    // Atomic temp-file + fsync + rename prevents partial/truncated checkpoint files on crash
    writeFileAtomically(checkpointPath, jsonStr, 0o600);
    writeFileAtomically(archivePath, jsonStr, 0o600);

    return checkpoint;
  }

  private cacheCommittedEvent(entry: EnterpriseAuditEvent): void {
    const existingIdx = this.inMemoryCache.findIndex(e => e.sequenceNumber === entry.sequenceNumber);
    if (existingIdx >= 0) {
      this.inMemoryCache[existingIdx] = entry;
    } else {
      this.inMemoryCache.push(entry);
      if (this.inMemoryCache.length > 2000) {
        this.inMemoryCache.splice(0, this.inMemoryCache.length - 2000);
      }
    }
  }

  /**
   * Preserves synchronous caller compatibility.
   * - In PostgreSQL mode: sanitizes immediately and enqueues a serialized transactional
   *   PostgreSQL write (awaitable via `flushPendingDurableWrites()`), without touching local files.
   * - In local dev/test mode: appends synchronously to `data/audit_ledger/ledger.jsonl`.
   */
  public logPlatformAction(record: AuditLogOptions): EnterpriseAuditEvent {
    if (this.postgresRepository) {
      const repo = this.postgresRepository;
      const sanitized = sanitizeAuditInput(record, 'Node Express Server');
      const now = new Date().toISOString();
      const provisionalId = `evt_aud_pending_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
      const provisionalPrevHash =
        this.inMemoryCache.length > 0
          ? this.inMemoryCache[this.inMemoryCache.length - 1].entryHash
          : GENESIS_PREV_HASH;
      const provisionalSeq =
        this.inMemoryCache.length > 0
          ? this.inMemoryCache[this.inMemoryCache.length - 1].sequenceNumber + 1
          : 1;

      const canonicalPayload = buildCanonicalAuditPayload({
        sequenceNumber: provisionalSeq,
        previousEntryHash: provisionalPrevHash,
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
      const provisionalHash = this.computeSha256(canonicalDeterministicStringify(canonicalPayload));
      const activeKmsMeta = this.keyGovernance?.getActiveSigningKeyMetadata();
      const provisionalSig = activeKmsMeta
        ? 'pending_cloud_kms_asymmetric_signature_commit_in_progress'
        : process.env.NODE_ENV === 'production'
          ? 'pending_kms_fail_closed_verification'
          : this.computeHmac(getAuditSigningKey(), provisionalHash);

      const provisionalEntry: EnterpriseAuditEvent = {
        id: provisionalId,
        timestamp: now,
        sequenceNumber: provisionalSeq,
        previousEntryHash: provisionalPrevHash,
        entryHash: provisionalHash,
        signature: provisionalSig,
        signingKeyVersion: activeKmsMeta?.keyVersionId || LEGACY_HMAC_DEFAULT_KEY_VERSION,
        signingAlgorithm: activeKmsMeta?.algorithm || 'LEGACY_HMAC_SHA256',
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
        correlationId: sanitized.correlationId || `corr_${provisionalId}`,
        redactedMetadata: sanitized.redactedMetadata,
        ipAddress: sanitized.ipAddress,
        deviceMetadata: sanitized.deviceMetadata
      };

      // Queue authoritative transactional PostgreSQL persistence
      this.pendingWriteCount += 1;
      const task = this.pendingDurableWriteChain
        .then(async () => {
          const committed = await repo.appendEvent(record);
          this.cacheCommittedEvent(committed);
          this.lastDurableWriteError = null;
        })
        .catch(err => {
          const safeError = err instanceof Error ? err : new Error('Durable audit persistence failed.');
          this.lastDurableWriteError = safeError;
          console.error(`Durable central audit write failed: ${safeError.message}`);
        })
        .finally(() => {
          this.pendingWriteCount = Math.max(0, this.pendingWriteCount - 1);
        });
      this.pendingDurableWriteChain = task;

      return sanitizeAuditEventForExport(provisionalEntry);
    }

    assertDurablePersistenceAllowed(
      'ServerAuditLedger',
      this.streamFile
    );

    if (!this.isInitialized) this.initializeLedger();

    const now = new Date().toISOString();
    const id = `evt_aud_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const seq = this.inMemoryCache.length + 1;
    const prevHash = this.inMemoryCache.length > 0
      ? this.inMemoryCache[this.inMemoryCache.length - 1].entryHash
      : GENESIS_PREV_HASH;

    // Centralized sanitization boundary BEFORE canonical payload, hashing, signing, caching, or disk write
    const sanitized = sanitizeAuditInput(record, 'Node Express Server');

    const canonicalPayload = buildCanonicalAuditPayload({
      sequenceNumber: seq,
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

    const canonicalStr = canonicalDeterministicStringify(canonicalPayload);
    const entryHash = this.computeSha256(canonicalStr);
    const secret = getAuditSigningKey();
    const signature = this.computeHmac(secret, entryHash);

    // Explicit allowlisted construction — NEVER spread raw caller `record`
    const entry: EnterpriseAuditEvent = {
      id,
      timestamp: now,
      sequenceNumber: seq,
      previousEntryHash: prevHash,
      entryHash,
      signature,
      actor: sanitized.actor,
      actorRole: sanitized.actorRole,
      action: sanitized.action,
      target: sanitized.target,
      result: sanitized.result,
      details: sanitized.details,
      tenantId: sanitized.tenantId,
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

    // 1. Append-only write to local dev disk file
    fs.appendFileSync(this.streamFile, JSON.stringify(entry) + '\n', { mode: 0o600 });

    // 2. Add to in-memory verified cache
    this.inMemoryCache.push(entry);

    // 3. Periodic checkpoint creation (every checkpointInterval events)
    if (seq % this.checkpointInterval === 0) {
      const start = Math.max(1, seq - this.checkpointInterval + 1);
      this.createSignedCheckpoint(start, seq, entryHash);
    }

    return sanitizeAuditEventForExport(entry);
  }

  /**
   * Authoritative async write. In PostgreSQL mode, commits transactionally with advisory +
   * row locking and returns the exact committed event with authoritative sequence & hash.
   */
  public async logPlatformActionAsync(record: AuditLogOptions): Promise<EnterpriseAuditEvent> {
    if (this.postgresRepository) {
      await this.flushPendingDurableWrites();
      const committed = await this.postgresRepository.appendEvent(record);
      this.cacheCommittedEvent(committed);
      return committed;
    }
    return this.logPlatformAction(record);
  }

  /**
   * Awaits any in-flight durable writes triggered via legacy synchronous `logPlatformAction()`.
   */
  public async flushPendingDurableWrites(): Promise<void> {
    await this.pendingDurableWriteChain;
  }

  public getAuditRecords(tenantId?: string): EnterpriseAuditEvent[] {
    if (!this.isInitialized && !this.postgresRepository) this.initializeLedger();
    const list = [...this.inMemoryCache].reverse().map(sanitizeAuditEventForExport);
    if (tenantId) {
      return list.filter(r => r.tenantId?.toLowerCase() === tenantId.toLowerCase());
    }
    return list;
  }

  public async getAuditRecordsAsync(tenantId?: string): Promise<EnterpriseAuditEvent[]> {
    if (this.postgresRepository) {
      await this.flushPendingDurableWrites();
      return this.postgresRepository.getAuditRecords(tenantId);
    }
    return this.getAuditRecords(tenantId);
  }

  public queryAuditEvents(filters: AuditQueryFilters): EnterpriseAuditEvent[] {
    if (!this.isInitialized && !this.postgresRepository) this.initializeLedger();
    let results = [...this.inMemoryCache].reverse();

    if (filters.tenantId) {
      results = results.filter(r => r.tenantId?.toLowerCase() === filters.tenantId!.toLowerCase());
    }
    if (filters.actor) {
      const q = filters.actor.toLowerCase();
      results = results.filter(r => r.actor.toLowerCase().includes(q) || (r.actorId && r.actorId.toLowerCase().includes(q)));
    }
    if (filters.action) {
      results = results.filter(r => r.action === filters.action);
    }
    if (filters.startDate) {
      const start = new Date(filters.startDate).getTime();
      results = results.filter(r => new Date(r.timestamp).getTime() >= start);
    }
    if (filters.endDate) {
      const end = new Date(filters.endDate).getTime();
      results = results.filter(r => new Date(r.timestamp).getTime() <= end);
    }
    if (filters.limit) {
      results = results.slice(0, filters.limit);
    }

    return results.map(sanitizeAuditEventForExport);
  }

  public async queryAuditEventsAsync(filters: AuditQueryFilters = {}): Promise<EnterpriseAuditEvent[]> {
    if (this.postgresRepository) {
      await this.flushPendingDurableWrites();
      return this.postgresRepository.queryAuditEvents(filters);
    }
    return this.queryAuditEvents(filters);
  }

  public verifyLedgerIntegrity(): AuditLedgerIntegrityResult {
    if (this.postgresRepository) {
      // Synchronous verification cannot query PostgreSQL; direct callers to async method.
      // Return verifiable local-cache status if populated, or require async verification.
      return {
        isValid: this.lastDurableWriteError === null,
        totalRecords: this.inMemoryCache.length,
        ...(this.inMemoryCache.length > 0
          ? { lastVerifiedHash: this.inMemoryCache[this.inMemoryCache.length - 1].entryHash }
          : {}),
        ...(this.lastDurableWriteError
          ? { reason: `Durable audit write error: ${this.lastDurableWriteError.message}` }
          : {})
      };
    }

    this.initializeLedger();

    const lines = fs.existsSync(this.streamFile)
      ? fs.readFileSync(this.streamFile, 'utf8').split('\n').filter(Boolean)
      : [];

    const secret = getAuditSigningKey();
    const liveLoaded = loadCheckpointsFromDirectory(this.checkpointsDir);
    const archiveLoaded = loadCheckpointsFromDirectory(this.archiveDir);
    const parseOrIncompleteFailures = [...liveLoaded.failures, ...archiveLoaded.failures];

    if (lines.length === 0) {
      if (
        liveLoaded.checkpoints.length > 0 ||
        archiveLoaded.checkpoints.length > 0 ||
        parseOrIncompleteFailures.length > 0
      ) {
        const emptyCheckpointVerification = verifyAuditCheckpointsSync(
          {
            totalEvents: 0,
            eventHashBySequence: new Map(),
            checkpoints: liveLoaded.checkpoints,
            archiveCheckpoints: archiveLoaded.checkpoints,
            parseOrIncompleteFailures,
            checkpointInterval: this.checkpointInterval,
            includeGenesisCheckpoint: true
          },
          (_cp, canonicalManifest) => {
            const expectedSig = this.computeHmac(secret, canonicalManifest);
            return this.safeCompare(_cp.signature, expectedSig)
              ? { valid: true }
              : { valid: false, reason: 'HMAC-SHA256 checkpoint signature mismatch.' };
          }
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

    let expectedPrevHash = GENESIS_PREV_HASH;
    const hashBySequence = new Map<number, string>();

    for (let i = 0; i < lines.length; i++) {
      let entry: EnterpriseAuditEvent;
      try {
        entry = JSON.parse(lines[i]);
      } catch (err: unknown) {
        return {
          isValid: false,
          totalRecords: lines.length,
          corruptedAtSequence: i + 1,
          failureCode: 'EVENT_PARSE_ERROR',
          reason: `Unparseable JSON entry at line ${i + 1}: ${(err instanceof Error ? err.message : String(err))}`
        };
      }

      // Check 1: Sequence number progression
      if (entry.sequenceNumber !== i + 1) {
        return {
          isValid: false,
          totalRecords: lines.length,
          corruptedAtSequence: entry.sequenceNumber,
          failureCode: 'EVENT_SEQUENCE_BROKEN',
          reason: `Broken sequence ordering at record ${i + 1}. Expected sequence ${i + 1} but found ${entry.sequenceNumber}. (Record deletion or reordering detected)`
        };
      }

      // Check 2: Hash pointer continuity
      if (entry.previousEntryHash !== expectedPrevHash) {
        return {
          isValid: false,
          totalRecords: lines.length,
          corruptedAtSequence: entry.sequenceNumber,
          failureCode: 'EVENT_HASH_POINTER_MISMATCH',
          reason: `Hash pointer mismatch at sequence ${entry.sequenceNumber}. Stored previousEntryHash does not match computed preceding block hash.`
        };
      }

      // Check 3: Cryptographic SHA-256 payload integrity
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

      const calculatedHash = this.computeSha256(canonicalDeterministicStringify(canonicalPayload));
      if (calculatedHash !== entry.entryHash) {
        return {
          isValid: false,
          totalRecords: lines.length,
          corruptedAtSequence: entry.sequenceNumber,
          failureCode: 'EVENT_PAYLOAD_TAMPERED',
          reason: `Payload tamper detected at sequence ${entry.sequenceNumber}. Recalculated SHA-256 (${calculatedHash}) does not match stored hash (${entry.entryHash}).`
        };
      }

      // Check 4: HMAC Signature verification
      const expectedSignature = this.computeHmac(secret, entry.entryHash);
      if (!this.safeCompare(entry.signature, expectedSignature)) {
        return {
          isValid: false,
          totalRecords: lines.length,
          corruptedAtSequence: entry.sequenceNumber,
          failureCode: 'EVENT_SIGNATURE_INVALID',
          reason: `Cryptographic HMAC-SHA256 signature verification failed at sequence ${entry.sequenceNumber}. Unauthorized entry signature forgery detected.`
        };
      }

      hashBySequence.set(entry.sequenceNumber, entry.entryHash);
      expectedPrevHash = entry.entryHash;
    }

    // Check 5: Comprehensive cryptographic & structural checkpoint verification (live + archive)
    const checkpointVerification = verifyAuditCheckpointsSync(
      {
        totalEvents: lines.length,
        eventHashBySequence: hashBySequence,
        checkpoints: liveLoaded.checkpoints,
        archiveCheckpoints: archiveLoaded.checkpoints,
        parseOrIncompleteFailures,
        checkpointInterval: this.checkpointInterval,
        includeGenesisCheckpoint: true
      },
      (cp, canonicalManifest) => {
        const expectedSig = this.computeHmac(secret, canonicalManifest);
        return this.safeCompare(cp.signature, expectedSig)
          ? { valid: true }
          : { valid: false, reason: 'HMAC-SHA256 checkpoint signature mismatch.' };
      }
    );

    if (!checkpointVerification.isValid) {
      return {
        isValid: false,
        totalRecords: lines.length,
        corruptedAtSequence: checkpointVerification.corruptedAtSequence,
        corruptedCheckpointId: checkpointVerification.corruptedCheckpointId,
        failureCode: checkpointVerification.failureCode,
        reason: checkpointVerification.reason,
        checkpointVerification
      };
    }

    return {
      isValid: true,
      totalRecords: lines.length,
      lastVerifiedHash: expectedPrevHash,
      lastCheckpointSequence: checkpointVerification.highestVerifiedCheckpointSequence,
      checkpointVerification
    };
  }

  /**
   * Safely cleans up leftover `.tmp.` files from interrupted local checkpoint writes
   * without altering or deleting any committed `.json` checkpoint files, and reports
   * any expected checkpoint sequences still missing after cleanup.
   */
  public recoverInterruptedCheckpointWrites(): {
    removedTempFiles: string[];
    missingCheckpointSequences: number[];
  } {
    if (this.postgresRepository) {
      return { removedTempFiles: [], missingCheckpointSequences: [] };
    }
    assertDurablePersistenceAllowed('ServerAuditLedger', this.streamFile);
    const removedTempFiles: string[] = [];
    for (const dir of [this.checkpointsDir, this.archiveDir]) {
      if (!fs.existsSync(dir)) continue;
      for (const filename of fs.readdirSync(dir)) {
        if (filename.includes('.tmp.')) {
          const fullPath = path.join(dir, filename);
          fs.unlinkSync(fullPath);
          removedTempFiles.push(filename);
        }
      }
    }

    const totalEvents = fs.existsSync(this.streamFile)
      ? fs.readFileSync(this.streamFile, 'utf8').split('\n').filter(Boolean).length
      : 0;
    const expectedSpecs = computeExpectedCheckpointSpecs(totalEvents, this.checkpointInterval, true);
    const liveLoaded = loadCheckpointsFromDirectory(this.checkpointsDir);
    const presentEndSequences = new Set(liveLoaded.checkpoints.map(c => c.endSequence));
    const missingCheckpointSequences = expectedSpecs
      .map(s => s.endSequence)
      .filter(seq => !presentEndSequences.has(seq));

    return { removedTempFiles, missingCheckpointSequences };
  }

  public async verifyLedgerIntegrityAsync(): Promise<AuditLedgerIntegrityResult> {
    if (this.postgresRepository) {
      await this.flushPendingDurableWrites();
      return this.postgresRepository.verifyLedgerIntegrity();
    }
    return this.verifyLedgerIntegrity();
  }

  public getCheckpoints(): AuditCheckpoint[] {
    const list: AuditCheckpoint[] = [];
    if (!fs.existsSync(this.checkpointsDir)) return list;
    const files = fs.readdirSync(this.checkpointsDir).filter(f => f.endsWith('.json'));
    for (const f of files) {
      try {
        const raw = fs.readFileSync(path.join(this.checkpointsDir, f), 'utf8');
        list.push(JSON.parse(raw));
      } catch {
        // ignore malformed
      }
    }
    return list.sort((a, b) => b.endSequence - a.endSequence);
  }

  public async getCheckpointsAsync(): Promise<AuditCheckpoint[]> {
    if (this.postgresRepository) {
      await this.flushPendingDurableWrites();
      return this.postgresRepository.getCheckpoints();
    }
    return this.getCheckpoints();
  }

  public exportAuditReport(tenantId?: string, format: 'json' | 'csv' = 'json'): string {
    const events = this.queryAuditEvents({ tenantId }).map(sanitizeAuditEventForExport);
    const integrity = this.verifyLedgerIntegrity();

    if (format === 'csv') {
      const headers = ['Sequence', 'ID', 'Timestamp', 'Actor', 'Role', 'Tenant', 'Action', 'Target', 'Result', 'Outcome', 'SHA256_Hash', 'Signature'];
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
        escapeCsvAuditCell(e.signature, false)
      ]);
      return [headers.join(','), ...rows.map(r => r.join(','))].join('\r\n');
    }

    return JSON.stringify({
      exportTimestamp: new Date().toISOString(),
      tenantScope: tenantId || 'ALL_TENANTS',
      storageBackend: this.getStorageMode(),
      totalRecords: events.length,
      cryptographicChainIntegrity: integrity,
      records: events
    }, null, 2);
  }

  public async exportAuditReportAsync(
    tenantId?: string,
    format: 'json' | 'csv' = 'json'
  ): Promise<string> {
    if (this.postgresRepository) {
      await this.flushPendingDurableWrites();
      return this.postgresRepository.exportAuditReport(tenantId, format);
    }
    return this.exportAuditReport(tenantId, format);
  }

  /**
   * For automated testing only: drops local file-backed ledger and checkpoints
   */
  public resetLedgerForTesting(): void {
    if (this.postgresRepository) {
      this.inMemoryCache = [];
      this.lastDurableWriteError = null;
      return;
    }
    assertDurablePersistenceAllowed('ServerAuditLedger', this.streamFile);
    try {
      if (fs.existsSync(this.streamFile)) fs.unlinkSync(this.streamFile);
      if (fs.existsSync(this.checkpointsDir)) {
        const files = fs.readdirSync(this.checkpointsDir);
        for (const f of files) fs.unlinkSync(path.join(this.checkpointsDir, f));
      }
      if (fs.existsSync(this.archiveDir)) {
        const files = fs.readdirSync(this.archiveDir);
        for (const f of files) fs.unlinkSync(path.join(this.archiveDir, f));
      }
    } catch {
      // ignore
    }
    this.inMemoryCache = [];
    this.isInitialized = false;
    this.initializeLedger();
  }
}

export const serverAuditLedger = lazySingleton(() => new ServerAuditLedger());
