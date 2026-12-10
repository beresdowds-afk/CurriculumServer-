import { createHmac } from 'node:crypto';
import type { TenantSecurityContext } from '../../src/services/tenantSecurityContext';
import type { DatabaseClient, DatabasePool } from './postgres';
import { inTransaction } from './postgres';

const trustedContext = Symbol('trusted-tenant-context');
const CONTEXT_TTL_SECONDS = 120;

export interface VerifiedTenantPrincipal {
  readonly [trustedContext]: true;
  readonly tenantId: string;
  readonly role: string;
  readonly email?: string;
  readonly userId?: string;
  readonly sessionId?: string;
  readonly applicationInstanceId?: string;
  readonly membershipId?: string;
}

interface DatabaseContext {
  version: 1;
  kind: 'tenant' | 'control_plane' | 'login' | 'invitation';
  tenantId: string;
  actor: string;
  sessionId: string;
  role: string;
  applicationInstanceId?: string;
  issuedAt: number;
  expiresAt: number;
}

function signingSecret(): string {
  const secret = process.env.CONTROL_PLANE_SECRET || '';
  if (secret.length < 32 ||
      secret === 'default_insecure_secret' ||
      secret === 'dev_insecure_fallback_secret_curriculum_server_2026_secure') {
    throw new Error('Secure database authorization context signing is not configured.');
  }
  return secret;
}

function signedContext(context: Omit<DatabaseContext, 'version' | 'issuedAt' | 'expiresAt'>): {
  payload: string;
  signature: string;
} {
  const issuedAt = Math.floor(Date.now() / 1000);
  const payload = JSON.stringify({
    version: 1,
    ...context,
    issuedAt,
    expiresAt: issuedAt + CONTEXT_TTL_SECONDS
  } satisfies DatabaseContext);
  return {
    payload,
    signature: createHmac('sha256', signingSecret()).update(payload).digest('hex')
  };
}

async function setTenantContext(
  client: DatabaseClient,
  context: Omit<DatabaseContext, 'version' | 'issuedAt' | 'expiresAt'>
): Promise<void> {
  const signed = signedContext(context);
  await client.query(
    `SELECT set_config('app.tenant_id', $1, true),
            set_config('app.authorization_context', $2, true),
            set_config('app.authorization_context_signature', $3, true)`,
    [context.tenantId, signed.payload, signed.signature]
  );
}

export function createVerifiedTenantPrincipal(
  verification: { valid: boolean; context?: TenantSecurityContext }
): VerifiedTenantPrincipal {
  if (!verification.valid || !verification.context?.tenantId ||
      typeof verification.context.role !== 'string') {
    throw new Error('A verified tenant security context is required.');
  }
  return Object.freeze({
    [trustedContext]: true as const,
    tenantId: verification.context.tenantId,
    role: verification.context.role,
    email: verification.context.email,
    userId: verification.context.userId,
    sessionId: verification.context.sessionId,
    applicationInstanceId: verification.context.applicationInstanceId,
    membershipId: verification.context.membershipId
  });
}

function assertVerifiedPrincipal(principal: VerifiedTenantPrincipal): void {
  if (!principal || principal[trustedContext] !== true || !principal.tenantId.trim()) {
    throw new Error('A verified tenant security context is required.');
  }
}

export async function withTenantTransaction<T>(
  pool: DatabasePool,
  principal: VerifiedTenantPrincipal,
  operation: (client: DatabaseClient) => Promise<T>
): Promise<T> {
  assertVerifiedPrincipal(principal);
  if (principal.role === 'super_admin') {
    throw new Error('Tenant-scoped operations require a tenant principal.');
  }
  return inTransaction(pool, async client => {
    await setTenantContext(client, {
      kind: 'tenant',
      tenantId: principal.tenantId,
      actor: principal.userId || principal.email || 'authenticated-tenant-user',
      sessionId: principal.sessionId || '',
      role: principal.role,
      ...(principal.applicationInstanceId?.trim()
        ? { applicationInstanceId: principal.applicationInstanceId.trim() }
        : {})
    });
    return operation(client);
  });
}

/**
 * Runs a tenant-scoped transaction bound cryptographically to a verified `applicationInstanceId`.
 * Rejects any attempt to bind an instance ID that conflicts with `principal.applicationInstanceId`.
 */
export async function withTenantInstanceTransaction<T>(
  pool: DatabasePool,
  principal: VerifiedTenantPrincipal,
  verifiedApplicationInstanceId: string,
  operation: (client: DatabaseClient) => Promise<T>
): Promise<T> {
  assertVerifiedPrincipal(principal);
  if (principal.role === 'super_admin') {
    throw new Error('Tenant-scoped operations require a tenant principal.');
  }
  const normalizedInstanceId = verifiedApplicationInstanceId?.trim() || '';
  if (!normalizedInstanceId) {
    throw new Error('A verified applicationInstanceId is required.');
  }
  if (principal.applicationInstanceId?.trim() &&
      principal.applicationInstanceId.trim() !== normalizedInstanceId) {
    throw new Error('CROSS_INSTANCE_ACCESS_FORBIDDEN: Application instance does not match authenticated principal.');
  }
  return inTransaction(pool, async client => {
    await setTenantContext(client, {
      kind: 'tenant',
      tenantId: principal.tenantId,
      actor: principal.userId || principal.email || 'authenticated-tenant-user',
      sessionId: principal.sessionId || '',
      role: principal.role,
      applicationInstanceId: normalizedInstanceId
    });
    return operation(client);
  });
}

export async function withControlPlaneTransaction<T>(
  pool: DatabasePool,
  principal: VerifiedTenantPrincipal,
  operation: (client: DatabaseClient) => Promise<T>
): Promise<T> {
  assertVerifiedPrincipal(principal);
  if (principal.role !== 'super_admin') {
    throw new Error('Privileged control-plane authorization is required.');
  }
  return inTransaction(pool, async client => {
    await setTenantContext(client, {
      kind: 'control_plane',
      tenantId: '',
      actor: principal.userId || principal.email || 'verified-platform-administrator',
      sessionId: principal.sessionId || '',
      role: principal.role
    });
    return operation(client);
  });
}

/**
 * Applies a transaction-local HMAC-signed control-plane authorization context
 * (`set_config(..., true)`) on an active transaction client so internal platform
 * control-plane repositories (CS-SCME, central audit ledger, signing key governance)
 * satisfy PostgreSQL FORCE ROW LEVEL SECURITY under the restricted non-owner
 * `curriculum_runtime` role on Supabase PostgreSQL and Supavisor transaction pooling.
 *
 * Fails closed in production if `CONTROL_PLANE_SECRET` is missing or weak.
 */
export async function applyControlPlaneContextIfConfigured(
  client: DatabaseClient,
  actor = 'platform-control-plane-service'
): Promise<boolean> {
  const secret = process.env.CONTROL_PLANE_SECRET || '';
  const hasSecureSecret =
    secret.length >= 32 &&
    secret !== 'default_insecure_secret' &&
    secret !== 'dev_insecure_fallback_secret_curriculum_server_2026_secure';

  if (!hasSecureSecret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Secure database authorization context signing is not configured.');
    }
    return false;
  }

  await setTenantContext(client, {
    kind: 'control_plane',
    tenantId: '',
    actor,
    sessionId: '',
    role: 'super_admin'
  });
  return true;
}

export async function withTenantLoginTransaction<T>(
  pool: DatabasePool,
  tenantId: string,
  email: string,
  operation: (client: DatabaseClient) => Promise<T>
): Promise<T> {
  return inTransaction(pool, async client => {
    await setTenantContext(client, {
      kind: 'login',
      tenantId,
      actor: email.trim().toLowerCase(),
      sessionId: '',
      role: 'login'
    });
    return operation(client);
  });
}

export async function setInvitationTokenContext(
  client: DatabaseClient,
  tokenHash: Buffer
): Promise<void> {
  const hash = tokenHash.toString('hex');
  const issuedAt = Math.floor(Date.now() / 1000);
  const payload = JSON.stringify({
    version: 1,
    tokenHash: hash,
    issuedAt,
    expiresAt: issuedAt + CONTEXT_TTL_SECONDS
  });
  const signature = createHmac('sha256', signingSecret()).update(payload).digest('hex');
  await client.query(
    `SELECT set_config('app.invitation_context', $1, true),
            set_config('app.invitation_context_signature', $2, true)`,
    [payload, signature]
  );
}

export async function setInvitationTenantContext(
  client: DatabaseClient,
  tenantId: string,
  tokenHash: Buffer
): Promise<void> {
  await setInvitationTokenContext(client, tokenHash);
  await setTenantContext(client, {
    kind: 'invitation',
    tenantId,
    actor: 'invitation-token',
    sessionId: '',
    role: 'invitation'
  });
}
