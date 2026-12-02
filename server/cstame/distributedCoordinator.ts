/**
 * CS-TAME Distributed Coordination Layer.
 *
 * Eliminates Cloud Run per-replica quota multiplication and restart counter loss.
 * Supports:
 *  1. `RedisRespCoordinator`: Zero-dependency native TCP/TLS RESP2 client with atomic
 *     Lua scripts for sliding-window rate limits and TTL-protected concurrency leases
 *     (compatible with Google Cloud Memorystore for Redis).
 *  2. `PostgresDistributedCoordinator`: Atomic PostgreSQL coordination backed by
 *     `control_plane.cs_tame_distributed_counters` and `control_plane.cs_tame_concurrency_leases`
 *     using verified control-plane transactions (usable across Cloud Run replicas before
 *     Memorystore VPC peering is provisioned).
 *  3. `SharedInMemoryCoordinator`: Shared-state coordinator for unit/integration tests
 *     and local development (explicitly tagged `memory_dev_only`).
 *  4. `CircuitBreakingCoordinator`: Wraps any distributed coordinator with health probes,
 *     circuit breaker transitions, fail-closed protection for security-critical operations,
 *     and strictly bounded emergency caps (NEVER unlimited fallback) for non-critical ops.
 */

import { randomUUID } from 'node:crypto';
import * as net from 'node:net';
import * as tls from 'node:tls';
import type {
  CsTameCoordinatorBackendKind,
  CsTameCoordinatorHealth
} from '../../packages/shared-types/src/cstame';
import type { DatabasePool } from '../db/postgres';
import {
  createVerifiedTenantPrincipal,
  withControlPlaneTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';

export interface DistributedRateLimitInput {
  readonly key: string;
  readonly limit: number;
  readonly windowMs: number;
  readonly idempotencyKey?: string;
  readonly nowMs?: number;
}

export interface DistributedRateLimitResult {
  readonly allowed: boolean;
  readonly count: number;
  readonly limit: number;
  readonly remaining: number;
  readonly resetAtEpochSeconds: number;
  readonly retryAfterSeconds: number;
  readonly idempotentReplay: boolean;
  readonly backend: CsTameCoordinatorBackendKind;
  readonly degradedMode: boolean;
}

export interface DistributedLeaseAcquireInput {
  readonly key: string;
  readonly maxConcurrency: number;
  readonly ttlMs: number;
  readonly replicaId: string;
  readonly correlationId: string;
  readonly tenantId?: string | null;
  readonly applicationInstanceId?: string | null;
  readonly serviceId: string;
  readonly nowMs?: number;
}

export interface DistributedLeaseAcquireResult {
  readonly acquired: boolean;
  readonly leaseId?: string;
  readonly activeCount: number;
  readonly maxConcurrency: number;
  readonly expiresAtMs?: number;
  readonly backend: CsTameCoordinatorBackendKind;
  readonly degradedMode: boolean;
}

export interface CsTameDistributedCoordinator {
  readonly backendKind: CsTameCoordinatorBackendKind;
  checkAndConsumeRateLimit(input: DistributedRateLimitInput): Promise<DistributedRateLimitResult>;
  acquireConcurrencyLease(input: DistributedLeaseAcquireInput): Promise<DistributedLeaseAcquireResult>;
  releaseConcurrencyLease(key: string, leaseId: string): Promise<boolean>;
  getActiveConcurrency(key: string, nowMs?: number): Promise<number>;
  checkHealth(): Promise<CsTameCoordinatorHealth>;
  reset?(): void;
}

export class CsTameCoordinatorUnavailableError extends Error {
  public readonly code = 'DISTRIBUTED_LIMITER_UNAVAILABLE' as const;
  public readonly httpStatus = 503 as const;

  constructor(message: string) {
    super(message);
    this.name = 'CsTameCoordinatorUnavailableError';
  }
}

// -----------------------------------------------------------------------------
// 1. SharedInMemoryCoordinator (Dev / Multi-Replica Test Harness)
// -----------------------------------------------------------------------------

interface InMemoryWindowBucket {
  timestamps: number[];
  seenIdempotencyKeys: Set<string>;
}

interface InMemoryLease {
  leaseId: string;
  key: string;
  replicaId: string;
  correlationId: string;
  expiresAtMs: number;
}

/**
 * Deterministic shared-state coordinator. Multiple simulated Cloud Run replica
 * instances can share a single `SharedInMemoryCoordinator` instance in tests to
 * validate multi-replica enforcement, atomic lease expiry, and restart recovery.
 */
export class SharedInMemoryCoordinator implements CsTameDistributedCoordinator {
  public readonly backendKind: CsTameCoordinatorBackendKind = 'memory_dev_only';
  private readonly rateBuckets = new Map<string, InMemoryWindowBucket>();
  private readonly leasesByKey = new Map<string, Map<string, InMemoryLease>>();
  private simulatedFailure: Error | null = null;

  simulateOutage(error: Error | null): void {
    this.simulatedFailure = error;
  }

  private assertAvailable(): void {
    if (this.simulatedFailure) {
      throw this.simulatedFailure;
    }
  }

  async checkAndConsumeRateLimit(input: DistributedRateLimitInput): Promise<DistributedRateLimitResult> {
    this.assertAvailable();
    const now = input.nowMs ?? Date.now();
    const windowMs = Math.max(1_000, Math.floor(input.windowMs));
    const limit = Math.max(1, Math.floor(input.limit));
    const cutoff = now - windowMs;

    const bucket = this.rateBuckets.get(input.key) ?? {
      timestamps: [],
      seenIdempotencyKeys: new Set<string>()
    };
    bucket.timestamps = bucket.timestamps.filter(ts => ts > cutoff);
    if (bucket.timestamps.length === 0) {
      bucket.seenIdempotencyKeys.clear();
    }

    if (input.idempotencyKey && bucket.seenIdempotencyKeys.has(input.idempotencyKey)) {
      const oldest = bucket.timestamps[0] ?? now;
      return {
        allowed: true,
        count: bucket.timestamps.length,
        limit,
        remaining: Math.max(0, limit - bucket.timestamps.length),
        resetAtEpochSeconds: Math.ceil((oldest + windowMs) / 1000),
        retryAfterSeconds: 0,
        idempotentReplay: true,
        backend: this.backendKind,
        degradedMode: false
      };
    }

    if (bucket.timestamps.length >= limit) {
      const oldest = bucket.timestamps[0] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      this.rateBuckets.set(input.key, bucket);
      return {
        allowed: false,
        count: bucket.timestamps.length,
        limit,
        remaining: 0,
        resetAtEpochSeconds: Math.ceil((oldest + windowMs) / 1000),
        retryAfterSeconds,
        idempotentReplay: false,
        backend: this.backendKind,
        degradedMode: false
      };
    }

    bucket.timestamps.push(now);
    if (input.idempotencyKey) {
      bucket.seenIdempotencyKeys.add(input.idempotencyKey);
    }
    this.rateBuckets.set(input.key, bucket);
    const oldest = bucket.timestamps[0] ?? now;
    return {
      allowed: true,
      count: bucket.timestamps.length,
      limit,
      remaining: Math.max(0, limit - bucket.timestamps.length),
      resetAtEpochSeconds: Math.ceil((oldest + windowMs) / 1000),
      retryAfterSeconds: 0,
      idempotentReplay: false,
      backend: this.backendKind,
      degradedMode: false
    };
  }

  private pruneExpiredLeases(key: string, now: number): Map<string, InMemoryLease> {
    let map = this.leasesByKey.get(key);
    if (!map) {
      map = new Map<string, InMemoryLease>();
      this.leasesByKey.set(key, map);
      return map;
    }
    for (const [leaseId, lease] of map.entries()) {
      if (lease.expiresAtMs <= now) {
        map.delete(leaseId);
      }
    }
    return map;
  }

  async acquireConcurrencyLease(input: DistributedLeaseAcquireInput): Promise<DistributedLeaseAcquireResult> {
    this.assertAvailable();
    const now = input.nowMs ?? Date.now();
    const maxConcurrency = Math.max(1, Math.floor(input.maxConcurrency));
    const ttlMs = Math.max(1_000, Math.floor(input.ttlMs));
    const active = this.pruneExpiredLeases(input.key, now);

    if (active.size >= maxConcurrency) {
      return {
        acquired: false,
        activeCount: active.size,
        maxConcurrency,
        backend: this.backendKind,
        degradedMode: false
      };
    }

    const leaseId = randomUUID();
    const expiresAtMs = now + ttlMs;
    active.set(leaseId, {
      leaseId,
      key: input.key,
      replicaId: input.replicaId,
      correlationId: input.correlationId,
      expiresAtMs
    });

    return {
      acquired: true,
      leaseId,
      activeCount: active.size,
      maxConcurrency,
      expiresAtMs,
      backend: this.backendKind,
      degradedMode: false
    };
  }

  async releaseConcurrencyLease(key: string, leaseId: string): Promise<boolean> {
    if (this.simulatedFailure) return false;
    const map = this.leasesByKey.get(key);
    if (!map) return false;
    const deleted = map.delete(leaseId);
    if (map.size === 0) {
      this.leasesByKey.delete(key);
    }
    return deleted;
  }

  async getActiveConcurrency(key: string, nowMs = Date.now()): Promise<number> {
    this.assertAvailable();
    return this.pruneExpiredLeases(key, nowMs).size;
  }

  async checkHealth(): Promise<CsTameCoordinatorHealth> {
    const start = Date.now();
    if (this.simulatedFailure) {
      return {
        backend: this.backendKind,
        reachable: false,
        latencyMs: Date.now() - start,
        circuitState: 'open',
        consecutiveFailures: 1,
        lastCheckedAt: new Date().toISOString(),
        error: this.simulatedFailure.message
      };
    }
    return {
      backend: this.backendKind,
      reachable: true,
      latencyMs: Date.now() - start,
      circuitState: 'closed',
      consecutiveFailures: 0,
      lastCheckedAt: new Date().toISOString()
    };
  }

  reset(): void {
    this.rateBuckets.clear();
    this.leasesByKey.clear();
    this.simulatedFailure = null;
  }
}

// -----------------------------------------------------------------------------
// 2. PostgresDistributedCoordinator (Durable Multi-Replica Coordination)
// -----------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createControlPlaneCoordinatorPrincipal(): VerifiedTenantPrincipal {
  const now = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: 'platform-control-plane',
      appId: 'cs-tame-coordinator',
      schoolName: 'CS-TAME Traffic Coordinator',
      subscriptionTier: 'platform',
      status: 'ACTIVE',
      databaseName: '',
      storageNamespace: '',
      issuer: 'CurriculumServer-ControlPlane',
      audience: 'platform-control-plane',
      role: 'super_admin',
      userId: 'cs-tame-runtime',
      email: 'cs-tame@curriculumserver.com.ng',
      issuedAt: now,
      expiresAt: now + 120,
      tokenSignature: '',
      permissions: ['control_plane']
    }
  });
}

export class PostgresDistributedCoordinator implements CsTameDistributedCoordinator {
  public readonly backendKind: CsTameCoordinatorBackendKind = 'postgresql';

  constructor(private readonly pool: DatabasePool) {}

  async checkAndConsumeRateLimit(input: DistributedRateLimitInput): Promise<DistributedRateLimitResult> {
    const now = input.nowMs ?? Date.now();
    const windowMs = Math.max(1_000, Math.floor(input.windowMs));
    const limit = Math.max(1, Math.floor(input.limit));
    const windowStartMs = Math.floor(now / windowMs) * windowMs;
    const windowEndMs = windowStartMs + windowMs;
    const expiresAt = new Date(windowEndMs + windowMs).toISOString();
    const principal = createControlPlaneCoordinatorPrincipal();

    return withControlPlaneTransaction(this.pool, principal, async client => {
      // Lock the bucket key deterministically across concurrent Cloud Run replicas
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`cstame:rl:${input.key}:${windowStartMs}`]);

      const existing = await client.query<{ request_count: number; idempotency_keys: string[] }>(
        `SELECT request_count, idempotency_keys
         FROM control_plane.cs_tame_distributed_counters
         WHERE enforcement_key = $1 AND window_start_ms = $2`,
        [input.key, windowStartMs]
      );

      const currentCount = Number(existing.rows[0]?.request_count ?? 0);
      const seenKeys = Array.isArray(existing.rows[0]?.idempotency_keys)
        ? existing.rows[0].idempotency_keys
        : [];

      if (input.idempotencyKey && seenKeys.includes(input.idempotencyKey)) {
        return {
          allowed: true,
          count: currentCount,
          limit,
          remaining: Math.max(0, limit - currentCount),
          resetAtEpochSeconds: Math.ceil(windowEndMs / 1000),
          retryAfterSeconds: 0,
          idempotentReplay: true,
          backend: this.backendKind,
          degradedMode: false
        };
      }

      if (currentCount >= limit) {
        const retryAfterSeconds = Math.max(1, Math.ceil((windowEndMs - now) / 1000));
        return {
          allowed: false,
          count: currentCount,
          limit,
          remaining: 0,
          resetAtEpochSeconds: Math.ceil(windowEndMs / 1000),
          retryAfterSeconds,
          idempotentReplay: false,
          backend: this.backendKind,
          degradedMode: false
        };
      }

      const nextCount = currentCount + 1;
      const nextKeys = input.idempotencyKey
        ? [...seenKeys.slice(-200), input.idempotencyKey]
        : seenKeys;

      await client.query(
        `INSERT INTO control_plane.cs_tame_distributed_counters
           (enforcement_key, window_start_ms, window_ms, request_count, idempotency_keys, expires_at, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz, now())
         ON CONFLICT (enforcement_key, window_start_ms)
         DO UPDATE SET
           request_count = EXCLUDED.request_count,
           idempotency_keys = EXCLUDED.idempotency_keys,
           expires_at = EXCLUDED.expires_at,
           updated_at = now()`,
        [input.key, windowStartMs, windowMs, nextCount, JSON.stringify(nextKeys), expiresAt]
      );

      return {
        allowed: true,
        count: nextCount,
        limit,
        remaining: Math.max(0, limit - nextCount),
        resetAtEpochSeconds: Math.ceil(windowEndMs / 1000),
        retryAfterSeconds: 0,
        idempotentReplay: false,
        backend: this.backendKind,
        degradedMode: false
      };
    });
  }

  async acquireConcurrencyLease(input: DistributedLeaseAcquireInput): Promise<DistributedLeaseAcquireResult> {
    const now = input.nowMs ?? Date.now();
    const maxConcurrency = Math.max(1, Math.floor(input.maxConcurrency));
    const ttlMs = Math.max(1_000, Math.floor(input.ttlMs));
    const expiresAtMs = now + ttlMs;
    const principal = createControlPlaneCoordinatorPrincipal();

    return withControlPlaneTransaction(this.pool, principal, async client => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`cstame:lease:${input.key}`]);

      // Expire stale leases automatically so crashed replicas never leak slots
      await client.query(
        `UPDATE control_plane.cs_tame_concurrency_leases
         SET released_at = now()
         WHERE enforcement_key = $1 AND released_at IS NULL AND expires_at <= $2::timestamptz`,
        [input.key, new Date(now).toISOString()]
      );

      const countResult = await client.query<{ active_count: string }>(
        `SELECT count(*)::text AS active_count
         FROM control_plane.cs_tame_concurrency_leases
         WHERE enforcement_key = $1 AND released_at IS NULL AND expires_at > $2::timestamptz`,
        [input.key, new Date(now).toISOString()]
      );
      const activeCount = Number(countResult.rows[0]?.active_count ?? 0);

      if (activeCount >= maxConcurrency) {
        return {
          acquired: false,
          activeCount,
          maxConcurrency,
          backend: this.backendKind,
          degradedMode: false
        };
      }

      const leaseId = randomUUID();
      const validTenantUuid = input.tenantId && UUID_RE.test(input.tenantId) ? input.tenantId : null;
      const validInstanceUuid =
        input.applicationInstanceId && UUID_RE.test(input.applicationInstanceId)
          ? input.applicationInstanceId
          : null;

      await client.query(
        `INSERT INTO control_plane.cs_tame_concurrency_leases
           (lease_id, enforcement_key, tenant_id, application_instance_id, service_id, replica_id, correlation_id, acquired_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz)`,
        [
          leaseId,
          input.key,
          validTenantUuid,
          validInstanceUuid,
          input.serviceId,
          input.replicaId,
          input.correlationId,
          new Date(now).toISOString(),
          new Date(expiresAtMs).toISOString()
        ]
      );

      return {
        acquired: true,
        leaseId,
        activeCount: activeCount + 1,
        maxConcurrency,
        expiresAtMs,
        backend: this.backendKind,
        degradedMode: false
      };
    });
  }

  async releaseConcurrencyLease(key: string, leaseId: string): Promise<boolean> {
    if (!UUID_RE.test(leaseId)) return false;
    const principal = createControlPlaneCoordinatorPrincipal();
    const res = await withControlPlaneTransaction(this.pool, principal, client =>
      client.query(
        `UPDATE control_plane.cs_tame_concurrency_leases
         SET released_at = now()
         WHERE lease_id = $1 AND enforcement_key = $2 AND released_at IS NULL`,
        [leaseId, key]
      )
    );
    return (res.rowCount ?? 0) > 0;
  }

  async getActiveConcurrency(key: string, nowMs = Date.now()): Promise<number> {
    const principal = createControlPlaneCoordinatorPrincipal();
    const res = await withControlPlaneTransaction(this.pool, principal, client =>
      client.query<{ active_count: string }>(
        `SELECT count(*)::text AS active_count
         FROM control_plane.cs_tame_concurrency_leases
         WHERE enforcement_key = $1 AND released_at IS NULL AND expires_at > $2::timestamptz`,
        [key, new Date(nowMs).toISOString()]
      )
    );
    return Number(res.rows[0]?.active_count ?? 0);
  }

  async checkHealth(): Promise<CsTameCoordinatorHealth> {
    const start = Date.now();
    try {
      await this.pool.query('SELECT 1');
      return {
        backend: this.backendKind,
        reachable: true,
        latencyMs: Date.now() - start,
        circuitState: 'closed',
        consecutiveFailures: 0,
        lastCheckedAt: new Date().toISOString()
      };
    } catch (err) {
      return {
        backend: this.backendKind,
        reachable: false,
        latencyMs: Date.now() - start,
        circuitState: 'open',
        consecutiveFailures: 1,
        lastCheckedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : 'PostgreSQL coordinator unreachable'
      };
    }
  }
}

// -----------------------------------------------------------------------------
// 3. RedisRespCoordinator (Memorystore for Redis — Zero External Deps)
// -----------------------------------------------------------------------------

const REDIS_SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local idemKey = KEYS[2]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
local idempotency = ARGV[5]

redis.call('ZREMRANGEBYSCORE', key, '-inf', now - windowMs)
if idempotency ~= '' and redis.call('SISMEMBER', idemKey, idempotency) == 1 then
  local cur = redis.call('ZCARD', key)
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestTs = oldest[2] and tonumber(oldest[2]) or now
  return {1, cur, oldestTs, 1}
end
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestTs = oldest[2] and tonumber(oldest[2]) or now
  return {0, count, oldestTs, 0}
end
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, windowMs + 5000)
if idempotency ~= '' then
  redis.call('SADD', idemKey, idempotency)
  redis.call('PEXPIRE', idemKey, windowMs + 5000)
end
local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local oldestTs = oldest[2] and tonumber(oldest[2]) or now
return {1, count + 1, oldestTs, 0}
`;

const REDIS_CONCURRENCY_ACQUIRE_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local ttlMs = tonumber(ARGV[2])
local maxConc = tonumber(ARGV[3])
local leaseId = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
local active = redis.call('ZCARD', key)
if active >= maxConc then
  return {0, active}
end
redis.call('ZADD', key, now + ttlMs, leaseId)
redis.call('PEXPIRE', key, ttlMs + 5000)
return {1, active + 1}
`;

function encodeRespCommand(args: string[]): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const byteLen = Buffer.byteLength(arg, 'utf8');
    parts.push(`$${byteLen}\r\n${arg}\r\n`);
  }
  return Buffer.from(parts.join(''), 'utf8');
}

function parseRespReply(buf: Buffer, offset = 0): { value: unknown; nextOffset: number } | null {
  if (offset >= buf.length) return null;
  const prefix = String.fromCharCode(buf[offset]);
  const lineEnd = buf.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;
  const header = buf.subarray(offset + 1, lineEnd).toString('utf8');

  if (prefix === '+') return { value: header, nextOffset: lineEnd + 2 };
  if (prefix === '-') throw new Error(`Redis error: ${header}`);
  if (prefix === ':') return { value: Number(header), nextOffset: lineEnd + 2 };
  if (prefix === '$') {
    const len = Number(header);
    if (len === -1) return { value: null, nextOffset: lineEnd + 2 };
    const end = lineEnd + 2 + len;
    if (buf.length < end + 2) return null;
    return { value: buf.subarray(lineEnd + 2, end).toString('utf8'), nextOffset: end + 2 };
  }
  if (prefix === '*') {
    const count = Number(header);
    if (count === -1) return { value: null, nextOffset: lineEnd + 2 };
    const items: unknown[] = [];
    let cursor = lineEnd + 2;
    for (let i = 0; i < count; i += 1) {
      const parsed = parseRespReply(buf, cursor);
      if (!parsed) return null;
      items.push(parsed.value);
      cursor = parsed.nextOffset;
    }
    return { value: items, nextOffset: cursor };
  }
  throw new Error(`Unsupported Redis RESP prefix: ${prefix}`);
}

export interface RedisRespCoordinatorOptions {
  readonly url: string;
  readonly timeoutMs?: number;
  readonly keyPrefix?: string;
}

export class RedisRespCoordinator implements CsTameDistributedCoordinator {
  public readonly backendKind: CsTameCoordinatorBackendKind = 'redis';
  private readonly host: string;
  private readonly port: number;
  private readonly useTls: boolean;
  private readonly password?: string;
  private readonly username?: string;
  private readonly timeoutMs: number;
  private readonly keyPrefix: string;

  constructor(options: RedisRespCoordinatorOptions) {
    const parsed = new URL(options.url);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      throw new Error('CSTAME_REDIS_URL must use redis:// or rediss:// protocol.');
    }
    this.host = parsed.hostname;
    this.port = parsed.port ? Number(parsed.port) : 6379;
    this.useTls = parsed.protocol === 'rediss:';
    this.username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
    this.password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
    this.timeoutMs = Math.max(500, Math.min(10_000, options.timeoutMs ?? 2_500));
    this.keyPrefix = options.keyPrefix ?? 'cstame:';
  }

  private async executeCommand(args: string[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const socket: net.Socket = this.useTls
        ? tls.connect({ host: this.host, port: this.port, servername: this.host, rejectUnauthorized: true })
        : net.createConnection({ host: this.host, port: this.port });

      let settled = false;
      let buffer = Buffer.alloc(0);
      let awaitingAuth = Boolean(this.password);

      const finish = (err: Error | null, value?: unknown) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (err) reject(err);
        else resolve(value);
      };

      socket.setTimeout(this.timeoutMs, () => {
        finish(new Error(`Redis coordinator timed out after ${this.timeoutMs}ms.`));
      });
      socket.on('error', err => finish(err));

      socket.on('connect', () => {
        if (this.password) {
          const authCmd = this.username
            ? ['AUTH', this.username, this.password]
            : ['AUTH', this.password];
          socket.write(encodeRespCommand(authCmd));
        } else {
          socket.write(encodeRespCommand(args));
        }
      });

      socket.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        try {
          const parsed = parseRespReply(buffer, 0);
          if (!parsed) return;
          buffer = buffer.subarray(parsed.nextOffset);
          if (awaitingAuth) {
            awaitingAuth = false;
            socket.write(encodeRespCommand(args));
            return;
          }
          finish(null, parsed.value);
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  async checkAndConsumeRateLimit(input: DistributedRateLimitInput): Promise<DistributedRateLimitResult> {
    const now = input.nowMs ?? Date.now();
    const windowMs = Math.max(1_000, Math.floor(input.windowMs));
    const limit = Math.max(1, Math.floor(input.limit));
    const redisKey = `${this.keyPrefix}rl:${input.key}`;
    const idemKey = `${this.keyPrefix}idem:${input.key}`;
    const member = `${now}:${randomUUID()}`;

    const reply = (await this.executeCommand([
      'EVAL',
      REDIS_SLIDING_WINDOW_LUA,
      '2',
      redisKey,
      idemKey,
      String(now),
      String(windowMs),
      String(limit),
      member,
      input.idempotencyKey || ''
    ])) as number[];

    const allowed = Number(reply?.[0]) === 1;
    const count = Number(reply?.[1] ?? 0);
    const oldestTs = Number(reply?.[2] ?? now);
    const idempotentReplay = Number(reply?.[3]) === 1;
    const resetAtEpochSeconds = Math.ceil((oldestTs + windowMs) / 1000);
    const retryAfterSeconds = allowed ? 0 : Math.max(1, Math.ceil((oldestTs + windowMs - now) / 1000));

    return {
      allowed,
      count,
      limit,
      remaining: Math.max(0, limit - count),
      resetAtEpochSeconds,
      retryAfterSeconds,
      idempotentReplay,
      backend: this.backendKind,
      degradedMode: false
    };
  }

  async acquireConcurrencyLease(input: DistributedLeaseAcquireInput): Promise<DistributedLeaseAcquireResult> {
    const now = input.nowMs ?? Date.now();
    const maxConcurrency = Math.max(1, Math.floor(input.maxConcurrency));
    const ttlMs = Math.max(1_000, Math.floor(input.ttlMs));
    const leaseId = randomUUID();
    const redisKey = `${this.keyPrefix}lease:${input.key}`;

    const reply = (await this.executeCommand([
      'EVAL',
      REDIS_CONCURRENCY_ACQUIRE_LUA,
      '1',
      redisKey,
      String(now),
      String(ttlMs),
      String(maxConcurrency),
      leaseId
    ])) as number[];

    const acquired = Number(reply?.[0]) === 1;
    const activeCount = Number(reply?.[1] ?? 0);
    return {
      acquired,
      ...(acquired ? { leaseId, expiresAtMs: now + ttlMs } : {}),
      activeCount,
      maxConcurrency,
      backend: this.backendKind,
      degradedMode: false
    };
  }

  async releaseConcurrencyLease(key: string, leaseId: string): Promise<boolean> {
    const redisKey = `${this.keyPrefix}lease:${key}`;
    const removed = await this.executeCommand(['ZREM', redisKey, leaseId]);
    return Number(removed) > 0;
  }

  async getActiveConcurrency(key: string, nowMs = Date.now()): Promise<number> {
    const redisKey = `${this.keyPrefix}lease:${key}`;
    await this.executeCommand(['ZREMRANGEBYSCORE', redisKey, '-inf', String(nowMs)]);
    const count = await this.executeCommand(['ZCARD', redisKey]);
    return Number(count ?? 0);
  }

  async checkHealth(): Promise<CsTameCoordinatorHealth> {
    const start = Date.now();
    try {
      const pong = await this.executeCommand(['PING']);
      const reachable = String(pong).toUpperCase() === 'PONG';
      return {
        backend: this.backendKind,
        reachable,
        latencyMs: Date.now() - start,
        circuitState: reachable ? 'closed' : 'open',
        consecutiveFailures: reachable ? 0 : 1,
        lastCheckedAt: new Date().toISOString()
      };
    } catch (err) {
      return {
        backend: this.backendKind,
        reachable: false,
        latencyMs: Date.now() - start,
        circuitState: 'open',
        consecutiveFailures: 1,
        lastCheckedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : 'Redis coordinator unreachable'
      };
    }
  }
}

// -----------------------------------------------------------------------------
// 4. CircuitBreakingCoordinator (Fail-Closed Critical + Bounded Emergency Cap)
// -----------------------------------------------------------------------------

export interface CircuitBreakingCoordinatorOptions {
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
  /** Fraction of quota allowed under emergency local degradation for non-critical ops (default 0.25, never unlimited) */
  readonly degradedQuotaFactor?: number;
}

export class CircuitBreakingCoordinator implements CsTameDistributedCoordinator {
  public readonly backendKind: CsTameCoordinatorBackendKind;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly degradedQuotaFactor: number;
  private readonly emergencyLocal = new SharedInMemoryCoordinator();
  private state: 'closed' | 'open' | 'half_open' = 'closed';
  private consecutiveFailures = 0;
  private openedAtMs = 0;
  private lastError?: string;

  constructor(
    private readonly primary: CsTameDistributedCoordinator,
    options: CircuitBreakingCoordinatorOptions = {}
  ) {
    this.backendKind = primary.backendKind;
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.cooldownMs = Math.max(1_000, options.cooldownMs ?? 15_000);
    this.degradedQuotaFactor = Math.min(0.5, Math.max(0.05, options.degradedQuotaFactor ?? 0.25));
  }

  private isOpen(now: number): boolean {
    if (this.state === 'open') {
      if (now - this.openedAtMs >= this.cooldownMs) {
        this.state = 'half_open';
        return false;
      }
      return true;
    }
    return false;
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.state = 'closed';
    this.lastError = undefined;
  }

  private recordFailure(err: unknown, now: number): void {
    this.consecutiveFailures += 1;
    this.lastError = err instanceof Error ? err.message : String(err);
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'open';
      this.openedAtMs = now;
    }
  }

  async checkAndConsumeRateLimitWithPolicy(
    input: DistributedRateLimitInput,
    failClosed: boolean
  ): Promise<DistributedRateLimitResult> {
    const now = input.nowMs ?? Date.now();
    if (!this.isOpen(now)) {
      try {
        const res = await this.primary.checkAndConsumeRateLimit(input);
        this.recordSuccess();
        return res;
      } catch (err) {
        this.recordFailure(err, now);
      }
    }

    if (failClosed) {
      throw new CsTameCoordinatorUnavailableError(
        `Distributed traffic coordinator (${this.backendKind}) is unavailable; failing closed for protected operation.`
      );
    }

    // Never fall back to unlimited traffic: enforce strict reduced local emergency cap.
    const reducedLimit = Math.max(1, Math.floor(input.limit * this.degradedQuotaFactor));
    const degraded = await this.emergencyLocal.checkAndConsumeRateLimit({
      ...input,
      limit: reducedLimit
    });
    return {
      ...degraded,
      backend: this.backendKind,
      degradedMode: true
    };
  }

  async checkAndConsumeRateLimit(input: DistributedRateLimitInput): Promise<DistributedRateLimitResult> {
    return this.checkAndConsumeRateLimitWithPolicy(input, false);
  }

  async acquireConcurrencyLeaseWithPolicy(
    input: DistributedLeaseAcquireInput,
    failClosed: boolean
  ): Promise<DistributedLeaseAcquireResult> {
    const now = input.nowMs ?? Date.now();
    if (!this.isOpen(now)) {
      try {
        const res = await this.primary.acquireConcurrencyLease(input);
        this.recordSuccess();
        return res;
      } catch (err) {
        this.recordFailure(err, now);
      }
    }

    if (failClosed) {
      throw new CsTameCoordinatorUnavailableError(
        `Distributed concurrency coordinator (${this.backendKind}) is unavailable; failing closed for protected operation.`
      );
    }

    const reducedConcurrency = Math.max(1, Math.floor(input.maxConcurrency * this.degradedQuotaFactor));
    const degraded = await this.emergencyLocal.acquireConcurrencyLease({
      ...input,
      maxConcurrency: reducedConcurrency
    });
    return {
      ...degraded,
      backend: this.backendKind,
      degradedMode: true
    };
  }

  async acquireConcurrencyLease(input: DistributedLeaseAcquireInput): Promise<DistributedLeaseAcquireResult> {
    return this.acquireConcurrencyLeaseWithPolicy(input, false);
  }

  async releaseConcurrencyLease(key: string, leaseId: string): Promise<boolean> {
    const releasedLocal = await this.emergencyLocal.releaseConcurrencyLease(key, leaseId);
    try {
      const releasedPrimary = await this.primary.releaseConcurrencyLease(key, leaseId);
      return releasedPrimary || releasedLocal;
    } catch {
      return releasedLocal;
    }
  }

  async getActiveConcurrency(key: string, nowMs = Date.now()): Promise<number> {
    if (!this.isOpen(nowMs)) {
      try {
        const count = await this.primary.getActiveConcurrency(key, nowMs);
        this.recordSuccess();
        return count;
      } catch (err) {
        this.recordFailure(err, nowMs);
      }
    }
    return this.emergencyLocal.getActiveConcurrency(key, nowMs);
  }

  async checkHealth(): Promise<CsTameCoordinatorHealth> {
    const health = await this.primary.checkHealth();
    return {
      ...health,
      circuitState: health.reachable ? this.state : 'open',
      consecutiveFailures: Math.max(this.consecutiveFailures, health.consecutiveFailures),
      ...(this.lastError && !health.error ? { error: this.lastError } : {})
    };
  }

  reset(): void {
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.openedAtMs = 0;
    this.lastError = undefined;
    this.emergencyLocal.reset();
    this.primary.reset?.();
  }
}

/**
 * Resolves the appropriate distributed coordinator from environment and DB availability:
 * - `CSTAME_REDIS_URL` -> `RedisRespCoordinator` (Memorystore for Redis)
 * - `pool` configured -> `PostgresDistributedCoordinator`
 * - Otherwise (dev/test) -> `SharedInMemoryCoordinator`
 * Always wrapped in `CircuitBreakingCoordinator`.
 */
export function createCsTameCoordinator(options: {
  pool?: DatabasePool;
  env?: NodeJS.ProcessEnv;
  overrideCoordinator?: CsTameDistributedCoordinator;
} = {}): CircuitBreakingCoordinator {
  if (options.overrideCoordinator) {
    return options.overrideCoordinator instanceof CircuitBreakingCoordinator
      ? options.overrideCoordinator
      : new CircuitBreakingCoordinator(options.overrideCoordinator);
  }
  const env = options.env ?? process.env;
  const redisUrl = (env.CSTAME_REDIS_URL || '').trim();
  const requestedBackend = (env.CSTAME_COORDINATOR_BACKEND || '').trim().toLowerCase();

  if (redisUrl && (requestedBackend === '' || requestedBackend === 'redis')) {
    return new CircuitBreakingCoordinator(new RedisRespCoordinator({ url: redisUrl }));
  }
  if (options.pool && (requestedBackend === '' || requestedBackend === 'postgresql')) {
    return new CircuitBreakingCoordinator(new PostgresDistributedCoordinator(options.pool));
  }
  return new CircuitBreakingCoordinator(new SharedInMemoryCoordinator());
}
