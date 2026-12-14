/**
 * Production Fail-Closed Durable Persistence Guard (WP4 Phase 5)
 *
 * Cloud Run containers have ephemeral local filesystems and `.dockerignore`
 * explicitly excludes `data/` from production container images. Local JSON /
 * JSONL writes inside `data/` are therefore non-durable and non-shared across
 * replicas or container replacements.
 *
 * In `NODE_ENV=production`, any production-critical persistence write that only
 * targets local container files MUST fail closed with HTTP 503
 * (`DURABLE_PERSISTENCE_UNAVAILABLE`) instead of silently swallowing disk errors
 * or falsely reporting durable storage.
 */

export class DurablePersistenceUnavailableError extends Error {
  public readonly code = 'DURABLE_PERSISTENCE_UNAVAILABLE' as const;
  public readonly httpStatus = 503 as const;
  public readonly component: string;
  public readonly storagePath: string;

  constructor(component: string, storagePath: string, details?: string) {
    super(
      details ??
        `${component}: Durable persistence is unavailable in production. Local container filesystem path '${storagePath}' is ephemeral and excluded from production container images; a durable PostgreSQL or cloud storage backend is required.`
    );
    this.name = 'DurablePersistenceUnavailableError';
    this.component = component;
    this.storagePath = storagePath;
  }
}

export function isProductionPersistenceMode(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return (env.NODE_ENV || '').trim().toLowerCase() === 'production';
}

export function assertDurablePersistenceAllowed(
  component: string,
  storagePath: string,
  options?: {
    env?: NodeJS.ProcessEnv;
  }
): void {
  if (isProductionPersistenceMode(options?.env)) {
    throw new DurablePersistenceUnavailableError(component, storagePath);
  }
}
