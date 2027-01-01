/**
 * Trusted Server-Side Google OIDC Authentication Middleware &
 * Concrete Google Cloud Tasks REST v2 Adapter for NERDC Production Execution.
 *
 * Security invariants:
 * - Reuses the repository's authoritative `verifyGoogleServiceIdentityToken`
 *   (RS256 JWKS verification against Google oauth2/v3/certs, issuer check,
 *   email_verified === true, exact aud match, exp/iat/nbf checks).
 * - NEVER trusts client-supplied caller identity headers or request body fields.
 * - Fails closed (503) if OIDC audience or Cloud Tasks dispatch is not configured.
 * - Handles Google Cloud Tasks HTTP 409 ALREADY_EXISTS cleanly as idempotent deduplication.
 */

import { createHash } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { GoogleAuth } from 'google-auth-library';
import {
  verifyGoogleServiceIdentityToken,
  type GoogleServiceIdentity,
} from '../../authorization/googleServiceIdentity';

export interface VerifiedNerdcOidcPrincipal {
  readonly role: 'scheduler' | 'worker';
  readonly email: string;
  readonly subject: string;
  readonly audience: string;
  readonly verifiedAt: string;
}

export type NerdcOidcRequest = Request & {
  nerdcVerifiedOidcPrincipal?: VerifiedNerdcOidcPrincipal;
  correlationId?: string;
};

export interface NerdcOidcAuthMiddlewareOptions {
  readonly role: 'scheduler' | 'worker';
  readonly expectedServiceAccountEmail: string;
  readonly getExpectedAudience: (req: Request) => string | undefined;
  readonly verifyServiceToken?: (
    token: string,
    expectedAudience: string,
  ) => Promise<GoogleServiceIdentity | undefined>;
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+([^\s]+)$/i);
  return match?.[1]?.trim() || null;
}

/**
 * Resolves the authoritative expected OIDC audience for NERDC internal endpoints.
 * Prefers explicit `NERDC_OIDC_AUDIENCE`, then `NERDC_CLOUD_RUN_BASE_URL` or
 * `CLOUD_RUN_SERVICE_URL`. Never falls back to untrusted `Host` headers.
 */
export function resolveConfiguredNerdcOidcAudience(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw =
    env.NERDC_OIDC_AUDIENCE ||
    env.NERDC_CLOUD_RUN_BASE_URL ||
    env.CLOUD_RUN_SERVICE_URL ||
    env.INTERNAL_SERVICE_OIDC_AUDIENCE;
  const trimmed = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Express middleware verifying a Google-issued OIDC ID token for either
 * Cloud Scheduler (`nerdc-scheduler-invoker@...`) or Cloud Tasks Worker
 * (`nerdc-acquisition-worker@...`).
 */
export function createNerdcOidcAuthMiddleware(
  options: NerdcOidcAuthMiddlewareOptions,
): RequestHandler {
  const verifyToken = options.verifyServiceToken ?? verifyGoogleServiceIdentityToken;
  const expectedEmail = options.expectedServiceAccountEmail.trim().toLowerCase();

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const expectedAudience = options.getExpectedAudience(req)?.trim().replace(/\/+$/, '');
    if (!expectedAudience) {
      res.status(503).json({
        success: false,
        code: 'NERDC_OIDC_AUDIENCE_NOT_CONFIGURED',
        error: 'NERDC internal OIDC audience is not configured; failing closed.',
      });
      return;
    }

    const bearerToken = extractBearerToken(req);
    if (!bearerToken) {
      res.status(401).json({
        success: false,
        code: 'NERDC_OIDC_TOKEN_MISSING',
        error: 'Missing Authorization Bearer Google OIDC identity token.',
      });
      return;
    }

    let identity: GoogleServiceIdentity | undefined;
    try {
      identity = await verifyToken(bearerToken, expectedAudience);
    } catch {
      res.status(503).json({
        success: false,
        code: 'NERDC_OIDC_VERIFICATION_UNAVAILABLE',
        error: 'Unable to verify Google OIDC identity token.',
      });
      return;
    }

    if (!identity) {
      res.status(401).json({
        success: false,
        code: 'NERDC_OIDC_TOKEN_INVALID',
        error: 'Google OIDC identity token failed cryptographic, issuer, expiry, or audience verification.',
      });
      return;
    }

    if (identity.email.trim().toLowerCase() !== expectedEmail) {
      res.status(403).json({
        success: false,
        code: 'NERDC_UNAUTHORIZED_SERVICE_ACCOUNT',
        error: `Service account '${identity.email}' is not authorized for NERDC ${options.role} execution.`,
      });
      return;
    }

    (req as NerdcOidcRequest).nerdcVerifiedOidcPrincipal = {
      role: options.role,
      email: identity.email,
      subject: identity.subject,
      audience: identity.audience,
      verifiedAt: new Date().toISOString(),
    };
    next();
  };
}

export interface CloudTasksEnqueueInput {
  queueName: string;
  taskName: string;
  targetUrl: string;
  oidcServiceAccountEmail: string;
  oidcAudience: string;
  scheduleTimeIso: string;
  payload: Record<string, unknown>;
}

export interface CloudTasksEnqueueResult {
  taskName: string;
  alreadyExisted?: boolean;
}

export interface CloudTasksEnqueuerPort {
  enqueueTask(input: CloudTasksEnqueueInput): Promise<CloudTasksEnqueueResult>;
}

/**
 * Builds a deterministic, Google Cloud Tasks-compliant short task ID
 * (`[A-Za-z0-9_-]{1,500}`) from an idempotency key so duplicate dispatches
 * deduplicate natively in Cloud Tasks via HTTP 409 ALREADY_EXISTS.
 */
export function buildDeterministicCloudTaskId(idempotencyKey: string): string {
  const digest = createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 40);
  return `nerdc-acq-${digest}`;
}

/**
 * Concrete Google Cloud Tasks REST v2 enqueuer using Application Default Credentials
 * (`google-auth-library` `GoogleAuth`) and OIDC-authenticated HTTP task targets.
 */
export class GoogleCloudTasksEnqueuer implements CloudTasksEnqueuerPort {
  private readonly projectId: string;
  private readonly region: string;
  private readonly fetchImpl: typeof fetch;
  private readonly getAccessTokenFn: () => Promise<string>;

  constructor(options: {
    projectId: string;
    region: string;
    fetchImpl?: typeof fetch;
    getAccessToken?: () => Promise<string>;
  }) {
    if (!options.projectId?.trim() || !options.region?.trim()) {
      throw new Error('GOOGLE_CLOUD_TASKS_CONFIG_INVALID: projectId and region are required.');
    }
    this.projectId = options.projectId.trim();
    this.region = options.region.trim();
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    if (options.getAccessToken) {
      this.getAccessTokenFn = options.getAccessToken;
    } else {
      const auth = new GoogleAuth({
        scopes: ['https://www.googleapis.com/auth/cloud-platform'],
      });
      this.getAccessTokenFn = async () => {
        const client = await auth.getClient();
        const tokenResp = await client.getAccessToken();
        const token = typeof tokenResp === 'string' ? tokenResp : tokenResp?.token;
        if (!token) {
          throw new Error('CLOUD_TASKS_ADC_TOKEN_UNAVAILABLE: Could not obtain GCP ADC access token.');
        }
        return token;
      };
    }
  }

  async enqueueTask(input: CloudTasksEnqueueInput): Promise<CloudTasksEnqueueResult> {
    const queuePath = `projects/${encodeURIComponent(this.projectId)}/locations/${encodeURIComponent(this.region)}/queues/${encodeURIComponent(input.queueName)}`;
    const idempotencyKey =
      typeof input.payload.idempotencyKey === 'string' && input.payload.idempotencyKey.trim()
        ? input.payload.idempotencyKey.trim()
        : input.taskName;
    const shortTaskId = buildDeterministicCloudTaskId(idempotencyKey);
    const fullTaskName = `projects/${this.projectId}/locations/${this.region}/queues/${input.queueName}/tasks/${shortTaskId}`;

    const accessToken = await this.getAccessTokenFn();
    const endpoint = `https://cloudtasks.googleapis.com/v2/${queuePath}/tasks`;
    const bodyJson = JSON.stringify({
      task: {
        name: fullTaskName,
        scheduleTime: input.scheduleTimeIso,
        httpRequest: {
          httpMethod: 'POST',
          url: input.targetUrl,
          headers: {
            'Content-Type': 'application/json',
            'X-Nerdc-Task-Idempotency-Key': idempotencyKey,
          },
          body: Buffer.from(JSON.stringify(input.payload), 'utf8').toString('base64'),
          oidcToken: {
            serviceAccountEmail: input.oidcServiceAccountEmail,
            audience: input.oidcAudience,
          },
        },
      },
    });

    const response = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: bodyJson,
    });

    // Cloud Tasks returns HTTP 409 ALREADY_EXISTS when the deterministic task name was already enqueued
    if (response.status === 409) {
      return { taskName: fullTaskName, alreadyExisted: true };
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(
        `CLOUD_TASKS_ENQUEUE_FAILED: Cloud Tasks API returned HTTP ${response.status}: ${errorText.slice(0, 300)}`,
      );
    }

    const parsed = (await response.json().catch(() => ({}))) as { name?: string };
    return {
      taskName: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name : fullTaskName,
      alreadyExisted: false,
    };
  }
}

/**
 * Fail-closed enqueuer used when live Cloud Tasks dispatch is not explicitly enabled
 * (`NERDC_CLOUD_TASKS_DISPATCH_ENABLED !== 'true'`). Never fabricates task dispatch.
 */
export class StandbyCloudTasksEnqueuer implements CloudTasksEnqueuerPort {
  async enqueueTask(): Promise<CloudTasksEnqueueResult> {
    throw new Error(
      'NERDC_CLOUD_TASKS_DISPATCH_DISABLED: Live Cloud Tasks dispatch is in standby mode (set NERDC_CLOUD_TASKS_DISPATCH_ENABLED=true after authorized GCP Cloud Tasks queue provisioning).',
    );
  }
}
