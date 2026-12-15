import crypto from 'node:crypto';
import type { DatabaseClient, DatabasePool } from './postgres';
import { DatabaseFailure, classifyDatabaseError, inTransaction } from './postgres';
import {
  applyControlPlaneContextIfConfigured,
  type VerifiedTenantPrincipal,
  withControlPlaneTransaction,
  withTenantTransaction
} from './tenantContext';
import {
  selectDatabaseProviderForDeployment,
  type DatabaseDeploymentType,
  type DatabaseIsolationModel,
  type DatabaseProvider,
  type DatabaseProviderSelectionInput,
  type DatabaseProviderSelectionResult
} from './adapters/databaseAdapter';

export {
  selectDatabaseProviderForDeployment,
  type DatabaseDeploymentType,
  type DatabaseIsolationModel,
  type DatabaseProvider,
  type DatabaseProviderSelectionInput,
  type DatabaseProviderSelectionResult
};

export const CONTROL_PLANE_TENANT_SCOPE = 'control_plane';

export class DurableStateConflictError extends Error {
  public readonly statusCode = 409;
  public readonly code: 'VERSION_CONFLICT' | 'STATE_ALREADY_EXISTS' | 'IDEMPOTENCY_CONFLICT';

  constructor(
    code: 'VERSION_CONFLICT' | 'STATE_ALREADY_EXISTS' | 'IDEMPOTENCY_CONFLICT',
    message: string
  ) {
    super(message);
    this.name = 'DurableStateConflictError';
    this.code = code;
  }
}

export class DurableStateAccessError extends Error {
  public readonly statusCode = 403;
  public readonly code = 'CROSS_TENANT_STATE_ACCESS_DENIED';

  constructor(message: string) {
    super(message);
    this.name = 'DurableStateAccessError';
  }
}

export interface DurableEngineStateRecord<T = unknown> {
  engineName: string;
  tenantScope: string;
  stateKey: string;
  payload: T;
  payloadSha256: string;
  version: number;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface DurableIdempotencyRecord<T = unknown> {
  engineName: string;
  tenantScope: string;
  idempotencyKey: string;
  requestHash: string;
  resultPayload: T;
  callCount: number;
  status: 'in_progress' | 'completed' | 'failed';
  createdAt: string;
  updatedAt: string;
}

export interface DurableStateScopeOptions {
  tenantScope?: string;
  principal?: VerifiedTenantPrincipal;
  actor?: string;
}

interface StateRow {
  engine_name: string;
  tenant_scope: string;
  state_key: string;
  payload_json: unknown;
  payload_sha256: string;
  version: string | number;
  updated_by: string;
  created_at: string | Date;
  updated_at: string | Date;
}

interface IdempotencyRow {
  engine_name: string;
  tenant_scope: string;
  idempotency_key: string;
  request_hash: string;
  result_payload: unknown;
  call_count: string | number;
  status: 'in_progress' | 'completed' | 'failed';
  created_at: string | Date;
  updated_at: string | Date;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function toIsoString(value: string | Date): string {
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function parseJsonValue<T>(raw: unknown): T {
  if (typeof raw === 'string') {
    return JSON.parse(raw) as T;
  }
  return raw as T;
}

function mapStateRow<T>(row: StateRow): DurableEngineStateRecord<T> {
  return {
    engineName: row.engine_name,
    tenantScope: row.tenant_scope,
    stateKey: row.state_key,
    payload: parseJsonValue<T>(row.payload_json),
    payloadSha256: row.payload_sha256.trim(),
    version: Number(row.version),
    updatedBy: row.updated_by,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at)
  };
}

function mapIdempotencyRow<T>(row: IdempotencyRow): DurableIdempotencyRecord<T> {
  return {
    engineName: row.engine_name,
    tenantScope: row.tenant_scope,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash.trim(),
    resultPayload: parseJsonValue<T>(row.result_payload),
    callCount: Number(row.call_count),
    status: row.status,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at)
  };
}

function wrapDatabaseError(error: unknown): never {
  if (
    error instanceof DatabaseFailure ||
    error instanceof DurableStateConflictError ||
    error instanceof DurableStateAccessError
  ) {
    throw error;
  }
  const pgErr = error as { code?: string };
  if (pgErr?.code === '23505') {
    throw new DurableStateConflictError(
      'STATE_ALREADY_EXISTS',
      'Durable state record already exists.'
    );
  }
  const kind = classifyDatabaseError(error);
  throw new DatabaseFailure(
    kind,
    kind === 'authentication'
      ? 'PostgreSQL authentication failed.'
      : kind === 'timeout'
        ? 'PostgreSQL durable state operation timed out.'
        : kind === 'unavailable'
          ? 'PostgreSQL durable persistence store is unavailable.'
          : 'PostgreSQL durable state operation failed.'
  );
}

/**
 * Shared authoritative PostgreSQL repository for durable engine state snapshots
 * and transactional idempotency records (Migration 083).
 *
 * Enforces:
 * - Parameterized SQL only (zero SQL interpolation).
 * - Verified tenant or control-plane transaction context matching PostgreSQL FORCE RLS.
 * - Explicit cross-tenant scope rejection (defense-in-depth).
 * - Optimistic concurrency locking via monotonic `version` column.
 * - SHA-256 payload integrity checksums and full transaction rollback on errors.
 * - Zero fallback to ephemeral local disk files when PostgreSQL is unavailable.
 */
export class DurableEngineStateRepository {
  constructor(private readonly pool: DatabasePool) {}

  private resolveScope(options?: DurableStateScopeOptions): {
    tenantScope: string;
    actor: string;
  } {
    const requestedScope = options?.tenantScope?.trim();
    const principal = options?.principal;

    if (principal && principal.role !== 'super_admin') {
      const targetScope = requestedScope || principal.tenantId;
      if (targetScope === CONTROL_PLANE_TENANT_SCOPE || targetScope !== principal.tenantId) {
        throw new DurableStateAccessError(
          'Cross-tenant or control-plane state access is prohibited for tenant principals.'
        );
      }
      return {
        tenantScope: principal.tenantId,
        actor: options?.actor || principal.userId || principal.email || 'tenant-principal'
      };
    }

    return {
      tenantScope: requestedScope || CONTROL_PLANE_TENANT_SCOPE,
      actor: options?.actor || principal?.userId || principal?.email || 'platform-control-plane'
    };
  }

  private async runScopedTransaction<T>(
    options: DurableStateScopeOptions | undefined,
    actorLabel: string,
    operation: (client: DatabaseClient, tenantScope: string, actor: string) => Promise<T>
  ): Promise<T> {
    const { tenantScope, actor } = this.resolveScope(options);
    const principal = options?.principal;

    try {
      if (principal) {
        if (principal.role === 'super_admin') {
          return await withControlPlaneTransaction(this.pool, principal, client =>
            operation(client, tenantScope, actor)
          );
        }
        return await withTenantTransaction(this.pool, principal, client =>
          operation(client, tenantScope, actor)
        );
      }

      return await inTransaction(this.pool, async client => {
        await applyControlPlaneContextIfConfigured(client, actorLabel);
        return operation(client, tenantScope, actor);
      });
    } catch (error) {
      wrapDatabaseError(error);
    }
  }

  public async createState<T>(
    engineName: string,
    stateKey: string,
    payload: T,
    options?: DurableStateScopeOptions
  ): Promise<DurableEngineStateRecord<T>> {
    const serialized = JSON.stringify(payload);
    const checksum = sha256Hex(serialized);

    return this.runScopedTransaction(options, `durable-state:${engineName}`, async (client, tenantScope, actor) => {
      const result = await client.query<StateRow>(
        `INSERT INTO control_plane.durable_engine_states (
           engine_name, tenant_scope, state_key, payload_json, payload_sha256, version, updated_by
         ) VALUES ($1, $2, $3, $4::jsonb, $5, 1, $6)
         RETURNING engine_name, tenant_scope, state_key, payload_json, payload_sha256, version, updated_by, created_at, updated_at`,
        [engineName, tenantScope, stateKey, serialized, checksum, actor]
      );
      if (!result.rows[0]) {
        throw new DatabaseFailure('query', 'Failed to insert durable engine state.');
      }
      return mapStateRow<T>(result.rows[0]);
    });
  }

  public async readState<T>(
    engineName: string,
    stateKey: string,
    options?: DurableStateScopeOptions
  ): Promise<DurableEngineStateRecord<T> | null> {
    return this.runScopedTransaction(options, `durable-state:${engineName}`, async (client, tenantScope) => {
      const result = await client.query<StateRow>(
        `SELECT engine_name, tenant_scope, state_key, payload_json, payload_sha256, version, updated_by, created_at, updated_at
         FROM control_plane.durable_engine_states
         WHERE engine_name = $1 AND tenant_scope = $2 AND state_key = $3`,
        [engineName, tenantScope, stateKey]
      );
      return result.rows[0] ? mapStateRow<T>(result.rows[0]) : null;
    });
  }

  public async updateState<T>(
    engineName: string,
    stateKey: string,
    payload: T,
    expectedVersion: number,
    options?: DurableStateScopeOptions
  ): Promise<DurableEngineStateRecord<T>> {
    const serialized = JSON.stringify(payload);
    const checksum = sha256Hex(serialized);

    return this.runScopedTransaction(options, `durable-state:${engineName}`, async (client, tenantScope, actor) => {
      const result = await client.query<StateRow>(
        `UPDATE control_plane.durable_engine_states
         SET payload_json = $4::jsonb,
             payload_sha256 = $5,
             version = version + 1,
             updated_by = $6,
             updated_at = now()
         WHERE engine_name = $1
           AND tenant_scope = $2
           AND state_key = $3
           AND version = $7
         RETURNING engine_name, tenant_scope, state_key, payload_json, payload_sha256, version, updated_by, created_at, updated_at`,
        [engineName, tenantScope, stateKey, serialized, checksum, actor, expectedVersion]
      );

      if (!result.rows[0]) {
        throw new DurableStateConflictError(
          'VERSION_CONFLICT',
          `Optimistic lock conflict updating ${engineName}/${stateKey} (expected version ${expectedVersion}).`
        );
      }
      return mapStateRow<T>(result.rows[0]);
    });
  }

  public async upsertSnapshot<T>(
    engineName: string,
    stateKey: string,
    payload: T,
    options?: DurableStateScopeOptions & { expectedVersion?: number }
  ): Promise<DurableEngineStateRecord<T>> {
    const serialized = JSON.stringify(payload);
    const checksum = sha256Hex(serialized);
    const expectedVersion = options?.expectedVersion;

    return this.runScopedTransaction(options, `durable-state:${engineName}`, async (client, tenantScope, actor) => {
      if (typeof expectedVersion === 'number') {
        if (expectedVersion === 0) {
          const inserted = await client.query<StateRow>(
            `INSERT INTO control_plane.durable_engine_states (
               engine_name, tenant_scope, state_key, payload_json, payload_sha256, version, updated_by
             ) VALUES ($1, $2, $3, $4::jsonb, $5, 1, $6)
             ON CONFLICT (engine_name, tenant_scope, state_key) DO NOTHING
             RETURNING engine_name, tenant_scope, state_key, payload_json, payload_sha256, version, updated_by, created_at, updated_at`,
            [engineName, tenantScope, stateKey, serialized, checksum, actor]
          );
          if (!inserted.rows[0]) {
            throw new DurableStateConflictError(
              'VERSION_CONFLICT',
              `Optimistic lock conflict creating ${engineName}/${stateKey}: record already exists.`
            );
          }
          return mapStateRow<T>(inserted.rows[0]);
        }

        const updated = await client.query<StateRow>(
          `UPDATE control_plane.durable_engine_states
           SET payload_json = $4::jsonb,
               payload_sha256 = $5,
               version = version + 1,
               updated_by = $6,
               updated_at = now()
           WHERE engine_name = $1
             AND tenant_scope = $2
             AND state_key = $3
             AND version = $7
           RETURNING engine_name, tenant_scope, state_key, payload_json, payload_sha256, version, updated_by, created_at, updated_at`,
          [engineName, tenantScope, stateKey, serialized, checksum, actor, expectedVersion]
        );
        if (!updated.rows[0]) {
          throw new DurableStateConflictError(
            'VERSION_CONFLICT',
            `Optimistic lock conflict updating ${engineName}/${stateKey} (expected version ${expectedVersion}).`
          );
        }
        return mapStateRow<T>(updated.rows[0]);
      }

      const result = await client.query<StateRow>(
        `INSERT INTO control_plane.durable_engine_states (
           engine_name, tenant_scope, state_key, payload_json, payload_sha256, version, updated_by
         ) VALUES ($1, $2, $3, $4::jsonb, $5, 1, $6)
         ON CONFLICT (engine_name, tenant_scope, state_key)
         DO UPDATE SET
           payload_json = EXCLUDED.payload_json,
           payload_sha256 = EXCLUDED.payload_sha256,
           version = control_plane.durable_engine_states.version + 1,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
         RETURNING engine_name, tenant_scope, state_key, payload_json, payload_sha256, version, updated_by, created_at, updated_at`,
        [engineName, tenantScope, stateKey, serialized, checksum, actor]
      );
      if (!result.rows[0]) {
        throw new DatabaseFailure('query', `Failed to upsert durable state ${engineName}/${stateKey}.`);
      }
      return mapStateRow<T>(result.rows[0]);
    });
  }

  /**
   * Atomically persists multiple state keys for an engine inside a single PostgreSQL
   * transaction. If any write fails, the entire transaction rolls back cleanly.
   */
  public async saveSnapshotsAtomic(
    engineName: string,
    entries: Array<{ stateKey: string; payload: unknown }>,
    options?: DurableStateScopeOptions
  ): Promise<DurableEngineStateRecord[]> {
    return this.runScopedTransaction(options, `durable-state:${engineName}`, async (client, tenantScope, actor) => {
      const saved: DurableEngineStateRecord[] = [];
      for (const entry of entries) {
        const serialized = JSON.stringify(entry.payload);
        const checksum = sha256Hex(serialized);
        const result = await client.query<StateRow>(
          `INSERT INTO control_plane.durable_engine_states (
             engine_name, tenant_scope, state_key, payload_json, payload_sha256, version, updated_by
           ) VALUES ($1, $2, $3, $4::jsonb, $5, 1, $6)
           ON CONFLICT (engine_name, tenant_scope, state_key)
           DO UPDATE SET
             payload_json = EXCLUDED.payload_json,
             payload_sha256 = EXCLUDED.payload_sha256,
             version = control_plane.durable_engine_states.version + 1,
             updated_by = EXCLUDED.updated_by,
             updated_at = now()
           RETURNING engine_name, tenant_scope, state_key, payload_json, payload_sha256, version, updated_by, created_at, updated_at`,
          [engineName, tenantScope, entry.stateKey, serialized, checksum, actor]
        );
        if (!result.rows[0]) {
          throw new DatabaseFailure('query', `Failed atomic snapshot save for ${engineName}/${entry.stateKey}.`);
        }
        saved.push(mapStateRow(result.rows[0]));
      }
      return saved;
    });
  }

  public async deleteState(
    engineName: string,
    stateKey: string,
    options?: DurableStateScopeOptions
  ): Promise<boolean> {
    return this.runScopedTransaction(options, `durable-state:${engineName}`, async (client, tenantScope) => {
      const result = await client.query(
        `DELETE FROM control_plane.durable_engine_states
         WHERE engine_name = $1 AND tenant_scope = $2 AND state_key = $3`,
        [engineName, tenantScope, stateKey]
      );
      return (result.rowCount ?? 0) > 0;
    });
  }

  public async listStates<T = unknown>(
    engineName: string,
    options?: DurableStateScopeOptions
  ): Promise<Array<DurableEngineStateRecord<T>>> {
    return this.runScopedTransaction(options, `durable-state:${engineName}`, async (client, tenantScope) => {
      const result = await client.query<StateRow>(
        `SELECT engine_name, tenant_scope, state_key, payload_json, payload_sha256, version, updated_by, created_at, updated_at
         FROM control_plane.durable_engine_states
         WHERE engine_name = $1 AND tenant_scope = $2
         ORDER BY state_key ASC`,
        [engineName, tenantScope]
      );
      return result.rows.map(row => mapStateRow<T>(row));
    });
  }

  /**
   * Executes an operation with transactional PostgreSQL-backed idempotency.
   * - Replays the durable result and increments `call_count` when the same key and
   *   request fingerprint are retried.
   * - Rejects with HTTP 409 (`IDEMPOTENCY_CONFLICT`) if an existing key is reused with
   *   a different request payload fingerprint.
   * - Rolls back cleanly if the executor throws so failed operations do not poison retries.
   */
  public async executeIdempotent<T>(
    engineName: string,
    idempotencyKey: string,
    executor: () => Promise<T> | T,
    options?: DurableStateScopeOptions & { requestFingerprint?: string }
  ): Promise<{ result: T; wasCached: boolean; callCount: number }> {
    const normalizedKey = idempotencyKey.trim();
    if (!normalizedKey) {
      throw new DatabaseFailure('query', 'A non-empty idempotencyKey is required.');
    }
    const requestHash = sha256Hex(options?.requestFingerprint ?? normalizedKey);

    return this.runScopedTransaction(options, `durable-idempotency:${engineName}`, async (client, tenantScope) => {
      const existing = await client.query<IdempotencyRow>(
        `SELECT engine_name, tenant_scope, idempotency_key, request_hash, result_payload, call_count, status, created_at, updated_at
         FROM control_plane.durable_idempotency_records
         WHERE engine_name = $1 AND tenant_scope = $2 AND idempotency_key = $3
         FOR UPDATE`,
        [engineName, tenantScope, normalizedKey]
      );

      if (existing.rows[0]) {
        const record = mapIdempotencyRow<T>(existing.rows[0]);
        if (record.requestHash !== requestHash) {
          throw new DurableStateConflictError(
            'IDEMPOTENCY_CONFLICT',
            `Idempotency key '${normalizedKey}' was already used with a different request payload.`
          );
        }
        const bumped = await client.query<IdempotencyRow>(
          `UPDATE control_plane.durable_idempotency_records
           SET call_count = call_count + 1,
               updated_at = now()
           WHERE engine_name = $1 AND tenant_scope = $2 AND idempotency_key = $3
           RETURNING engine_name, tenant_scope, idempotency_key, request_hash, result_payload, call_count, status, created_at, updated_at`,
          [engineName, tenantScope, normalizedKey]
        );
        const finalRec = bumped.rows[0] ? mapIdempotencyRow<T>(bumped.rows[0]) : record;
        return {
          result: finalRec.resultPayload,
          wasCached: true,
          callCount: finalRec.callCount
        };
      }

      const freshResult = await executor();
      const serialized = JSON.stringify(freshResult ?? null);
      const inserted = await client.query<IdempotencyRow>(
        `INSERT INTO control_plane.durable_idempotency_records (
           engine_name, tenant_scope, idempotency_key, request_hash, result_payload, call_count, status
         ) VALUES ($1, $2, $3, $4, $5::jsonb, 1, 'completed')
         RETURNING engine_name, tenant_scope, idempotency_key, request_hash, result_payload, call_count, status, created_at, updated_at`,
        [engineName, tenantScope, normalizedKey, requestHash, serialized]
      );
      if (!inserted.rows[0]) {
        throw new DatabaseFailure('query', 'Failed to persist idempotency record.');
      }
      return {
        result: freshResult,
        wasCached: false,
        callCount: Number(inserted.rows[0].call_count)
      };
    });
  }

  public async getIdempotencyRecord<T = unknown>(
    engineName: string,
    idempotencyKey: string,
    options?: DurableStateScopeOptions
  ): Promise<DurableIdempotencyRecord<T> | null> {
    return this.runScopedTransaction(options, `durable-idempotency:${engineName}`, async (client, tenantScope) => {
      const result = await client.query<IdempotencyRow>(
        `SELECT engine_name, tenant_scope, idempotency_key, request_hash, result_payload, call_count, status, created_at, updated_at
         FROM control_plane.durable_idempotency_records
         WHERE engine_name = $1 AND tenant_scope = $2 AND idempotency_key = $3`,
        [engineName, tenantScope, idempotencyKey.trim()]
      );
      return result.rows[0] ? mapIdempotencyRow<T>(result.rows[0]) : null;
    });
  }

  public async deleteIdempotencyRecord(
    engineName: string,
    idempotencyKey: string,
    options?: DurableStateScopeOptions
  ): Promise<boolean> {
    return this.runScopedTransaction(options, `durable-idempotency:${engineName}`, async (client, tenantScope) => {
      const result = await client.query(
        `DELETE FROM control_plane.durable_idempotency_records
         WHERE engine_name = $1 AND tenant_scope = $2 AND idempotency_key = $3`,
        [engineName, tenantScope, idempotencyKey.trim()]
      );
      return (result.rowCount ?? 0) > 0;
    });
  }
}
