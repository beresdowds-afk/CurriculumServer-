/**
 * Strict PostgreSQL TLS Configuration & Certificate Verification Builder (DB-01).
 *
 * Security invariants:
 *  - NEVER sets `rejectUnauthorized: false`.
 *  - Always verifies certificate chain, expiration, and server hostname identity
 *    (verify-full semantics via Node.js TLS default `checkServerIdentity`).
 *  - Supports explicitly configured CA certificates via `DATABASE_SSL_CA_CERT`
 *    (inline PEM) or `PGSSLROOTCERT` (file path) and fails closed if missing/malformed.
 *  - Rejects `sslmode=disable` on any remote/non-loopback host or in production
 *    unless explicitly traversing the local encrypted Cloud SQL Auth Proxy loopback
 *    (`CLOUD_SQL_AUTH_PROXY_ACTIVE=1`) or a local disposable test database
 *    (`DATABASE_TEST_DISPOSABLE=1` / `NODE_ENV=test` with `PGSSLMODE=disable`).
 *  - Never includes connection strings, passwords, or private keys in error output.
 */

import { existsSync, readFileSync } from 'node:fs';
import type { ConnectionOptions } from 'node:tls';
import type { ClientConfig } from 'pg';

export interface StrictPostgresTlsOptions {
  readonly connectionString: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly requireExplicitCa?: boolean;
  readonly connectionTimeoutMillis?: number;
}

export class StrictPostgresTlsError extends Error {
  constructor(
    public readonly code:
      | 'MALFORMED_DATABASE_URL'
      | 'INSECURE_TLS_FORBIDDEN'
      | 'MISSING_CA_CERTIFICATE'
      | 'INVALID_CA_CERTIFICATE'
      | 'UNSUPPORTED_SSL_MODE',
    message: string
  ) {
    super(message);
    this.name = 'StrictPostgresTlsError';
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const ALLOWED_SSL_MODES = new Set(['disable', 'require', 'verify-ca', 'verify-full']);

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(normalizeHostname(hostname));
}

export function loadExplicitCaCertificate(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const inlinePem = env.DATABASE_SSL_CA_CERT?.trim();
  if (inlinePem) {
    const normalized = inlinePem.replace(/\\n/g, '\n');
    if (
      !normalized.includes('-----BEGIN CERTIFICATE-----') ||
      !normalized.includes('-----END CERTIFICATE-----')
    ) {
      throw new StrictPostgresTlsError(
        'INVALID_CA_CERTIFICATE',
        'DATABASE_SSL_CA_CERT does not contain a valid PEM certificate block.'
      );
    }
    return normalized;
  }

  const certPath = env.PGSSLROOTCERT?.trim();
  if (certPath) {
    if (!existsSync(certPath)) {
      throw new StrictPostgresTlsError(
        'MISSING_CA_CERTIFICATE',
        'Configured PGSSLROOTCERT certificate file does not exist.'
      );
    }
    const content = readFileSync(certPath, 'utf8');
    if (
      !content.includes('-----BEGIN CERTIFICATE-----') ||
      !content.includes('-----END CERTIFICATE-----')
    ) {
      throw new StrictPostgresTlsError(
        'INVALID_CA_CERTIFICATE',
        'Configured PGSSLROOTCERT file does not contain a valid PEM certificate block.'
      );
    }
    return content;
  }

  return undefined;
}

function parseDatabaseUrlSafe(rawUrl: string): {
  host: string;
  isUnixSocket: boolean;
  urlSslMode: string | null;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new StrictPostgresTlsError('MALFORMED_DATABASE_URL', 'PostgreSQL connection URL is empty.');
  }

  let parsed: URL;
  let emptyHostSocket = false;
  try {
    const emptyHostMatch = trimmed.match(/^(postgres(?:ql)?:\/\/[^/@]+)@(\/[^?]*\?.*)$/i);
    if (emptyHostMatch) {
      emptyHostSocket = true;
      parsed = new URL(`${emptyHostMatch[1]}@unix-socket.invalid${emptyHostMatch[2]}`);
    } else {
      parsed = new URL(trimmed);
    }
  } catch {
    throw new StrictPostgresTlsError(
      'MALFORMED_DATABASE_URL',
      'PostgreSQL connection URL is malformed (value redacted).'
    );
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new StrictPostgresTlsError(
      'MALFORMED_DATABASE_URL',
      'PostgreSQL connection URL must use postgres:// or postgresql:// scheme.'
    );
  }

  const hostParam = parsed.searchParams.get('host')?.trim() ?? '';
  const hostname = emptyHostSocket ? '' : parsed.hostname.trim();
  const effectiveHost = hostname || hostParam;
  if (!effectiveHost) {
    throw new StrictPostgresTlsError(
      'MALFORMED_DATABASE_URL',
      'PostgreSQL connection URL must specify a host or Unix socket path.'
    );
  }

  const urlSslMode = parsed.searchParams.get('sslmode')?.trim().toLowerCase() ?? null;
  return {
    host: effectiveHost,
    isUnixSocket: effectiveHost.startsWith('/'),
    urlSslMode
  };
}

/**
 * Strips any `sslmode` query parameter from the connection string passed to `pg`
 * so `pg-connection-string` cannot override our strict programmatic `ssl` object.
 */
function stripSslModeQueryParam(rawUrl: string): string {
  try {
    const emptyHostMatch = rawUrl.trim().match(/^(postgres(?:ql)?:\/\/[^/@]+)@(\/[^?]*\?.*)$/i);
    if (emptyHostMatch) {
      return rawUrl.trim();
    }
    const u = new URL(rawUrl.trim());
    u.searchParams.delete('sslmode');
    return u.toString();
  } catch {
    return rawUrl.trim();
  }
}

/**
 * Builds a strict fail-closed `pg.ClientConfig` that ALWAYS validates server TLS
 * certificates and hostname identity on every non-socket / non-proxy connection.
 */
export function buildStrictPostgresClientConfig(
  options: StrictPostgresTlsOptions
): ClientConfig {
  const env = options.env ?? process.env;
  const parsed = parseDatabaseUrlSafe(options.connectionString);
  const envSslMode = env.PGSSLMODE?.trim().toLowerCase() || null;

  if (parsed.urlSslMode && !ALLOWED_SSL_MODES.has(parsed.urlSslMode)) {
    throw new StrictPostgresTlsError(
      'UNSUPPORTED_SSL_MODE',
      `Unsupported PostgreSQL sslmode '${parsed.urlSslMode}' in connection URL.`
    );
  }
  if (envSslMode && !ALLOWED_SSL_MODES.has(envSslMode)) {
    throw new StrictPostgresTlsError(
      'UNSUPPORTED_SSL_MODE',
      `Unsupported PGSSLMODE '${envSslMode}'.`
    );
  }
  if (parsed.urlSslMode && envSslMode && parsed.urlSslMode !== envSslMode) {
    throw new StrictPostgresTlsError(
      'UNSUPPORTED_SSL_MODE',
      'Conflicting sslmode values between connection URL and PGSSLMODE.'
    );
  }

  const effectiveSslMode = parsed.urlSslMode ?? envSslMode ?? 'verify-full';
  const connectionTimeoutMillis = options.connectionTimeoutMillis ?? 10_000;

  // Cloud SQL Auth Proxy Unix domain socket (`/cloudsql/...`): TLS is terminated by the proxy.
  if (parsed.isUnixSocket) {
    return {
      connectionString: options.connectionString.trim(),
      ssl: false,
      connectionTimeoutMillis
    };
  }

  // Explicitly disabled TLS is permitted ONLY on loopback for Cloud SQL Auth Proxy or disposable tests.
  if (effectiveSslMode === 'disable') {
    const proxyLoopback =
      env.CLOUD_SQL_AUTH_PROXY_ACTIVE === '1' && isLoopbackHost(parsed.host);
    const disposableLocalTest =
      isLoopbackHost(parsed.host) &&
      env.NODE_ENV !== 'production' &&
      (env.DATABASE_TEST_DISPOSABLE === '1' ||
        (env.NODE_ENV === 'test' && env.TEST_DATABASE_SSLMODE === 'disable'));

    if (!proxyLoopback && !disposableLocalTest) {
      throw new StrictPostgresTlsError(
        'INSECURE_TLS_FORBIDDEN',
        'sslmode=disable is strictly forbidden outside local Cloud SQL Auth Proxy loopback or disposable non-production test databases.'
      );
    }

    return {
      connectionString: stripSslModeQueryParam(options.connectionString),
      ssl: false,
      connectionTimeoutMillis
    };
  }

  const caCert = loadExplicitCaCertificate(env);
  if (options.requireExplicitCa && !caCert) {
    throw new StrictPostgresTlsError(
      'MISSING_CA_CERTIFICATE',
      'Explicit CA certificate (DATABASE_SSL_CA_CERT or PGSSLROOTCERT) is required for this PostgreSQL connection.'
    );
  }

  const sslConfig: ConnectionOptions = {
    rejectUnauthorized: true,
    servername: isLoopbackHost(parsed.host) ? undefined : parsed.host,
    ...(caCert ? { ca: caCert } : {})
  };

  return {
    connectionString: stripSslModeQueryParam(options.connectionString),
    ssl: sslConfig,
    connectionTimeoutMillis
  };
}
