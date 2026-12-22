#!/usr/bin/env tsx
/**
 * Curriculum Server — Authorized Private Internal-Ingress Connectivity Probe.
 *
 * SECURITY INVARIANTS:
 *   - Strictly preserves `--ingress=internal` on `unified-backend` and `curriculum-scme`.
 *   - Rejects any non-HTTPS URL, non-*.run.app internal endpoint, or unauthenticated probe.
 *   - Never makes live network calls unless `PRIVATE_CONNECTIVITY_PROBE_AUTHORIZED=true`
 *     is explicitly set inside an authorized VPC / Cloud Build private worker pool.
 */

const ALLOWED_INTERNAL_SERVICES = new Set(['unified-backend', 'curriculum-scme']);
const ALLOWED_RUN_HOST_RE = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)?\.run\.app$/;

export interface PrivateProbePlan {
  readonly executed: boolean;
  readonly status: 'BLOCKED_LIVE_AUTHORIZATION' | 'PASS_LIVE_VERIFIED' | 'FAIL';
  readonly service: string;
  readonly internalIngressPreserved: true;
  readonly detail: string;
  readonly requiredPrivateProbePath: string;
}

export function validateInternalServiceProbeTarget(service: string, baseUrl: string): void {
  if (!ALLOWED_INTERNAL_SERVICES.has(service)) {
    throw new Error(`Service '${service}' is not an authorized internal-ingress probe target.`);
  }
  const normalized = baseUrl.replace(/\/+$/, '');
  if (!ALLOWED_RUN_HOST_RE.test(normalized)) {
    throw new Error(`Invalid Cloud Run HTTPS origin '${baseUrl}'. Private probes only accept *.run.app HTTPS origins.`);
  }
}

export async function runPrivateBackendConnectivityProbe(
  options?: {
    readonly service?: string;
    readonly baseUrl?: string;
    readonly healthPath?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<PrivateProbePlan> {
  const service = options?.service ?? 'unified-backend';
  const healthPath = options?.healthPath ?? (service === 'curriculum-scme' ? '/readyz' : '/healthz');

  if (env.PRIVATE_CONNECTIVITY_PROBE_AUTHORIZED !== 'true') {
    return {
      executed: false,
      status: 'BLOCKED_LIVE_AUTHORIZATION',
      service,
      internalIngressPreserved: true,
      detail:
        'Private connectivity probe disabled outside authorized VPC / Cloud Build private worker pool. Never expose --ingress=all to run health checks.',
      requiredPrivateProbePath: `Execute from Cloud Build private worker pool or authorized VPC bastion with OIDC ID token audience targeting ${service} (${healthPath}).`
    };
  }

  const baseUrl = (options?.baseUrl || env.INTERNAL_SERVICE_BASE_URL || '').trim().replace(/\/+$/, '');
  const idToken = (env.GOOGLE_OIDC_ID_TOKEN || '').trim();
  validateInternalServiceProbeTarget(service, baseUrl);
  if (!idToken) {
    return {
      executed: false,
      status: 'FAIL',
      service,
      internalIngressPreserved: true,
      detail: 'Missing GOOGLE_OIDC_ID_TOKEN for authenticated internal Cloud Run probe.',
      requiredPrivateProbePath: `${baseUrl}${healthPath}`
    };
  }

  const response = await fetch(`${baseUrl}${healthPath}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${idToken}` }
  });
  return {
    executed: true,
    status: response.ok ? 'PASS_LIVE_VERIFIED' : 'FAIL',
    service,
    internalIngressPreserved: true,
    detail: `Authenticated private probe returned HTTP ${response.status} from ${service}${healthPath}.`,
    requiredPrivateProbePath: `${baseUrl}${healthPath}`
  };
}

if (process.argv[1] && process.argv[1].endsWith('verify-private-backend-connectivity.ts')) {
  runPrivateBackendConnectivityProbe()
    .then((report) => {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      if (report.status === 'FAIL') process.exitCode = 1;
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
