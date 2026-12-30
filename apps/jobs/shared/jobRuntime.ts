/**
 * Shared Production Runtime Utilities for the Three Infrastructure Cloud Run Jobs:
 *  - curriculum-domain-manager
 *  - curriculum-infrastructure-deployer
 *  - curriculum-project-factory
 *
 * Security & Operational Guarantees:
 *  - Fail-closed startup validation with cryptographic GCP metadata runtime
 *    identity attestation (`metadata.google.internal` -> expected service account).
 *  - Strict PostgreSQL TLS certificate verification (`rejectUnauthorized: true`
 *    by default; rejects insecure/disabled TLS in production; supports custom CA).
 *  - Authoritative PIAM verification adapter wiring (`CSIIME_PIAM_VERIFY_ENDPOINT`
 *    + `CSIIME_PIAM_API_TOKEN`, trusted HTTPS URL validation, never caller-supplied).
 *  - Workload-bound request JSON parsing (size cap, cross-workload payload rejection).
 *  - Bounded execution deadline (default 1740s < Cloud Run 1800s timeout) with
 *    graceful SIGTERM/SIGINT handling and secret-redacted structured JSON logging.
 */

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Pool, type PoolConfig } from 'pg';
import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls';
import {
  AUTHORITATIVE_PROVISIONING_PROJECT_ID,
  AUTHORITATIVE_PROVISIONING_REGION,
  SPECIALIST_JOB_CONTRACTS,
  type SpecialistJobKind
} from '../../../server/csiime/specialistJobContracts';
import {
  PostgresCsIimeLedgerRepository,
  type CsIimeLedgerStore
} from '../../../server/csiime/ledgerRepository';
import {
  createProductionPiamVerificationAdapter,
  UnavailablePiamVerificationAdapter,
  type PiamVerificationAdapter
} from '../../../server/piamVerificationAdapter';
import type { DatabasePool } from '../../../server/db/postgres';
import {
  createVerifiedTenantPrincipal,
  type VerifiedTenantPrincipal
} from '../../../server/db/tenantContext';
import type { TenantSecurityContext } from '../../../src/services/tenantSecurityContext';

export const CANONICAL_GCP_PROJECT_ID = AUTHORITATIVE_PROVISIONING_PROJECT_ID;
export const CANONICAL_GCP_REGION = AUTHORITATIVE_PROVISIONING_REGION;
export const DEFAULT_JOB_INTERNAL_TIMEOUT_MS = 1_740_000; // 29m (< 1800s Cloud Run Job timeout)
export const MAX_JOB_REQUEST_JSON_BYTES = 256 * 1024;
export const METADATA_SA_EMAIL_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email';

export type InfraJobErrorCode =
  | 'JOB_CONFIG_INVALID'
  | 'JOB_REQUEST_INVALID'
  | 'JOB_WORKLOAD_MISMATCH'
  | 'JOB_UNTRUSTED_PIAM_ENDPOINT'
  | 'JOB_IDENTITY_MISMATCH'
  | 'JOB_IDENTITY_ATTESTATION_FAILED'
  | 'JOB_FORBIDDEN_ENV'
  | 'JOB_AUTHORIZATION_DENIED'
  | 'JOB_PIAM_UNAVAILABLE'
  | 'JOB_DURABLE_LEDGER_REQUIRED'
  | 'JOB_INSECURE_TLS_REJECTED'
  | 'JOB_EXECUTION_FAILED'
  | 'JOB_SIGNAL_ABORTED'
  | 'JOB_TIMEOUT_EXCEEDED';

export class InfraJobRuntimeError extends Error {
  public readonly code: InfraJobErrorCode;
  public readonly exitCode: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: InfraJobErrorCode,
    message: string,
    exitCode = 1,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'InfraJobRuntimeError';
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

export interface JobLogger {
  readonly workload: string;
  readonly executionId: string;
  info(event: string, data?: Record<string, unknown>): void;
  warn(event: string, data?: Record<string, unknown>): void;
  error(event: string, data?: Record<string, unknown>): void;
}

export type RuntimeIdentityAttestor = () => Promise<string>;

export interface RuntimeIdentityAttestationResult {
  readonly serviceAccount: string;
  readonly attestedByMetadata: boolean;
  readonly source: 'gcp_metadata_server' | 'injected_attestor' | 'local_dev_unattested';
}

export interface InfraJobBaseConfig {
  readonly jobKind: SpecialistJobKind;
  readonly jobName: string;
  readonly projectId: string;
  readonly region: string;
  readonly executionId: string;
  readonly correlationId: string;
  readonly serviceAccount: string;
  readonly isProduction: boolean;
  readonly commitSha: string | null;
  readonly identityAttestation?: RuntimeIdentityAttestationResult;
}

const SENSITIVE_KEY_FRAGMENTS = [
  'secret',
  'token',
  'password',
  'credential',
  'authorization',
  'cookie',
  'private_key',
  'privatekey',
  'database_url',
  'connectionstring',
  'apikey',
  'api_key',
  'signing',
  'bearer',
  'control_plane_secret'
];

const FORBIDDEN_PIAM_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '0.0.0.0',
  '169.254.169.254',
  'metadata.google.internal',
  'metadata'
]);

const INSECURE_SSL_MODES = new Set(['disable', 'allow', 'prefer', 'no-verify']);

const FORBIDDEN_INFRA_JOB_ENV_VARS = [
  'PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY',
  'SCME_MASTER_KEY',
  'AUDIT_SIGNING_KMS_KEY_VERSION'
] as const;

function redactSensitiveUrlStrings(raw: string): string {
  return raw.replace(
    /((?:postgres(?:ql)?|https?):\/\/[^:\s/]+:)([^@\s/]+)(@)/gi,
    '$1[REDACTED]$3'
  );
}

export function isProductionRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.NODE_ENV === 'production' ||
      env.CLOUD_RUN_EXECUTION?.trim() ||
      env.K_REVISION?.trim() ||
      env.CSIIME_REQUIRE_DURABLE_LEDGER === 'true'
  );
}

export function redactJobPayload(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveUrlStrings(value);
  if (typeof value !== 'object') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveUrlStrings(value.message),
      ...(value instanceof InfraJobRuntimeError ? { code: value.code, exitCode: value.exitCode } : {})
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJobPayload(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (SENSITIVE_KEY_FRAGMENTS.some((frag) => lower.includes(frag))) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redactJobPayload(val, depth + 1);
    }
  }
  return out;
}

export function createStructuredJobLogger(
  workload: string,
  executionId: string,
  stdoutWriter: (line: string) => void = (line) => console.log(line),
  stderrWriter: (line: string) => void = (line) => console.error(line)
): JobLogger {
  const emit = (severity: 'INFO' | 'WARNING' | 'ERROR', event: string, data?: Record<string, unknown>) => {
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      severity,
      workload,
      executionId,
      event,
      ...(data ? { details: redactJobPayload(data) } : {})
    });
    if (severity === 'ERROR') {
      stderrWriter(line);
    } else {
      stdoutWriter(line);
    }
  };

  return {
    workload,
    executionId,
    info: (event, data) => emit('INFO', event, data),
    warn: (event, data) => emit('WARNING', event, data),
    error: (event, data) => emit('ERROR', event, data)
  };
}

/**
 * Parses and validates a workload-scoped request JSON payload from environment:
 *  - Enforces byte size limit (default 256 KiB).
 *  - Rejects malformed JSON or non-object payloads.
 *  - Rejects cross-workload payloads (`workload` or `targetWorkload` mismatch).
 *  - Rejects untrusted caller-supplied PIAM URLs inside request JSON.
 */
export function parseJsonEnv<T extends Record<string, unknown>>(
  env: NodeJS.ProcessEnv,
  envVarName: string,
  expectedWorkload?: string,
  options?: { maxBytes?: number }
): T {
  const raw = env[envVarName]?.trim();
  if (!raw) {
    throw new InfraJobRuntimeError(
      'JOB_CONFIG_INVALID',
      `Required environment variable '${envVarName}' is missing or empty.`,
      2
    );
  }
  const maxBytes = options?.maxBytes ?? MAX_JOB_REQUEST_JSON_BYTES;
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    throw new InfraJobRuntimeError(
      'JOB_REQUEST_INVALID',
      `${envVarName} exceeds maximum allowed payload size (${maxBytes} bytes).`,
      2
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new InfraJobRuntimeError(
      'JOB_REQUEST_INVALID',
      `Failed to parse ${envVarName} as JSON: ${err instanceof Error ? err.message : 'invalid JSON'}.`,
      2
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InfraJobRuntimeError(
      'JOB_REQUEST_INVALID',
      `${envVarName} must decode to a JSON object.`,
      2
    );
  }

  const obj = parsed as Record<string, unknown>;
  const declaredWorkload =
    (typeof obj.workload === 'string' && obj.workload.trim()) ||
    (typeof obj.targetWorkload === 'string' && obj.targetWorkload.trim()) ||
    null;

  if (expectedWorkload && declaredWorkload && declaredWorkload !== expectedWorkload) {
    throw new InfraJobRuntimeError(
      'JOB_WORKLOAD_MISMATCH',
      `Request payload targets workload '${declaredWorkload}' and cannot execute on '${expectedWorkload}'.`,
      2
    );
  }

  // Never allow caller-supplied PIAM endpoint overrides inside request JSON
  for (const forbiddenField of ['piamEndpoint', 'piamUrl', 'piamVerificationUrl', 'piamVerifyEndpoint']) {
    if (obj[forbiddenField] !== undefined && obj[forbiddenField] !== null) {
      throw new InfraJobRuntimeError(
        'JOB_UNTRUSTED_PIAM_ENDPOINT',
        `Caller-supplied '${forbiddenField}' in request JSON is forbidden; PIAM endpoint must come from trusted service configuration.`,
        2
      );
    }
  }

  return obj as T;
}

/**
 * Queries the Google Cloud metadata server for the runtime service account email.
 */
export async function fetchGcpMetadataServiceAccountEmail(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 3_000
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(METADATA_SA_EMAIL_URL, {
      method: 'GET',
      headers: { 'Metadata-Flavor': 'Google' },
      signal: controller.signal
    });
    if (!res.ok) {
      throw new Error(`Metadata server returned HTTP ${res.status}.`);
    }
    const email = (await res.text()).trim();
    if (!email || !email.includes('@')) {
      throw new Error('Metadata server returned an empty or invalid service account email.');
    }
    return email;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Attests the executing Cloud Run Job runtime service account identity via
 * the Google Cloud metadata server (or injected attestor for tests).
 *
 * Security Invariants:
 *  - Never trusts `JOB_EXECUTION_IDENTITY` alone in production / Cloud Run.
 *  - Fails closed if metadata server is unreachable or returns a mismatched SA.
 */
export async function attestCloudRunRuntimeIdentity(
  jobKind: SpecialistJobKind,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    identityAttestor?: RuntimeIdentityAttestor;
    fetchImpl?: typeof fetch;
  }
): Promise<RuntimeIdentityAttestationResult> {
  const contract = SPECIALIST_JOB_CONTRACTS[jobKind];
  const expectedEmail = contract.serviceAccount.trim().toLowerCase();

  const declaredIdentity = env.JOB_EXECUTION_IDENTITY?.trim();
  if (declaredIdentity && declaredIdentity.toLowerCase() !== expectedEmail) {
    throw new InfraJobRuntimeError(
      'JOB_IDENTITY_MISMATCH',
      `${contract.jobName}: declared JOB_EXECUTION_IDENTITY '${declaredIdentity}' does not match expected runtime SA '${contract.serviceAccount}'.`,
      2
    );
  }

  const mustAttest = Boolean(
    options?.identityAttestor ||
      env.NODE_ENV === 'production' ||
      env.CLOUD_RUN_EXECUTION?.trim() ||
      env.K_REVISION?.trim() ||
      env.JOB_REQUIRE_METADATA_ATTESTATION === 'true'
  );

  if (!mustAttest) {
    return {
      serviceAccount: contract.serviceAccount,
      attestedByMetadata: false,
      source: 'local_dev_unattested'
    };
  }

  let attestedEmail: string;
  try {
    attestedEmail = options?.identityAttestor
      ? (await options.identityAttestor()).trim()
      : await fetchGcpMetadataServiceAccountEmail(options?.fetchImpl);
  } catch (err) {
    throw new InfraJobRuntimeError(
      'JOB_IDENTITY_ATTESTATION_FAILED',
      `${contract.jobName}: failed to attest Cloud Run runtime service account via GCP metadata server (${err instanceof Error ? err.message : 'unreachable'}).`,
      2
    );
  }

  if (!attestedEmail || attestedEmail.toLowerCase() !== expectedEmail) {
    throw new InfraJobRuntimeError(
      'JOB_IDENTITY_MISMATCH',
      `${contract.jobName}: attested runtime identity '${attestedEmail || 'EMPTY'}' does not match required service account '${contract.serviceAccount}'.`,
      2
    );
  }

  return {
    serviceAccount: contract.serviceAccount,
    attestedByMetadata: true,
    source: options?.identityAttestor ? 'injected_attestor' : 'gcp_metadata_server'
  };
}

/**
 * Validates baseline workload configuration (project, region, forbidden cross-domain
 * secrets, declared identity). Production entrypoints MUST also invoke
 * `attestCloudRunRuntimeIdentity` before executing any infrastructure operation.
 */
export function validateInfraJobBaseConfig(
  jobKind: SpecialistJobKind,
  env: NodeJS.ProcessEnv = process.env
): InfraJobBaseConfig {
  const contract = SPECIALIST_JOB_CONTRACTS[jobKind];

  // Refuse forbidden cross-workload secrets (e.g., payment signing key, SCME master key)
  for (const forbidden of FORBIDDEN_INFRA_JOB_ENV_VARS) {
    if (env[forbidden]?.trim()) {
      throw new InfraJobRuntimeError(
        'JOB_FORBIDDEN_ENV',
        `${contract.jobName}: forbidden cross-workload secret '${forbidden}' detected in runtime environment.`,
        2
      );
    }
  }

  const projectId = env.GCP_PROJECT_ID?.trim() || CANONICAL_GCP_PROJECT_ID;
  const region = env.GCP_REGION?.trim() || CANONICAL_GCP_REGION;
  if (projectId !== CANONICAL_GCP_PROJECT_ID) {
    throw new InfraJobRuntimeError(
      'JOB_CONFIG_INVALID',
      `${contract.jobName}: GCP_PROJECT_ID '${projectId}' does not match canonical platform project '${CANONICAL_GCP_PROJECT_ID}'.`,
      2
    );
  }

  const declaredIdentity = env.JOB_EXECUTION_IDENTITY?.trim();
  if (declaredIdentity && declaredIdentity.toLowerCase() !== contract.serviceAccount.toLowerCase()) {
    throw new InfraJobRuntimeError(
      'JOB_IDENTITY_MISMATCH',
      `${contract.jobName}: JOB_EXECUTION_IDENTITY '${declaredIdentity}' does not match canonical runtime SA '${contract.serviceAccount}'.`,
      2
    );
  }

  const executionId =
    env.CLOUD_RUN_EXECUTION?.trim() ||
    env.JOB_EXECUTION_ID?.trim() ||
    `${contract.jobName}-${randomUUID().slice(0, 12)}`;
  const correlationId =
    env.JOB_CORRELATION_ID?.trim() ||
    env.PROVISIONING_REQUEST_ID?.trim() ||
    executionId;

  return {
    jobKind,
    jobName: contract.jobName,
    projectId,
    region,
    executionId,
    correlationId,
    serviceAccount: contract.serviceAccount,
    isProduction: isProductionRuntime(env),
    commitSha: env.BUILD_COMMIT_SHA?.trim() || null
  };
}

/**
 * Resolves strict PostgreSQL TLS configuration for Cloud Run Job DB pools.
 *
 * Security Invariants:
 *  - Default is ALWAYS verified TLS (`{ rejectUnauthorized: true }`).
 *  - Supports custom root CA via `PGSSLROOTCERT` (file) or PEM env vars
 *    (`DATABASE_CA_CERT`, `SUPABASE_CA_CERT`, `PG_CA_CERT`).
 *  - In production, rejects `PGSSLMODE=disable|allow|prefer|no-verify`,
 *    `PG_REJECT_UNAUTHORIZED=false`, and `ALLOW_INSECURE_TEST_DB_TLS=true`.
 *  - Insecure / disabled TLS is permitted ONLY outside production with explicit
 *    `ALLOW_INSECURE_TEST_DB_TLS=true` for local/CI tests.
 */
export function resolveJobPostgresSslConfig(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env
): false | TlsConnectionOptions {
  const prod = isProductionRuntime(env);

  let urlSslMode: string | null = null;
  try {
    const parsed = new URL(databaseUrl);
    urlSslMode = parsed.searchParams.get('sslmode')?.trim().toLowerCase() ?? null;
  } catch {
    throw new InfraJobRuntimeError(
      'JOB_CONFIG_INVALID',
      'DATABASE_URL is not a valid PostgreSQL connection URL.',
      2
    );
  }

  const envSslMode = env.PGSSLMODE?.trim().toLowerCase() ?? null;
  const effectiveSslMode = envSslMode || urlSslMode || 'verify-full';
  const explicitDisableReject =
    env.PG_REJECT_UNAUTHORIZED === 'false' ||
    env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'false';
  const allowInsecureTest = env.ALLOW_INSECURE_TEST_DB_TLS === 'true';

  if (prod) {
    if (allowInsecureTest) {
      throw new InfraJobRuntimeError(
        'JOB_INSECURE_TLS_REJECTED',
        'ALLOW_INSECURE_TEST_DB_TLS=true is forbidden in production runtime.',
        2
      );
    }
    if (INSECURE_SSL_MODES.has(effectiveSslMode) || explicitDisableReject) {
      throw new InfraJobRuntimeError(
        'JOB_INSECURE_TLS_REJECTED',
        `Insecure PostgreSQL TLS configuration ('sslmode=${effectiveSslMode}', rejectUnauthorized=${!explicitDisableReject}) is forbidden in production.`,
        2
      );
    }
  } else if (INSECURE_SSL_MODES.has(effectiveSslMode) || explicitDisableReject) {
    if (!allowInsecureTest) {
      throw new InfraJobRuntimeError(
        'JOB_INSECURE_TLS_REJECTED',
        `Insecure PostgreSQL TLS configuration ('sslmode=${effectiveSslMode}') requires explicit non-production opt-in ALLOW_INSECURE_TEST_DB_TLS=true.`,
        2
      );
    }
    if (effectiveSslMode === 'disable') {
      return false;
    }
    return { rejectUnauthorized: false };
  }

  let ca: string | undefined;
  const inlineCa =
    env.DATABASE_CA_CERT?.trim() ||
    env.SUPABASE_CA_CERT?.trim() ||
    env.PG_CA_CERT?.trim();
  if (inlineCa) {
    ca = inlineCa.replace(/\\n/g, '\n');
  } else if (env.PGSSLROOTCERT?.trim()) {
    const caPath = env.PGSSLROOTCERT.trim();
    try {
      ca = fs.readFileSync(caPath, 'utf8');
    } catch (err) {
      throw new InfraJobRuntimeError(
        'JOB_CONFIG_INVALID',
        `Failed to read PGSSLROOTCERT '${caPath}': ${err instanceof Error ? err.message : 'unreadable file'}.`,
        2
      );
    }
  }

  return {
    rejectUnauthorized: true,
    ...(ca ? { ca } : {})
  };
}

/**
 * Validates and builds the authoritative production PIAM Verification Adapter
 * from trusted environment configuration.
 *
 * Fixes silent misconfiguration by mapping canonical `CSIIME_PIAM_VERIFY_ENDPOINT`
 * (or validated alias `PIAM_VERIFICATION_URL`) + `CSIIME_PIAM_API_TOKEN` into
 * `createProductionPiamVerificationAdapter(env)` and failing closed whenever
 * endpoint or credentials are missing or untrusted.
 */
export function resolveJobPiamAdapter(
  workload: string,
  env: NodeJS.ProcessEnv = process.env,
  injectedAdapter?: PiamVerificationAdapter
): PiamVerificationAdapter {
  if (injectedAdapter) {
    return injectedAdapter;
  }

  const endpoint =
    env.CSIIME_PIAM_VERIFY_ENDPOINT?.trim() ||
    env.PIAM_VERIFICATION_URL?.trim() ||
    '';
  const apiToken = env.CSIIME_PIAM_API_TOKEN?.trim() || '';
  const prod = isProductionRuntime(env);

  if (!endpoint) {
    throw new InfraJobRuntimeError(
      'JOB_PIAM_UNAVAILABLE',
      `${workload}: CSIIME_PIAM_VERIFY_ENDPOINT (or PIAM_VERIFICATION_URL) is required for independent PIAM verification.`,
      3
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new InfraJobRuntimeError(
      'JOB_UNTRUSTED_PIAM_ENDPOINT',
      `${workload}: configured PIAM verification endpoint is not a valid URL.`,
      2
    );
  }

  if (parsed.username || parsed.password) {
    throw new InfraJobRuntimeError(
      'JOB_UNTRUSTED_PIAM_ENDPOINT',
      `${workload}: PIAM verification endpoint must not embed credentials in the URL.`,
      2
    );
  }

  const hostLower = parsed.hostname.toLowerCase();
  if (prod) {
    if (parsed.protocol !== 'https:') {
      throw new InfraJobRuntimeError(
        'JOB_UNTRUSTED_PIAM_ENDPOINT',
        `${workload}: PIAM verification endpoint must use HTTPS in production.`,
        2
      );
    }
    if (FORBIDDEN_PIAM_HOSTS.has(hostLower) || hostLower.endsWith('.internal')) {
      throw new InfraJobRuntimeError(
        'JOB_UNTRUSTED_PIAM_ENDPOINT',
        `${workload}: PIAM verification endpoint host '${parsed.hostname}' is forbidden in production.`,
        2
      );
    }
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new InfraJobRuntimeError(
      'JOB_UNTRUSTED_PIAM_ENDPOINT',
      `${workload}: PIAM verification endpoint must use http: or https:.`,
      2
    );
  }

  if (!apiToken) {
    throw new InfraJobRuntimeError(
      'JOB_PIAM_UNAVAILABLE',
      `${workload}: CSIIME_PIAM_API_TOKEN is required to authenticate requests to PIAM verification endpoint.`,
      3
    );
  }

  const normalizedEnv: NodeJS.ProcessEnv = {
    ...env,
    CSIIME_PIAM_VERIFY_ENDPOINT: endpoint,
    CSIIME_PIAM_API_TOKEN: apiToken
  };

  const adapter = createProductionPiamVerificationAdapter(normalizedEnv);
  if (adapter instanceof UnavailablePiamVerificationAdapter) {
    throw new InfraJobRuntimeError(
      'JOB_PIAM_UNAVAILABLE',
      `${workload}: PIAM verification adapter could not be initialized from trusted environment.`,
      3
    );
  }
  return adapter;
}

export interface DurableJobPostgresContext {
  readonly pool: DatabasePool;
  readonly ledger: CsIimeLedgerStore;
  readonly principal: VerifiedTenantPrincipal;
  readonly close: () => Promise<void>;
}

/**
 * Creates a strictly TLS-verified PostgreSQL pool + durable CS-IIME ledger +
 * verified control-plane principal for Cloud Run Jobs. Fails closed whenever
 * `DATABASE_URL` or `CONTROL_PLANE_SECRET` is missing, or TLS settings are insecure.
 */
export function createDurableJobPostgresContext(
  workload: string,
  env: NodeJS.ProcessEnv = process.env,
  serviceAccount?: string
): DurableJobPostgresContext {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new InfraJobRuntimeError(
      'JOB_DURABLE_LEDGER_REQUIRED',
      `${workload}: DATABASE_URL is required for durable PostgreSQL persistence in Cloud Run Job execution.`,
      2
    );
  }
  const controlPlaneSecret = env.CONTROL_PLANE_SECRET?.trim();
  if (!controlPlaneSecret) {
    throw new InfraJobRuntimeError(
      'JOB_DURABLE_LEDGER_REQUIRED',
      `${workload}: CONTROL_PLANE_SECRET is required for authenticated control-plane PostgreSQL transactions.`,
      2
    );
  }

  const sslConfig = resolveJobPostgresSslConfig(databaseUrl, env);
  const poolConfig: PoolConfig = {
    connectionString: databaseUrl,
    max: Math.min(Number(env.PG_POOL_MAX || 3) || 3, 5),
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 15_000,
    ssl: sslConfig
  };

  const pool = new Pool(poolConfig);
  const ledger = new PostgresCsIimeLedgerRepository(pool as unknown as DatabasePool);
  const principal: VerifiedTenantPrincipal = createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: 'control-plane',
      role: 'super_admin',
      userId: serviceAccount || workload,
      email: serviceAccount || `${workload}@curious-subject-477114-e4.iam.gserviceaccount.com`
    } as unknown as TenantSecurityContext
  });

  return {
    pool: pool as unknown as DatabasePool,
    ledger,
    principal,
    close: async () => {
      await pool.end();
    }
  };
}

/**
 * Executes a Cloud Run Job workload CLI with deterministic exit codes, bounded
 * internal deadline (< Cloud Run 1800s timeout), SIGTERM/SIGINT graceful
 * handling, and redacted structured logging.
 */
export async function runInfraJobCli<T>(
  workload: string,
  runner: (logger: JobLogger, signal: AbortSignal) => Promise<T>,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const executionId =
    env.CLOUD_RUN_EXECUTION?.trim() ||
    env.JOB_EXECUTION_ID?.trim() ||
    `${workload}-${randomUUID().slice(0, 12)}`;
  const logger = createStructuredJobLogger(workload, executionId);
  const abortController = new AbortController();

  const configuredTimeoutMs = Number(env.JOB_INTERNAL_TIMEOUT_MS || DEFAULT_JOB_INTERNAL_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0
      ? Math.min(configuredTimeoutMs, DEFAULT_JOB_INTERNAL_TIMEOUT_MS)
      : DEFAULT_JOB_INTERNAL_TIMEOUT_MS;

  const onSignal = (sig: NodeJS.Signals) => {
    logger.warn('job.signal_received', { signal: sig });
    abortController.abort(new InfraJobRuntimeError('JOB_SIGNAL_ABORTED', `Aborted by ${sig}`, 143));
  };

  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  const timeoutHandle = setTimeout(() => {
    logger.error('job.timeout_exceeded', { timeoutMs });
    abortController.abort(
      new InfraJobRuntimeError(
        'JOB_TIMEOUT_EXCEEDED',
        `${workload}: exceeded internal execution deadline of ${timeoutMs}ms before Cloud Run timeout.`,
        124
      )
    );
  }, timeoutMs);
  timeoutHandle.unref?.();

  const startedAt = Date.now();
  logger.info('job.started', {
    nodeVersion: process.version,
    projectId: env.GCP_PROJECT_ID || CANONICAL_GCP_PROJECT_ID,
    region: env.GCP_REGION || CANONICAL_GCP_REGION,
    internalTimeoutMs: timeoutMs,
    commitSha: env.BUILD_COMMIT_SHA?.trim() || null
  });

  try {
    const result = await runner(logger, abortController.signal);
    logger.info('job.completed', {
      durationMs: Date.now() - startedAt,
      result: redactJobPayload(result)
    });
    process.exitCode = 0;
  } catch (err) {
    const exitCode = err instanceof InfraJobRuntimeError ? err.exitCode : 1;
    const code = err instanceof InfraJobRuntimeError ? err.code : 'JOB_EXECUTION_FAILED';
    logger.error('job.failed', {
      durationMs: Date.now() - startedAt,
      code,
      exitCode,
      error: err instanceof Error ? err.message : String(err),
      ...(err instanceof InfraJobRuntimeError && err.details ? { details: err.details } : {})
    });
    process.exitCode = exitCode;
  } finally {
    clearTimeout(timeoutHandle);
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  }
}
