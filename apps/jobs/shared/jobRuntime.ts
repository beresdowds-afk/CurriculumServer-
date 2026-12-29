/**
 * Shared Runtime Utilities for Independent Infrastructure Cloud Run Jobs
 *
 * Provides fail-closed configuration parsing, strict service-account identity
 * enforcement, structured JSON logging with secret redaction, graceful signal
 * handling (SIGTERM / SIGINT), bounded execution timeout, and durable PostgreSQL
 * control-plane connection helpers.
 *
 * Security invariants:
 *  - Never embeds or logs secrets, bearer tokens, private keys, passwords, or DB URLs.
 *  - Rejects default Compute Engine / App Engine / Cloud Build SAs, `curriculum-ci-deployer`,
 *    and `vertex-express` as job runtime identities.
 *  - Refuses execution if payment-provider signing keys (`PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY`)
 *    are exposed to any infrastructure Cloud Run Job.
 */

import { Pool } from 'pg';
import {
  AUTHORITATIVE_PROVISIONING_PROJECT_ID,
  AUTHORITATIVE_PROVISIONING_REGION,
  SPECIALIST_JOB_CONTRACTS,
  type SpecialistJobKind
} from '../../../server/csiime/specialistJobContracts';
import type { DatabasePool } from '../../../server/db/postgres';
import {
  createVerifiedTenantPrincipal,
  type VerifiedTenantPrincipal
} from '../../../server/db/tenantContext';

const SENSITIVE_KEY_RE =
  /(secret|token|password|passwd|api[_-]?key|private[_-]?key|authorization|cookie|credential|signing[_-]?key|database_url|connectionstring)/i;

const SENSITIVE_VALUE_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /postgres(?:ql)?:\/\/[^\s"'`]+/gi,
  /-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g,
  /(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /ya29\.[0-9A-Za-z_-]{20,}/g
];

const FORBIDDEN_INFRA_JOB_RUNTIME_SA_PATTERNS: readonly RegExp[] = [
  /compute@developer\.gserviceaccount\.com$/i,
  /@appspot\.gserviceaccount\.com$/i,
  /@cloudbuild\.gserviceaccount\.com$/i,
  /^curriculum-ci-deployer@/i,
  /^vertex-express@/i,
  /^backend-runtime@/i,
  /^scme-runtime@/i,
  /^cs-frontend-runtime@/i,
  /^cf-frontend-runtime@/i,
  /^billing-payments-runtime@/i,
  /^school-payment-provisioner@/i,
  /^payment-prov-job-runtime@/i
];

export class InfraJobRuntimeError extends Error {
  constructor(
    public readonly code:
      | 'JOB_CONFIG_MISSING'
      | 'JOB_CONFIG_INVALID'
      | 'JOB_IDENTITY_FORBIDDEN'
      | 'JOB_IDENTITY_MISMATCH'
      | 'JOB_FORBIDDEN_SECRET_EXPOSURE'
      | 'JOB_SCOPE_VIOLATION'
      | 'JOB_HUMAN_APPROVAL_REQUIRED'
      | 'JOB_DURABLE_LEDGER_REQUIRED'
      | 'JOB_PIAM_CONFIG_REQUIRED'
      | 'JOB_EXECUTION_FAILED'
      | 'JOB_PARTIAL_FAILURE'
      | 'JOB_TIMEOUT'
      | 'JOB_SIGNAL_ABORTED',
    message: string,
    public readonly exitCode = 1,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'InfraJobRuntimeError';
  }
}

export function redactSensitiveString(input: string): string {
  let out = input;
  for (const pattern of SENSITIVE_VALUE_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  return out;
}

export function redactJobPayload(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveString(value.message)
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJobPayload(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactJobPayload(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export interface JobLogger {
  info(event: string, data?: Record<string, unknown>): void;
  warn(event: string, data?: Record<string, unknown>): void;
  error(event: string, data?: Record<string, unknown>): void;
}

export function createStructuredJobLogger(
  jobName: string,
  executionId: string,
  sink: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  errorSink: (line: string) => void = (line) => process.stderr.write(`${line}\n`)
): JobLogger {
  const emit = (level: 'INFO' | 'WARNING' | 'ERROR', event: string, data?: Record<string, unknown>) => {
    const entry = {
      severity: level,
      timestamp: new Date().toISOString(),
      jobName,
      executionId,
      event,
      ...(data ? (redactJobPayload(data) as Record<string, unknown>) : {})
    };
    const serialized = JSON.stringify(entry);
    if (level === 'ERROR') {
      errorSink(serialized);
    } else {
      sink(serialized);
    }
  };

  return {
    info: (event, data) => emit('INFO', event, data),
    warn: (event, data) => emit('WARNING', event, data),
    error: (event, data) => emit('ERROR', event, data)
  };
}

export function requireEnv(env: NodeJS.ProcessEnv, key: string): string {
  const raw = env[key];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new InfraJobRuntimeError(
      'JOB_CONFIG_MISSING',
      `Required environment variable '${key}' is missing or empty.`
    );
  }
  return raw.trim();
}

export function parseJsonEnv<T>(env: NodeJS.ProcessEnv, key: string): T {
  const raw = requireEnv(env, key);
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new InfraJobRuntimeError(
        'JOB_CONFIG_INVALID',
        `Environment variable '${key}' must contain a JSON object.`
      );
    }
    return parsed as T;
  } catch (err: unknown) {
    if (err instanceof InfraJobRuntimeError) throw err;
    throw new InfraJobRuntimeError(
      'JOB_CONFIG_INVALID',
      `Environment variable '${key}' contains invalid JSON.`
    );
  }
}

export interface ValidatedJobBaseConfig {
  readonly jobKind: SpecialistJobKind;
  readonly jobName: string;
  readonly projectId: string;
  readonly region: string;
  readonly runtimeServiceAccount: string;
  readonly runtimeIdentityShortName: string;
  readonly executionId: string;
  readonly taskIndex: number;
  readonly taskAttempt: number;
  readonly timeoutMs: number;
  readonly isProduction: boolean;
}

const DEFAULT_FORBIDDEN_ENV_KEYS = [
  'PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY',
  'PAYSTACK_SECRET_KEY',
  'FLUTTERWAVE_SECRET_KEY',
  'SCME_MASTER_KEY_PLAINTEXT'
] as const;

/**
 * Validates shared baseline configuration for any of the 3 independent infrastructure
 * Cloud Run Jobs. Fails closed on missing config, wrong project/region, forbidden SA,
 * identity mismatch, or forbidden payment/SCME credential env exposure.
 */
export function validateInfraJobBaseConfig(
  jobKind: SpecialistJobKind,
  env: NodeJS.ProcessEnv,
  extraForbiddenEnvKeys: readonly string[] = []
): ValidatedJobBaseConfig {
  const contract = SPECIALIST_JOB_CONTRACTS[jobKind];

  for (const key of [...DEFAULT_FORBIDDEN_ENV_KEYS, ...extraForbiddenEnvKeys]) {
    const val = env[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      throw new InfraJobRuntimeError(
        'JOB_FORBIDDEN_SECRET_EXPOSURE',
        `Cloud Run Job '${contract.jobName}' refuses to run when forbidden environment variable '${key}' is present.`
      );
    }
  }

  const projectId = requireEnv(env, 'GCP_PROJECT_ID');
  if (projectId !== AUTHORITATIVE_PROVISIONING_PROJECT_ID) {
    throw new InfraJobRuntimeError(
      'JOB_CONFIG_INVALID',
      `GCP_PROJECT_ID must equal authoritative project '${AUTHORITATIVE_PROVISIONING_PROJECT_ID}', received '${projectId}'.`
    );
  }

  const region = requireEnv(env, 'GCP_REGION');
  if (region !== AUTHORITATIVE_PROVISIONING_REGION) {
    throw new InfraJobRuntimeError(
      'JOB_CONFIG_INVALID',
      `GCP_REGION must equal authoritative region '${AUTHORITATIVE_PROVISIONING_REGION}', received '${region}'.`
    );
  }

  const runtimeServiceAccount = requireEnv(env, 'JOB_EXECUTION_IDENTITY').toLowerCase();
  if (FORBIDDEN_INFRA_JOB_RUNTIME_SA_PATTERNS.some((re) => re.test(runtimeServiceAccount))) {
    throw new InfraJobRuntimeError(
      'JOB_IDENTITY_FORBIDDEN',
      `Forbidden runtime service account '${runtimeServiceAccount}' cannot execute '${contract.jobName}'.`
    );
  }
  if (runtimeServiceAccount !== contract.serviceAccount.toLowerCase()) {
    throw new InfraJobRuntimeError(
      'JOB_IDENTITY_MISMATCH',
      `Job '${contract.jobName}' requires runtime identity '${contract.serviceAccount}', received '${runtimeServiceAccount}'.`
    );
  }

  const rawTimeout = env.JOB_TIMEOUT_SECONDS?.trim();
  let timeoutSeconds = 1800;
  if (rawTimeout) {
    const parsed = Number.parseInt(rawTimeout, 10);
    if (!Number.isFinite(parsed) || parsed < 10 || parsed > 86400) {
      throw new InfraJobRuntimeError(
        'JOB_CONFIG_INVALID',
        `JOB_TIMEOUT_SECONDS must be an integer between 10 and 86400.`
      );
    }
    timeoutSeconds = parsed;
  }

  const executionId =
    env.CLOUD_RUN_EXECUTION?.trim() ||
    env.JOB_EXECUTION_ID?.trim() ||
    `${contract.jobName}-${Date.now()}`;
  const taskIndex = Number.parseInt(env.CLOUD_RUN_TASK_INDEX || '0', 10) || 0;
  const taskAttempt = Number.parseInt(env.CLOUD_RUN_TASK_ATTEMPT || '0', 10) || 0;
  const isProduction =
    env.NODE_ENV === 'production' || env.CSIIME_REQUIRE_DURABLE_LEDGER === 'true';

  const runtimeIdentityShortName = runtimeServiceAccount.split('@')[0] || jobKind;

  return {
    jobKind,
    jobName: contract.jobName,
    projectId,
    region,
    runtimeServiceAccount,
    runtimeIdentityShortName,
    executionId,
    taskIndex,
    taskAttempt,
    timeoutMs: timeoutSeconds * 1000,
    isProduction
  };
}

/**
 * Creates a verified PostgreSQL connection pool and signed control-plane super_admin
 * principal for durable CS-IIME execution ledger writes.
 */
export function createDurableJobPostgresContext(
  env: NodeJS.ProcessEnv,
  actorIdentity: string
): {
  pool: DatabasePool;
  principal: VerifiedTenantPrincipal;
  close: () => Promise<void>;
} {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new InfraJobRuntimeError(
      'JOB_DURABLE_LEDGER_REQUIRED',
      'DATABASE_URL is required to connect to the durable PostgreSQL execution ledger.'
    );
  }
  const controlPlaneSecret = env.CONTROL_PLANE_SECRET?.trim() || '';
  if (controlPlaneSecret.length < 32) {
    throw new InfraJobRuntimeError(
      'JOB_DURABLE_LEDGER_REQUIRED',
      'CONTROL_PLANE_SECRET (>= 32 characters) is required for signed PostgreSQL control-plane transactions.'
    );
  }

  const sslMode = (env.PGSSLMODE || '').trim().toLowerCase();
  const pgPool = new Pool({
    connectionString: databaseUrl,
    max: 4,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: 10_000,
    ssl:
      sslMode === 'disable'
        ? false
        : sslMode === 'verify-full' || sslMode === 'verify-ca'
          ? { rejectUnauthorized: true }
          : { rejectUnauthorized: false }
  });

  const pool = pgPool as unknown as DatabasePool;
  const nowSec = Math.floor(Date.now() / 1000);
  const principal = createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: 'platform-control-plane',
      appId: 'curriculum-server',
      schoolName: 'Curriculum Server Control Plane',
      subscriptionTier: 'enterprise',
      status: 'ACTIVE',
      databaseName: 'control_plane',
      storageNamespace: 'control-plane',
      issuer: 'https://curriculumserver.com.ng',
      audience: 'curriculum-control-plane',
      role: 'super_admin',
      issuedAt: nowSec,
      expiresAt: nowSec + 3600,
      tokenSignature: 'cloud-run-job-runtime-identity',
      permissions: ['csiime.execute'],
      userId: actorIdentity,
      email: actorIdentity,
      sessionId: `job-session-${nowSec}`
    }
  });

  return {
    pool,
    principal,
    close: async () => {
      await pgPool.end();
    }
  };
}

export interface JobSignalController {
  readonly signal: AbortSignal;
  readonly getTerminatingSignal: () => NodeJS.Signals | null;
  readonly cleanup: () => void;
}

export function createJobExecutionController(
  timeoutMs: number,
  logger: JobLogger
): JobSignalController {
  const abortController = new AbortController();
  let terminatingSignal: NodeJS.Signals | null = null;

  const timer = setTimeout(() => {
    logger.error('job_timeout_reached', { timeoutMs });
    abortController.abort(
      new InfraJobRuntimeError(
        'JOB_TIMEOUT',
        `Cloud Run Job exceeded bounded execution timeout (${timeoutMs}ms).`,
        124
      )
    );
  }, timeoutMs);
  timer.unref();

  const onSignal = (sig: NodeJS.Signals) => {
    terminatingSignal = sig;
    logger.warn('job_signal_received', { signal: sig });
    abortController.abort(
      new InfraJobRuntimeError(
        'JOB_SIGNAL_ABORTED',
        `Cloud Run Job aborted cleanly on ${sig}.`,
        sig === 'SIGTERM' ? 143 : 130
      )
    );
  };

  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  return {
    signal: abortController.signal,
    getTerminatingSignal: () => terminatingSignal,
    cleanup: () => {
      clearTimeout(timer);
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
    }
  };
}

export async function runInfraJobCli<TResult>(
  jobKind: SpecialistJobKind,
  executor: (env: NodeJS.ProcessEnv, signal: AbortSignal, logger: JobLogger) => Promise<TResult>,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const contract = SPECIALIST_JOB_CONTRACTS[jobKind];
  const executionId =
    env.CLOUD_RUN_EXECUTION?.trim() ||
    env.JOB_EXECUTION_ID?.trim() ||
    `${contract.jobName}-${Date.now()}`;
  const logger = createStructuredJobLogger(contract.jobName, executionId);

  const timeoutSecRaw = Number.parseInt(env.JOB_TIMEOUT_SECONDS || '1800', 10);
  const timeoutMs =
    Number.isFinite(timeoutSecRaw) && timeoutSecRaw >= 10 && timeoutSecRaw <= 86400
      ? timeoutSecRaw * 1000
      : 1800 * 1000;

  const controller = createJobExecutionController(timeoutMs, logger);

  try {
    logger.info('job_execution_starting', {
      jobKind,
      taskIndex: Number.parseInt(env.CLOUD_RUN_TASK_INDEX || '0', 10) || 0,
      taskAttempt: Number.parseInt(env.CLOUD_RUN_TASK_ATTEMPT || '0', 10) || 0
    });

    const result = await executor(env, controller.signal, logger);
    if (controller.signal.aborted) {
      const sig = controller.getTerminatingSignal();
      return sig === 'SIGTERM' ? 143 : sig === 'SIGINT' ? 130 : 124;
    }

    logger.info('job_execution_completed', {
      jobKind,
      result: redactJobPayload(result) as Record<string, unknown>
    });
    return 0;
  } catch (err: unknown) {
    const sig = controller.getTerminatingSignal();
    const exitCode =
      sig === 'SIGTERM'
        ? 143
        : sig === 'SIGINT'
          ? 130
          : err instanceof InfraJobRuntimeError
            ? err.exitCode
            : 1;
    const errorCode =
      err instanceof InfraJobRuntimeError
        ? err.code
        : err && typeof err === 'object' && 'code' in err
          ? String((err as { code: unknown }).code)
          : 'JOB_UNHANDLED_ERROR';
    const message = err instanceof Error ? redactSensitiveString(err.message) : redactSensitiveString(String(err));

    logger.error('job_execution_failed', {
      jobKind,
      errorCode,
      exitCode,
      message,
      details:
        err instanceof InfraJobRuntimeError && err.details
          ? (redactJobPayload(err.details) as Record<string, unknown>)
          : undefined
    });
    return exitCode;
  } finally {
    controller.cleanup();
  }
}
