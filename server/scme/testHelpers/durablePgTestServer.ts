/**
 * Shared File-Backed Simulated Transactional PostgreSQL Test Server & Remote Pool Client
 *
 * IMPORTANT: This is a SIMULATED in-process/file-backed test harness for deterministic
 * cross-process crash-recovery and fault-injection unit tests — NOT a real PostgreSQL engine.
 * Genuine PostgreSQL / Supabase / Supavisor acceptance verification lives in
 * `server/db/scmeDurableOutbox.postgres.integration.test.ts`.
 *
 * Capabilities:
 *  - Atomic file persistence (write temp + fsync + rename) surviving process crashes.
 *  - Multi-connection transactions (`BEGIN`, `COMMIT`, `ROLLBACK`, `SET LOCAL`).
 *  - Simulated row-level `FOR UPDATE SKIP LOCKED` exclusion across concurrent transactions.
 *  - Fault injection: full PostgreSQL outage (`ECONNREFUSED`), SQL regex failures,
 *    one-shot failures, commit/outbox latency injection (`commitDelayMs`), and Supavisor `:6543`
 *    transaction-pooling SQL linting (rejects session advisory locks, LISTEN/NOTIFY,
 *    PREPARE, and SET SESSION).
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from '../../db/postgres';

export interface DurablePgState {
  credentials: Record<string, Record<string, unknown>>;
  versions: Record<string, Record<string, unknown>>;
  accessPolicies: Record<string, Record<string, unknown>>;
  rotationPolicies: Record<string, Record<string, unknown>>;
  integrations: Record<string, Record<string, unknown>>;
  operations: Record<string, Record<string, unknown>>;
  approvals: Record<string, Record<string, unknown>>;
  dependencies: Record<string, Record<string, unknown>>;
  securityAlerts: Record<string, Record<string, unknown>>;
  accessEvents: Record<string, Record<string, unknown>>;
  encryptedEnvelopes: Record<string, Record<string, unknown>>;
  outbox: Record<string, Record<string, unknown>>;
  dependencyAccessDedup: Record<string, Record<string, unknown>>;
}

interface ActiveTx {
  txId: string;
  snapshot: DurablePgState;
  lockedOutboxIds: Set<string>;
  touchedKeys: Record<keyof DurablePgState, Set<string>>;
  localSettings: Record<string, string>;
  createdAtMs: number;
}

function createEmptyTouchedKeys(): Record<keyof DurablePgState, Set<string>> {
  return {
    credentials: new Set(),
    versions: new Set(),
    accessPolicies: new Set(),
    rotationPolicies: new Set(),
    integrations: new Set(),
    operations: new Set(),
    approvals: new Set(),
    dependencies: new Set(),
    securityAlerts: new Set(),
    accessEvents: new Set(),
    encryptedEnvelopes: new Set(),
    outbox: new Set(),
    dependencyAccessDedup: new Set()
  };
}

export interface DurablePgFaultConfig {
  outage: boolean;
  failAllPattern: string | null;
  failAllCode: string;
  failNextPattern: string | null;
  failNextCode: string;
  supavisorStrictMode: boolean;
  commitDelayMs: number;
}

export interface DurablePgInspection {
  state: DurablePgState;
  queryCount: number;
  beginCount: number;
  commitCount: number;
  rollbackCount: number;
  supavisorViolations: string[];
  localTenantContextsSeen: string[];
  outboxClaimHistory: Array<{ workerId: string; eventIds: string[] }>;
}

function createEmptyState(): DurablePgState {
  return {
    credentials: {},
    versions: {},
    accessPolicies: {},
    rotationPolicies: {},
    integrations: {},
    operations: {},
    approvals: {},
    dependencies: {},
    securityAlerts: {},
    accessEvents: {},
    encryptedEnvelopes: {},
    outbox: {},
    dependencyAccessDedup: {}
  };
}

function cloneState(s: DurablePgState): DurablePgState {
  return structuredClone(s);
}

function makePgError(message: string, code: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

export class DurablePgTestServer {
  public readonly stateFilePath: string;
  private state: DurablePgState;
  private server: http.Server | null = null;
  private port = 0;

  private readonly activeTxs = new Map<string, ActiveTx>();
  private readonly lockedOutboxOwners = new Map<string, string>(); // event_id -> txId
  private readonly appliedMigrations: number[] = [75, 76, 77, 78, 79, 80, 81];
  private readonly missingTables = new Set<string>();

  private faults: DurablePgFaultConfig = {
    outage: false,
    failAllPattern: null,
    failAllCode: '08006',
    failNextPattern: null,
    failNextCode: '08006',
    supavisorStrictMode: true,
    commitDelayMs: 0
  };

  private queryCount = 0;
  private beginCount = 0;
  private commitCount = 0;
  private rollbackCount = 0;
  private readonly supavisorViolations: string[] = [];
  private readonly localTenantContextsSeen: string[] = [];
  private readonly outboxClaimHistory: Array<{ workerId: string; eventIds: string[] }> = [];

  constructor(stateFilePath?: string) {
    this.stateFilePath =
      stateFilePath ??
      path.join(os.tmpdir(), `cs-scme-durable-pg-${process.pid}-${randomUUID().slice(0, 8)}.json`);
    if (fs.existsSync(this.stateFilePath)) {
      this.state = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8')) as DurablePgState;
    } else {
      this.state = createEmptyState();
      this.persistStateAtomic();
    }
  }

  private persistStateAtomic(): void {
    const tmpPath = `${this.stateFilePath}.${randomUUID().slice(0, 8)}.tmp`;
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeFileSync(fd, JSON.stringify(this.state), 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, this.stateFilePath);
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    await new Promise<void>(resolve => {
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address();
        this.port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
    return this.baseUrl;
  }

  async stop(options: { cleanupFile?: boolean } = {}): Promise<void> {
    if (this.server) {
      await new Promise<void>(resolve => this.server!.close(() => resolve()));
      this.server = null;
    }
    if (options.cleanupFile !== false) {
      try {
        fs.unlinkSync(this.stateFilePath);
      } catch {
        // Ignore cleanup race
      }
    }
  }

  setFaults(patch: Partial<DurablePgFaultConfig>): void {
    this.faults = { ...this.faults, ...patch };
  }

  inspect(): DurablePgInspection {
    return {
      state: cloneState(this.state),
      queryCount: this.queryCount,
      beginCount: this.beginCount,
      commitCount: this.commitCount,
      rollbackCount: this.rollbackCount,
      supavisorViolations: [...this.supavisorViolations],
      localTenantContextsSeen: [...this.localTenantContextsSeen],
      outboxClaimHistory: structuredClone(this.outboxClaimHistory)
    };
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const body = await this.readJsonBody(req);
      if (req.method === 'POST' && req.url === '/query') {
        const txId = typeof body.txId === 'string' ? body.txId : null;
        const text = String(body.text ?? '');
        const values = Array.isArray(body.values) ? body.values : [];
        if (
          this.faults.commitDelayMs > 0 &&
          (/\bCOMMIT\b/i.test(text) || /INSERT INTO control_plane\.scme_persistence_outbox/i.test(text))
        ) {
          await new Promise(resolve => setTimeout(resolve, this.faults.commitDelayMs));
        }
        const result = this.executeQuery(txId, text, values);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
        return;
      }

      if (req.method === 'POST' && req.url === '/tx/release') {
        const txId = typeof body.txId === 'string' ? body.txId : null;
        if (txId) {
          this.releaseTx(txId);
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && req.url === '/control/faults') {
        this.setFaults(body as Partial<DurablePgFaultConfig>);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, faults: this.faults }));
        return;
      }

      if (req.method === 'GET' && req.url === '/control/inspect') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: this.inspect() }));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, message: 'Not found' }));
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code || '')
          : undefined;
      const message = err instanceof Error ? err.message : String(err);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, message, code }));
    }
  }

  private releaseTx(txId: string): void {
    const tx = this.activeTxs.get(txId);
    if (!tx) return;
    for (const id of tx.lockedOutboxIds) {
      if (this.lockedOutboxOwners.get(id) === txId) {
        this.lockedOutboxOwners.delete(id);
      }
    }
    this.activeTxs.delete(txId);
  }

  private touch(tx: ActiveTx | null, table: keyof DurablePgState, key: string): void {
    if (tx) {
      tx.touchedKeys[table].add(key);
    }
  }

  private mergeTxCommit(tx: ActiveTx): void {
    // Only commit rows explicitly written or deleted by this transaction —
    // never overwrite untouched rows from a stale BEGIN snapshot!
    const tables: Array<keyof DurablePgState> = [
      'credentials',
      'versions',
      'accessPolicies',
      'rotationPolicies',
      'integrations',
      'operations',
      'approvals',
      'dependencies',
      'securityAlerts',
      'accessEvents',
      'encryptedEnvelopes',
      'outbox',
      'dependencyAccessDedup'
    ];
    let mutated = false;
    for (const tbl of tables) {
      for (const k of tx.touchedKeys[tbl]) {
        mutated = true;
        if (k in tx.snapshot[tbl]) {
          this.state[tbl][k] = tx.snapshot[tbl][k];
        } else {
          delete this.state[tbl][k];
        }
      }
    }
    if (mutated) {
      this.persistStateAtomic();
    }
  }

  private checkSupavisorCompliance(normalized: string): void {
    if (!this.faults.supavisorStrictMode) return;
    const forbidden: Array<{ regex: RegExp; reason: string }> = [
      { regex: /\bpg_advisory_lock\b/i, reason: 'Session-level pg_advisory_lock is forbidden under Supavisor transaction pooling (:6543).' },
      { regex: /\bSET\s+SESSION\b/i, reason: 'SET SESSION is forbidden under Supavisor transaction pooling (:6543).' },
      { regex: /^\s*LISTEN\b/i, reason: 'LISTEN is unsupported under Supavisor transaction pooling (:6543).' },
      { regex: /^\s*PREPARE\b/i, reason: 'Session-scoped PREPARE is unsupported under Supavisor transaction pooling (:6543).' }
    ];
    for (const rule of forbidden) {
      if (rule.regex.test(normalized)) {
        this.supavisorViolations.push(`${rule.reason} SQL: ${normalized.slice(0, 120)}`);
        throw makePgError(rule.reason, '0A000');
      }
    }
  }

  private executeQuery(
    txId: string | null,
    text: string,
    values: unknown[]
  ): { command: string; rowCount: number; rows: Record<string, unknown>[] } {
    this.queryCount += 1;
    const normalized = text.replace(/\s+/g, ' ').trim();
    const upper = normalized.toUpperCase();

    if (this.faults.outage) {
      throw makePgError('connect ECONNREFUSED 127.0.0.1:6543 (simulated PostgreSQL outage)', 'ECONNREFUSED');
    }

    this.checkSupavisorCompliance(normalized);

    if (upper === 'BEGIN') {
      if (!txId) throw makePgError('BEGIN requires txId', '08000');
      this.beginCount += 1;
      this.activeTxs.set(txId, {
        txId,
        snapshot: cloneState(this.state),
        lockedOutboxIds: new Set<string>(),
        touchedKeys: createEmptyTouchedKeys(),
        localSettings: {},
        createdAtMs: Date.now()
      });
      return { command: 'BEGIN', rowCount: 0, rows: [] };
    }

    if (upper === 'COMMIT') {
      if (txId) {
        const tx = this.activeTxs.get(txId);
        if (tx) {
          this.commitCount += 1;
          this.mergeTxCommit(tx);
          this.releaseTx(txId);
        }
      }
      return { command: 'COMMIT', rowCount: 0, rows: [] };
    }

    if (upper === 'ROLLBACK') {
      if (txId) {
        this.rollbackCount += 1;
        this.releaseTx(txId);
      }
      return { command: 'ROLLBACK', rowCount: 0, rows: [] };
    }

    if (upper.startsWith('SET LOCAL ') || normalized.includes('set_config(')) {
      if (txId && normalized.includes('app.current_tenant_id')) {
        const tx = this.activeTxs.get(txId);
        if (tx) {
          const tenantVal = String(values[1] ?? values[0] ?? normalized);
          tx.localSettings['app.current_tenant_id'] = tenantVal;
          this.localTenantContextsSeen.push(tenantVal);
        }
      }
      return { command: 'SET', rowCount: 0, rows: [] };
    }

    if (this.faults.failAllPattern && new RegExp(this.faults.failAllPattern).test(normalized)) {
      throw makePgError('Injected persistent PostgreSQL write outage', this.faults.failAllCode);
    }

    if (this.faults.failNextPattern && new RegExp(this.faults.failNextPattern).test(normalized)) {
      const code = this.faults.failNextCode;
      this.faults.failNextPattern = null;
      throw makePgError('Injected one-shot PostgreSQL transaction fault', code);
    }

    const tx = txId ? this.activeTxs.get(txId) ?? null : null;
    const target = tx ? tx.snapshot : this.state;

    const result = this.executeSql(target, tx, normalized, values);

    if (!tx) {
      // Standalone autocommit write — persist immediately
      if (/^(INSERT|UPDATE|DELETE|WITH)\b/i.test(normalized)) {
        this.persistStateAtomic();
      }
    }

    return result;
  }

  private executeSql(
    target: DurablePgState,
    tx: ActiveTx | null,
    normalized: string,
    values: unknown[]
  ): { command: string; rowCount: number; rows: Record<string, unknown>[] } {
    const ok = (rows: Record<string, unknown>[] = [], command = 'SELECT') => ({
      command,
      rowCount: rows.length,
      rows
    });

    if (normalized === 'SELECT 1 AS ok') {
      return ok([{ ok: 1 }]);
    }

    if (normalized.includes('to_regclass(t.table_name)')) {
      const requested = Array.isArray(values[0]) ? (values[0] as string[]) : [];
      return ok(requested.map(tableName => ({ table_name: tableName, oid_present: !this.missingTables.has(tableName) })));
    }

    if (normalized.includes("to_regclass('control_plane.schema_migrations')")) {
      return ok([{ present: true }]);
    }

    if (normalized.startsWith('SELECT version FROM control_plane.schema_migrations')) {
      const requested = Array.isArray(values[0]) ? (values[0] as number[]) : [];
      return ok(this.appliedMigrations.filter(v => requested.includes(v)).map(version => ({ version })));
    }

    if (normalized.startsWith('SELECT MAX(version) AS max_version FROM control_plane.schema_migrations')) {
      return ok([{ max_version: Math.max(...this.appliedMigrations) }]);
    }

    // --- SELECT loadAllState ---
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_credentials')) {
      return ok(Object.values(target.credentials));
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_credential_versions')) {
      return ok(
        Object.values(target.versions).map(v => {
          const cred = target.credentials[String(v.credential_id)];
          return { ...v, credential_external_id: cred?.external_id ?? v.credential_id };
        })
      );
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_access_policies')) {
      return ok(Object.values(target.accessPolicies));
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_rotation_policies')) {
      return ok(Object.values(target.rotationPolicies));
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_integrations')) {
      return ok(Object.values(target.integrations));
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_lifecycle_operations')) {
      return ok(
        Object.values(target.operations).map(op => {
          const cred = target.credentials[String(op.credential_id)];
          return { ...op, credential_external_id: cred?.external_id ?? op.credential_id };
        })
      );
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_approvals')) {
      return ok(Object.values(target.approvals));
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_credential_dependencies')) {
      return ok(
        Object.values(target.dependencies).map(d => {
          const cred = target.credentials[String(d.credential_id)];
          return { ...d, credential_external_id: cred?.external_id ?? d.credential_id };
        })
      );
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_security_alerts')) {
      return ok(Object.values(target.securityAlerts));
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_access_events')) {
      return ok(Object.values(target.accessEvents));
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_encrypted_envelopes')) {
      return ok(Object.values(target.encryptedEnvelopes));
    }

    // --- Core business mutations ---
    if (normalized.startsWith('INSERT INTO control_plane.scme_credentials')) {
      const id = String(values[0]);
      target.credentials[id] = {
        id,
        external_id: values[1],
        credential_name: values[2],
        credential_type: values[3],
        owner_classification: values[4],
        owner_identifier: values[5],
        owner_team: values[6],
        tenant_id: values[7],
        application_id: values[8],
        provider: values[9],
        consuming_services: values[10],
        environment: values[11],
        storage_backend: values[12],
        secret_resource_name: values[13],
        kms_key_resource_name: values[14],
        purpose: values[15],
        origin_mode: values[16],
        rotation_strategy: values[17],
        rotation_interval_days: values[18],
        overlap_window_hours: values[19],
        status: values[20],
        current_version_number: values[21],
        previous_version_number: values[22],
        last_rotated_at: values[23],
        next_rotation_due_at: values[24],
        expires_at: values[25],
        last_validated_at: values[26],
        metadata_json: typeof values[27] === 'string' ? JSON.parse(values[27]) : values[27],
        created_by: values[28],
        created_at: values[29],
        updated_at: values[30]
      };
      this.touch(tx, 'credentials', id);
      return ok([], 'INSERT');
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_credential_versions')) {
      const key = `${String(values[1])}:${String(values[2])}`;
      target.versions[key] = {
        id: values[0],
        credential_id: values[1],
        version_number: values[2],
        secret_manager_version_name: values[3],
        kms_key_version_name: values[4],
        fingerprint_sha256: values[5],
        state: values[6],
        validation_status: values[7],
        activated_at: values[8],
        overlap_expires_at: values[9],
        disabled_at: values[10],
        destroyed_at: values[11],
        created_by: values[12],
        created_at: values[13]
      };
      this.touch(tx, 'versions', key);
      return ok([], 'INSERT');
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_lifecycle_operations')) {
      const id = String(values[0]);
      target.operations[id] = {
        id,
        external_id: values[1],
        credential_id: values[2],
        operation_type: values[3],
        status: values[4],
        initiated_by: values[5],
        piam_approval_id: values[6],
        correlation_id: values[7],
        from_version_number: values[8],
        to_version_number: values[9],
        reason: values[10],
        error_code: values[11],
        error_summary: values[12],
        started_at: values[13],
        completed_at: values[14]
      };
      this.touch(tx, 'operations', id);
      return ok([], 'INSERT');
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_credential_dependencies')) {
      const key = `${String(values[2])}:${String(values[4])}`;
      target.dependencies[key] = {
        id: values[0],
        external_id: values[1],
        credential_id: values[2],
        credential_external_id: values[3],
        consuming_service: values[4],
        workload_identity: values[5],
        dependency_type: values[6],
        criticality: values[7],
        environment: values[8],
        tenant_id: values[9],
        access_count: Number(values[10] ?? 0),
        last_accessed_at: values[11],
        notes: values[12],
        registered_by: values[13],
        created_at: values[14],
        updated_at: values[15]
      };
      this.touch(tx, 'dependencies', key);
      return ok([], 'INSERT');
    }

    if (normalized.startsWith('UPDATE control_plane.scme_credential_dependencies')) {
      const credId = String(values[0]);
      const service = String(values[1]);
      const accessedAt = String(values[2]);
      const key = `${credId}:${service}`;
      const existing = target.dependencies[key];
      if (existing) {
        target.dependencies[key] = {
          ...existing,
          access_count: Number(existing.access_count ?? 0) + 1,
          last_accessed_at: accessedAt,
          updated_at: accessedAt
        };
        this.touch(tx, 'dependencies', key);
      }
      return ok([], 'UPDATE');
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_dependency_access_dedup')) {
      const eventId = String(values[0]);
      if (target.dependencyAccessDedup[eventId]) {
        return ok([], 'INSERT');
      }
      target.dependencyAccessDedup[eventId] = {
        event_id: eventId,
        credential_id: values[1],
        consuming_service: values[2],
        accessed_at: values[3],
        created_at: new Date().toISOString()
      };
      this.touch(tx, 'dependencyAccessDedup', eventId);
      return ok([{ event_id: eventId }], 'INSERT');
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_access_events')) {
      const id = String(values[0]);
      if (!target.accessEvents[id]) {
        target.accessEvents[id] = {
          id,
          credential_id: values[1],
          credential_external_id: values[2],
          credential_name: values[3],
          actor_identity: values[4],
          workload_identity: values[5],
          consuming_service: values[6],
          operation: values[7],
          outcome: values[8],
          denial_reason: values[9],
          environment: values[10],
          tenant_id: values[11],
          correlation_id: values[12],
          piam_approval_id: values[13],
          redacted_metadata: typeof values[14] === 'string' ? JSON.parse(values[14]) : values[14],
          created_at: values[15]
        };
        this.touch(tx, 'accessEvents', id);
      }
      return ok([], 'INSERT');
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_security_alerts')) {
      const extId = String(values[1]);
      if (!target.securityAlerts[extId]) {
        target.securityAlerts[extId] = {
          id: values[0],
          external_id: extId,
          alert_type: values[2],
          severity: values[3],
          credential_id: values[4],
          credential_external_id: values[5],
          tenant_id: values[6],
          actor_identity: values[7],
          consuming_service: values[8],
          correlation_id: values[9],
          summary: values[10],
          redacted_details: typeof values[11] === 'string' ? JSON.parse(values[11]) : values[11],
          acknowledged: values[12],
          acknowledged_by: values[13],
          acknowledged_at: values[14],
          created_at: values[15]
        };
        this.touch(tx, 'securityAlerts', extId);
      }
      return ok([], 'INSERT');
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_approvals')) {
      const apprId = String(values[1]);
      if (!target.approvals[apprId]) {
        target.approvals[apprId] = {
          id: values[0],
          piam_approval_id: apprId,
          credential_id: values[2],
          target_credential_external_id: values[3],
          operation: values[4],
          requester_identity: values[5],
          approver_identity: values[6],
          approver_role: values[7],
          mfa_verified: values[8],
          evidence_reference: values[9],
          evidence_hash: values[10],
          justification: values[11],
          emergency_override: values[12],
          status: 'verified',
          approved_at: values[13],
          expires_at: values[14],
          consumed_at: null
        };
        this.touch(tx, 'approvals', apprId);
      }
      return ok([], 'INSERT');
    }

    if (normalized.startsWith('UPDATE control_plane.scme_approvals')) {
      const apprId = String(values[0]);
      const existing = target.approvals[apprId];
      if (existing && existing.status === 'verified') {
        target.approvals[apprId] = { ...existing, status: 'consumed', consumed_at: values[1] };
        this.touch(tx, 'approvals', apprId);
      }
      return ok([], 'UPDATE');
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_access_policies')) {
      const id = String(values[0]);
      target.accessPolicies[id] = {
        id,
        external_id: values[1],
        policy_name: values[2],
        credential_id: values[3],
        target_credential_external_id: values[4],
        consuming_service: values[5],
        workload_identity: values[6],
        environment: values[7],
        allowed_purposes: values[8],
        allowed_operations: values[9],
        require_piam_approval: values[10],
        tenant_id: values[11],
        active: values[12],
        created_by: values[13],
        created_at: values[14],
        updated_at: values[15]
      };
      this.touch(tx, 'accessPolicies', id);
      return ok([], 'INSERT');
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_rotation_policies')) {
      const id = String(values[0]);
      target.rotationPolicies[id] = {
        id,
        external_id: values[1],
        policy_name: values[2],
        credential_type: values[3],
        owner_classification: values[4],
        environment: values[5],
        rotation_interval_days: values[6],
        overlap_window_hours: values[7],
        strategy: values[8],
        warning_days_before_expiry: values[9],
        require_piam_approval: values[10],
        active: values[11],
        created_by: values[12],
        created_at: values[13],
        updated_at: values[14]
      };
      this.touch(tx, 'rotationPolicies', id);
      return ok([], 'INSERT');
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_integrations')) {
      const serviceId = String(values[2]);
      target.integrations[serviceId] = {
        id: values[0],
        external_id: values[1],
        service_id: serviceId,
        service_name: values[3],
        display_name: values[4],
        service_category: values[5],
        runtime_service_account: values[6],
        allowed_environments: values[7],
        allowed_classifications: values[8],
        credential_types: values[9],
        keyless_only: values[10],
        credential_access_mode: values[11],
        readiness_status: values[12],
        adapter_mode: values[13],
        notes: values[14],
        registered_by: values[15],
        created_at: values[16],
        updated_at: values[17]
      };
      this.touch(tx, 'integrations', serviceId);
      return ok([], 'INSERT');
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_encrypted_envelopes')) {
      const ref = String(values[0]);
      target.encryptedEnvelopes[ref] = {
        envelope_ref: ref,
        credential_id: values[1],
        credential_external_id: values[2],
        version_number: values[3],
        envelope_json: typeof values[4] === 'string' ? JSON.parse(values[4]) : values[4],
        created_at: values[5]
      };
      this.touch(tx, 'encryptedEnvelopes', ref);
      return ok([], 'INSERT');
    }

    // --- Durable Outbox Table Queries ---
    if (normalized.startsWith('INSERT INTO control_plane.scme_persistence_outbox')) {
      const eventId = String(values[0]);
      const dedupKey = String(values[9]);
      for (const existing of Object.values(target.outbox)) {
        if (existing.dedup_key === dedupKey) {
          return ok([], 'INSERT');
        }
      }
      const createdAt = String(values[12]);
      const row: Record<string, unknown> = {
        event_id: eventId,
        event_type: values[1],
        event_category: values[2],
        schema_version: values[3],
        tenant_id: values[4],
        application_id: values[5],
        credential_external_id: values[6],
        correlation_id: values[7],
        causation_id: values[8],
        dedup_key: dedupKey,
        sanitized_payload: typeof values[10] === 'string' ? JSON.parse(values[10]) : values[10],
        delivery_status: 'pending',
        attempt_count: 0,
        max_attempts: Number(values[11] ?? 8),
        last_attempt_at: null,
        next_retry_at: createdAt,
        lease_owner: null,
        lease_expires_at: null,
        last_failure_classification: null,
        last_failure_summary: null,
        delivered_at: null,
        quarantined_at: null,
        retention_expires_at: null,
        archived_at: null,
        archive_reference: null,
        created_at: createdAt,
        updated_at: createdAt
      };
      target.outbox[eventId] = row;
      this.touch(tx, 'outbox', eventId);
      if (tx) {
        tx.lockedOutboxIds.add(eventId);
        this.lockedOutboxOwners.set(eventId, tx.txId);
      }
      return ok([{ event_id: eventId, created_at: createdAt }], 'INSERT');
    }

    // Concurrency-safe FOR UPDATE SKIP LOCKED claim
    if (normalized.startsWith('WITH candidate AS') && normalized.includes('control_plane.scme_persistence_outbox')) {
      const nowIso = String(values[0]);
      const nowMs = Date.parse(nowIso);
      const limit = Number(values[1] ?? 25);
      const workerId = String(values[2]);
      const leaseExpiresIso = String(values[3]);

      // Read live state for SKIP LOCKED visibility across concurrent transactions
      const liveRows = Object.values(this.state.outbox);
      const claimable = liveRows
        .filter(r => {
          const eid = String(r.event_id);
          const owner = this.lockedOutboxOwners.get(eid);
          if (owner && (!tx || owner !== tx.txId)) {
            return false; // SKIP LOCKED!
          }
          return (
            (r.delivery_status === 'pending' || r.delivery_status === 'retry_scheduled') &&
            Date.parse(String(r.next_retry_at)) <= nowMs
          );
        })
        .sort(
          (a, b) =>
            Date.parse(String(a.next_retry_at)) - Date.parse(String(b.next_retry_at)) ||
            Date.parse(String(a.created_at)) - Date.parse(String(b.created_at))
        )
        .slice(0, limit);

      const claimed: Record<string, unknown>[] = [];
      for (const r of claimable) {
        const eid = String(r.event_id);
        const next: Record<string, unknown> = {
          ...r,
          delivery_status: 'processing',
          attempt_count: Number(r.attempt_count ?? 0) + 1,
          last_attempt_at: nowIso,
          lease_owner: workerId,
          lease_expires_at: leaseExpiresIso,
          updated_at: nowIso
        };
        if (tx) {
          tx.lockedOutboxIds.add(eid);
          this.lockedOutboxOwners.set(eid, tx.txId);
          tx.snapshot.outbox[eid] = next;
          this.touch(tx, 'outbox', eid);
        } else {
          target.outbox[eid] = next;
        }
        claimed.push(next);
      }
      if (claimed.length > 0) {
        this.outboxClaimHistory.push({
          workerId,
          eventIds: claimed.map(c => String(c.event_id))
        });
      }
      return ok(claimed, 'UPDATE');
    }

    // Expired lease reclamation
    if (
      normalized.startsWith('UPDATE control_plane.scme_persistence_outbox') &&
      normalized.includes("WHERE delivery_status = 'processing'") &&
      normalized.includes('lease_expires_at <=')
    ) {
      const nowIso = String(values[0]);
      const nowMs = Date.parse(nowIso);
      const reclaimed: Record<string, unknown>[] = [];
      for (const [eid, r] of Object.entries(this.state.outbox)) {
        const owner = this.lockedOutboxOwners.get(eid);
        if (owner && (!tx || owner !== tx.txId)) continue;
        if (
          r.delivery_status === 'processing' &&
          r.lease_expires_at &&
          Date.parse(String(r.lease_expires_at)) <= nowMs
        ) {
          const exhausted = Number(r.attempt_count ?? 0) >= Number(r.max_attempts ?? 8);
          const next: Record<string, unknown> = {
            ...r,
            delivery_status: exhausted ? 'quarantined' : 'retry_scheduled',
            lease_owner: null,
            lease_expires_at: null,
            next_retry_at: nowIso,
            last_failure_classification: 'lease_expired',
            last_failure_summary: 'Worker lease expired prior to delivery acknowledgement; reclaimed for recovery.',
            quarantined_at: exhausted ? (r.quarantined_at ?? nowIso) : r.quarantined_at,
            updated_at: nowIso
          };
          if (tx) {
            tx.lockedOutboxIds.add(eid);
            this.lockedOutboxOwners.set(eid, tx.txId);
            tx.snapshot.outbox[eid] = next;
            this.touch(tx, 'outbox', eid);
          } else {
            target.outbox[eid] = next;
          }
          reclaimed.push({ event_id: eid });
        }
      }
      return ok(reclaimed, 'UPDATE');
    }

    // Mark delivered
    if (
      normalized.startsWith('UPDATE control_plane.scme_persistence_outbox') &&
      normalized.includes("SET delivery_status = 'delivered'")
    ) {
      const eventId = String(values[0]);
      const workerId = String(values[1]);
      const deliveredAt = String(values[2]);
      const retentionExpires = String(values[3]);
      const row = target.outbox[eventId];
      if (row && row.delivery_status === 'processing' && (row.lease_owner === workerId || row.lease_owner === null)) {
        target.outbox[eventId] = {
          ...row,
          delivery_status: 'delivered',
          delivered_at: deliveredAt,
          retention_expires_at: retentionExpires,
          lease_owner: null,
          lease_expires_at: null,
          last_failure_classification: null,
          last_failure_summary: null,
          updated_at: deliveredAt
        };
        this.touch(tx, 'outbox', eventId);
        if (tx) tx.lockedOutboxIds.add(eventId);
        return ok([{ event_id: eventId }], 'UPDATE');
      }
      return ok([], 'UPDATE');
    }

    // Mark retry_scheduled
    if (
      normalized.startsWith('UPDATE control_plane.scme_persistence_outbox') &&
      normalized.includes("SET delivery_status = 'retry_scheduled'") &&
      normalized.includes('WHERE event_id = $1')
    ) {
      const eventId = String(values[0]);
      const workerId = String(values[1]);
      const nextRetryAt = String(values[2]);
      const classification = String(values[3]);
      const summary = String(values[4]);
      const nowIso = String(values[5]);
      const row = target.outbox[eventId];
      if (row && row.delivery_status === 'processing' && (row.lease_owner === workerId || row.lease_owner === null)) {
        target.outbox[eventId] = {
          ...row,
          delivery_status: 'retry_scheduled',
          next_retry_at: nextRetryAt,
          lease_owner: null,
          lease_expires_at: null,
          last_failure_classification: classification,
          last_failure_summary: summary,
          updated_at: nowIso
        };
        this.touch(tx, 'outbox', eventId);
        if (tx) tx.lockedOutboxIds.add(eventId);
      }
      return ok([], 'UPDATE');
    }

    // Mark failed_permanent / quarantined
    if (
      normalized.startsWith('UPDATE control_plane.scme_persistence_outbox') &&
      normalized.includes('SET delivery_status = $2')
    ) {
      const eventId = String(values[0]);
      const status = String(values[1]);
      const classification = String(values[2]);
      const summary = String(values[3]);
      const nowIso = String(values[4]);
      const workerId = values[5] ? String(values[5]) : null;
      const row = target.outbox[eventId];
      if (row && (workerId === null || row.lease_owner === workerId || row.lease_owner === null)) {
        target.outbox[eventId] = {
          ...row,
          delivery_status: status,
          lease_owner: null,
          lease_expires_at: null,
          last_failure_classification: classification,
          last_failure_summary: summary,
          quarantined_at: row.quarantined_at ?? nowIso,
          updated_at: nowIso
        };
        this.touch(tx, 'outbox', eventId);
        if (tx) tx.lockedOutboxIds.add(eventId);
      }
      return ok([], 'UPDATE');
    }

    // Release for immediate retry
    if (
      normalized.startsWith('UPDATE control_plane.scme_persistence_outbox') &&
      normalized.includes('WHERE delivery_status = ANY($2::text[])')
    ) {
      const nowIso = String(values[0]);
      const statuses = Array.isArray(values[1]) ? (values[1] as string[]) : [];
      const released: Record<string, unknown>[] = [];
      for (const [eid, r] of Object.entries(target.outbox)) {
        if (statuses.includes(String(r.delivery_status))) {
          const maxAtt = Number(r.max_attempts ?? 8);
          const att = Number(r.attempt_count ?? 0);
          target.outbox[eid] = {
            ...r,
            delivery_status: 'retry_scheduled',
            next_retry_at: nowIso,
            attempt_count: r.delivery_status === 'quarantined' ? Math.min(att, Math.max(0, maxAtt - 1)) : att,
            lease_owner: null,
            lease_expires_at: null,
            updated_at: nowIso
          };
          this.touch(tx, 'outbox', eid);
          if (tx) tx.lockedOutboxIds.add(eid);
          released.push({ event_id: eid });
        }
      }
      return ok(released, 'UPDATE');
    }

    // Stats query
    if (
      normalized.startsWith('SELECT delivery_status, COUNT(*)::int AS cnt') &&
      normalized.includes('FROM control_plane.scme_persistence_outbox')
    ) {
      const grouped = new Map<string, { cnt: number; oldest: string | null }>();
      for (const r of Object.values(target.outbox)) {
        const st = String(r.delivery_status);
        const created = String(r.created_at);
        const cur = grouped.get(st) ?? { cnt: 0, oldest: null };
        cur.cnt += 1;
        if (!cur.oldest || Date.parse(created) < Date.parse(cur.oldest)) {
          cur.oldest = created;
        }
        grouped.set(st, cur);
      }
      return ok(
        Array.from(grouped.entries()).map(([delivery_status, v]) => ({
          delivery_status,
          cnt: v.cnt,
          oldest_created_at: v.oldest
        }))
      );
    }

    // List outbox events
    if (normalized.startsWith('SELECT * FROM control_plane.scme_persistence_outbox')) {
      let rows = Object.values(target.outbox);
      let paramIdx = 0;
      if (normalized.includes('tenant_id = $')) {
        const tenantUuid = String(values[paramIdx++]);
        rows = rows.filter(r => String(r.tenant_id || '') === tenantUuid);
      }
      if (normalized.includes('delivery_status = ANY($')) {
        const statuses = values[paramIdx++] as string[];
        rows = rows.filter(r => statuses.includes(String(r.delivery_status)));
      }
      const limit = Number(values[paramIdx] ?? 100);
      rows.sort((a, b) => Date.parse(String(b.created_at)) - Date.parse(String(a.created_at)));
      return ok(rows.slice(0, limit));
    }

    // Archive metadata update before purge
    if (
      normalized.startsWith('UPDATE control_plane.scme_persistence_outbox') &&
      normalized.includes('SET archived_at =')
    ) {
      const nowIso = String(values[0]);
      const nowMs = Date.parse(nowIso);
      const archiveRef = String(values[1]);
      const limit = Number(values[2] ?? 1000);
      let count = 0;
      for (const [eid, r] of Object.entries(target.outbox)) {
        if (count >= limit) break;
        if (
          r.delivery_status === 'delivered' &&
          r.retention_expires_at &&
          Date.parse(String(r.retention_expires_at)) <= nowMs
        ) {
          target.outbox[eid] = {
            ...r,
            archived_at: r.archived_at ?? nowIso,
            archive_reference: r.archive_reference ?? archiveRef
          };
          this.touch(tx, 'outbox', eid);
          if (tx) tx.lockedOutboxIds.add(eid);
          count += 1;
        }
      }
      return ok([], 'UPDATE');
    }

    // Controlled purge — strictly delivered & expired ONLY
    if (normalized.startsWith('DELETE FROM control_plane.scme_persistence_outbox')) {
      const nowMs = Date.parse(String(values[0]));
      const limit = Number(values[1] ?? 1000);
      const deleted: Record<string, unknown>[] = [];
      for (const [eid, r] of Object.entries(target.outbox)) {
        if (deleted.length >= limit) break;
        if (
          r.delivery_status === 'delivered' &&
          r.retention_expires_at &&
          Date.parse(String(r.retention_expires_at)) <= nowMs
        ) {
          delete target.outbox[eid];
          this.touch(tx, 'outbox', eid);
          if (tx) tx.lockedOutboxIds.add(eid);
          deleted.push({ event_id: eid });
        }
      }
      return ok(deleted, 'DELETE');
    }

    throw makePgError(`Unhandled SQL in DurablePgTestServer: ${normalized}`, '42601');
  }
}

/**
 * Remote DatabasePool client usable from BOTH parent test processes and genuinely spawned
 * child OS processes. Speaks HTTP JSON-RPC to `DurablePgTestServer`.
 */
export class RemoteDurablePgPool implements DatabasePool {
  constructor(private readonly baseUrl: string) {}

  private async rpcQuery<R extends QueryResultRow>(
    txId: string | null,
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> {
    const resp = await fetch(`${this.baseUrl}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ txId, text, values: values ?? [] })
    });
    const payload = (await resp.json()) as {
      ok: boolean;
      message?: string;
      code?: string;
      result?: { command: string; rowCount: number; rows: R[] };
    };
    if (!resp.ok || !payload.ok) {
      const err = new Error(payload.message || `Remote DB error (${resp.status})`) as Error & { code?: string };
      if (payload.code) err.code = payload.code;
      throw err;
    }
    const r = payload.result ?? { command: 'SELECT', rowCount: 0, rows: [] };
    return {
      command: r.command,
      rowCount: r.rowCount,
      oid: 0,
      fields: [],
      rows: r.rows
    };
  }

  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> {
    return this.rpcQuery<R>(null, text, values);
  }

  async connect(): Promise<DatabaseClient> {
    const txId = `tx_${process.pid}_${randomUUID().slice(0, 8)}`;
    const self = this;
    return {
      async query<R extends QueryResultRow = QueryResultRow>(
        text: string,
        values?: unknown[]
      ): Promise<QueryResult<R>> {
        return self.rpcQuery<R>(txId, text, values);
      },
      release(): void {
        void fetch(`${self.baseUrl}/tx/release`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ txId })
        }).catch(() => undefined);
      }
    };
  }

  async end(): Promise<void> {}
  on(): this {
    return this;
  }
}
