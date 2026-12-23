#!/usr/bin/env tsx
/**
 * Curriculum Server — Private Internal-Ingress Cloud Run Connectivity Verification Probe.
 *
 * Security & Integrity Invariants (Remediation Workstream B):
 *  1. STRICT TARGET BINDING: Only accepts exact canonical Cloud Run URLs bound to
 *     project `curious-subject-477114-e4` (`797788066041`), region `europe-west1`,
 *     and exact service name (`unified-backend` or `curriculum-scme`). Rejects arbitrary
 *     `*.run.app` origins, wrong projects, wrong regions, and wrong service names.
 *  2. INDEPENDENT LIVE INGRESS INSPECTION: NEVER reports `internalIngressPreserved: true`
 *     from local manifests or assumptions. Must independently inspect live Cloud Run service
 *     configuration via read-only GCP Cloud Run v2 API and verify
 *     `ingress === 'INGRESS_TRAFFIC_INTERNAL_ONLY'`. Permission-denied or unavailable
 *     inspection fails closed as `BLOCKED` / `UNVERIFIED`.
 *  3. AUTHENTICATED OIDC CALLER VALIDATION: Verifies OIDC token signature (via trusted
 *     verifier), issuer, exact audience (`aud === targetOrigin`), authorized caller service
 *     account (`email` + `email_verified === true`), and token expiration (`exp`/`nbf`).
 *  4. NO REDIRECTS & STRICT HEALTH SCHEMA/IDENTITY: Uses `redirect: 'manual'` to reject
 *     all 3xx redirects, rejects generic HTTP 200 responses, and validates exact
 *     service-specific health JSON (`service`, `runtime`, `projectId`, `region`, `status`,
 *     and optional `commitSha`/`revision`).
 *  5. HONEST EVIDENCE EMISSION: Produces machine-readable evidence for gate `INFRA-13`
 *     without auto-promoting overall production readiness.
 */

import { pathToFileURL } from 'node:url';
import {
  CANONICAL_GCP_PROJECT_ID,
  CANONICAL_GCP_PROJECT_NUMBER,
  CANONICAL_GCP_REGION,
  type EvidenceClassification
} from '../../server/verification/readinessEvidenceContract';

export type InternalServiceName = 'unified-backend' | 'curriculum-scme';

export interface TrustedPrivateServiceProfile {
  readonly serviceName: InternalServiceName;
  readonly gcpProjectId: string;
  readonly gcpProjectNumber: string;
  readonly region: string;
  readonly canonicalOrigin: string;
  readonly allowedHealthPaths: readonly string[];
  readonly defaultHealthPath: string;
  readonly expectedIngress: 'INGRESS_TRAFFIC_INTERNAL_ONLY';
  readonly expectedRuntime: InternalServiceName;
  readonly expectedHealthStatuses: readonly string[];
  readonly allowedCallerServiceAccounts: readonly string[];
}

export const TRUSTED_PRIVATE_SERVICE_PROFILES: Readonly<
  Record<InternalServiceName, TrustedPrivateServiceProfile>
> = {
  'unified-backend': {
    serviceName: 'unified-backend',
    gcpProjectId: CANONICAL_GCP_PROJECT_ID,
    gcpProjectNumber: CANONICAL_GCP_PROJECT_NUMBER,
    region: CANONICAL_GCP_REGION,
    canonicalOrigin: `https://unified-backend-${CANONICAL_GCP_PROJECT_NUMBER}.${CANONICAL_GCP_REGION}.run.app`,
    allowedHealthPaths: ['/healthz', '/api/health'],
    defaultHealthPath: '/healthz',
    expectedIngress: 'INGRESS_TRAFFIC_INTERNAL_ONLY',
    expectedRuntime: 'unified-backend',
    expectedHealthStatuses: ['alive', 'ready'],
    allowedCallerServiceAccounts: [
      `cs-frontend-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
      `cf-frontend-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
      `cloud-build-deployer@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
      `csiime-executor@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`
    ]
  },
  'curriculum-scme': {
    serviceName: 'curriculum-scme',
    gcpProjectId: CANONICAL_GCP_PROJECT_ID,
    gcpProjectNumber: CANONICAL_GCP_PROJECT_NUMBER,
    region: CANONICAL_GCP_REGION,
    canonicalOrigin: `https://curriculum-scme-${CANONICAL_GCP_PROJECT_NUMBER}.${CANONICAL_GCP_REGION}.run.app`,
    allowedHealthPaths: ['/api/v1/scme/health', '/healthz'],
    defaultHealthPath: '/api/v1/scme/health',
    expectedIngress: 'INGRESS_TRAFFIC_INTERNAL_ONLY',
    expectedRuntime: 'curriculum-scme',
    expectedHealthStatuses: ['alive', 'ready'],
    allowedCallerServiceAccounts: [
      `backend-runtime@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
      `cloud-build-deployer@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
      `csiime-executor@${CANONICAL_GCP_PROJECT_ID}.iam.gserviceaccount.com`
    ]
  }
};

export interface VerifiedOidcTokenClaims {
  readonly iss: string;
  readonly aud: string;
  readonly email: string;
  readonly email_verified: boolean;
  readonly sub?: string;
  readonly exp: number;
  readonly iat?: number;
  readonly nbf?: number;
}

export type OidcTokenVerificationResult =
  | { readonly valid: true; readonly claims: VerifiedOidcTokenClaims }
  | { readonly valid: false; readonly reason: string };

export type OidcTokenVerifier = (
  token: string,
  expectedAudience: string
) => Promise<OidcTokenVerificationResult> | OidcTokenVerificationResult;

export interface LiveCloudRunServiceMetadata {
  readonly name: string;
  readonly uri: string;
  readonly ingress: string;
  readonly latestReadyRevision?: string;
}

export type CloudRunIngressInspectionResult =
  | { readonly status: 'INSPECTED'; readonly service: LiveCloudRunServiceMetadata }
  | { readonly status: 'PERMISSION_DENIED'; readonly reason: string }
  | { readonly status: 'UNAVAILABLE'; readonly reason: string }
  | { readonly status: 'FAILED'; readonly reason: string };

export type CloudRunIngressInspector = (params: {
  readonly projectId: string;
  readonly region: string;
  readonly serviceName: InternalServiceName;
}) => Promise<CloudRunIngressInspectionResult>;

export interface PrivateConnectivityProbeOptions {
  readonly service: InternalServiceName;
  readonly targetUrl?: string;
  readonly expectedProjectId?: string;
  readonly expectedProjectNumber?: string;
  readonly expectedRegion?: string;
  readonly expectedCallerServiceAccount?: string;
  readonly expectedCommitSha?: string;
  readonly expectedRevision?: string;
  readonly healthPath?: string;
  readonly oidcToken?: string;
  readonly gcpAccessToken?: string;
  readonly executionId?: string;
  readonly now?: Date;
  readonly oidcTokenVerifier?: OidcTokenVerifier;
  readonly cloudRunInspector?: CloudRunIngressInspector;
  readonly fetchImpl?: typeof fetch;
}

export interface PrivateConnectivityProbeResult {
  readonly gateId: 'INFRA-13';
  readonly service: InternalServiceName;
  readonly gcpProjectId: string;
  readonly gcpProjectNumber: string;
  readonly region: string;
  readonly executed: boolean;
  readonly status:
    | 'PASS_LIVE_VERIFIED'
    | 'FAIL'
    | 'BLOCKED_LIVE_AUTHORIZATION';
  readonly evidenceClassification: EvidenceClassification;
  readonly targetOrigin: string | null;
  readonly probeUrl: string | null;
  readonly httpStatus: number | null;
  readonly internalIngressPreserved: boolean;
  readonly ingressVerificationStatus:
    | 'VERIFIED_INTERNAL_ONLY'
    | 'FAILED_NON_INTERNAL_INGRESS'
    | 'PERMISSION_DENIED'
    | 'UNVERIFIED'
    | 'FAILED_INSPECTION';
  readonly observedIngress: string | null;
  readonly oidcVerificationStatus:
    | 'VERIFIED'
    | 'MISSING_TOKEN'
    | 'FAILED_CLAIMS_OR_SIGNATURE'
    | 'UNVERIFIED';
  readonly verifiedCallerServiceAccount: string | null;
  readonly healthVerificationStatus:
    | 'VERIFIED'
    | 'FAILED_REDIRECT'
    | 'FAILED_STATUS'
    | 'FAILED_SCHEMA_OR_IDENTITY'
    | 'UNVERIFIED';
  readonly observedServiceIdentity: {
    readonly service: string | null;
    readonly runtime: string | null;
    readonly projectId: string | null;
    readonly region: string | null;
    readonly revision: string | null;
    readonly commitSha: string | null;
    readonly status: string | null;
  } | null;
  readonly failureCode: string | null;
  readonly detail: string;
  readonly checkedAt: string;
  readonly readinessEvidenceDraft: {
    readonly unsigned: true;
    readonly gateId: 'INFRA-13';
    readonly gcpProjectId: string;
    readonly gcpProjectNumber: string;
    readonly region: string;
    readonly resourceType: 'cloud_run_private_connectivity';
    readonly resourceIdentity: string;
    readonly executionId: string | null;
    readonly verified: boolean;
    readonly note: string;
  };
}

export function validateInternalServiceProbeTarget(
  service: InternalServiceName,
  rawUrl: string,
  constraints?: {
    readonly expectedProjectId?: string;
    readonly expectedProjectNumber?: string;
    readonly expectedRegion?: string;
    readonly healthPath?: string;
  }
): { readonly origin: string; readonly probeUrl: string; readonly profile: TrustedPrivateServiceProfile } {
  const profile = TRUSTED_PRIVATE_SERVICE_PROFILES[service];
  if (!profile) {
    throw new Error(`UNTRUSTED_SERVICE: "${String(service)}" is not an approved internal Cloud Run service.`);
  }

  const expectedProjectId = constraints?.expectedProjectId ?? profile.gcpProjectId;
  const expectedProjectNumber = constraints?.expectedProjectNumber ?? profile.gcpProjectNumber;
  const expectedRegion = constraints?.expectedRegion ?? profile.region;

  if (expectedProjectId !== profile.gcpProjectId) {
    throw new Error(
      `PROJECT_MISMATCH: Target project "${expectedProjectId}" does not match canonical project "${profile.gcpProjectId}".`
    );
  }
  if (expectedProjectNumber !== profile.gcpProjectNumber) {
    throw new Error(
      `PROJECT_NUMBER_MISMATCH: Target project number "${expectedProjectNumber}" does not match canonical "${profile.gcpProjectNumber}".`
    );
  }
  if (expectedRegion !== profile.region) {
    throw new Error(
      `REGION_MISMATCH: Target region "${expectedRegion}" does not match canonical region "${profile.region}".`
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`INVALID_URL: Private backend target URL "${rawUrl}" is not a valid URL.`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`INSECURE_PROTOCOL: Private backend probe requires HTTPS; got "${parsed.protocol}".`);
  }
  if (parsed.username || parsed.password || parsed.port) {
    throw new Error('INVALID_URL_COMPONENTS: Private backend target URL must not include credentials or custom ports.');
  }

  // Exact canonical Cloud Run deterministic host check:
  // https://<exact-service>-<exact-project-number>.<exact-region>.run.app
  const expectedHost = `${profile.serviceName}-${profile.gcpProjectNumber}.${profile.region}.run.app`;
  if (parsed.hostname.toLowerCase() !== expectedHost.toLowerCase()) {
    throw new Error(
      `UNTRUSTED_TARGET_HOST: Host "${parsed.hostname}" does not match canonical private Cloud Run host "${expectedHost}" for ${profile.serviceName} in ${profile.gcpProjectId} (${profile.gcpProjectNumber}, ${profile.region}). Arbitrary *.run.app hosts are prohibited.`
    );
  }

  const requestedPath = constraints?.healthPath ?? (parsed.pathname === '/' ? profile.defaultHealthPath : parsed.pathname);
  if (!profile.allowedHealthPaths.includes(requestedPath)) {
    throw new Error(
      `INVALID_HEALTH_PATH: Health path "${requestedPath}" is not permitted for ${profile.serviceName}. Allowed: ${profile.allowedHealthPaths.join(', ')}.`
    );
  }

  return {
    origin: parsed.origin,
    probeUrl: `${parsed.origin}${requestedPath}`,
    profile
  };
}

export async function inspectLiveCloudRunServiceIngress(params: {
  readonly projectId: string;
  readonly region: string;
  readonly serviceName: InternalServiceName;
  readonly gcpAccessToken?: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<CloudRunIngressInspectionResult> {
  if (!params.gcpAccessToken || params.gcpAccessToken.trim().length < 16) {
    return {
      status: 'UNAVAILABLE',
      reason:
        'No GCP read-only API access token supplied to inspect live Cloud Run ingress configuration.'
    };
  }

  const fetcher = params.fetchImpl ?? fetch;
  const endpoint = `https://run.googleapis.com/v2/projects/${encodeURIComponent(params.projectId)}/locations/${encodeURIComponent(params.region)}/services/${encodeURIComponent(params.serviceName)}`;

  try {
    const res = await fetcher(endpoint, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${params.gcpAccessToken}`,
        Accept: 'application/json'
      }
    });

    if (res.status === 401 || res.status === 403) {
      return {
        status: 'PERMISSION_DENIED',
        reason: `Cloud Run v2 API returned HTTP ${res.status} inspecting ${params.serviceName} ingress.`
      };
    }

    if (res.status < 200 || res.status >= 300) {
      return {
        status: 'FAILED',
        reason: `Cloud Run v2 API returned unexpected HTTP ${res.status} inspecting ${params.serviceName}.`
      };
    }

    const body = (await res.json()) as Record<string, unknown>;
    if (
      typeof body.name !== 'string' ||
      typeof body.uri !== 'string' ||
      typeof body.ingress !== 'string'
    ) {
      return {
        status: 'FAILED',
        reason: 'Cloud Run v2 API response missing mandatory name, uri, or ingress fields.'
      };
    }

    return {
      status: 'INSPECTED',
      service: {
        name: body.name,
        uri: body.uri,
        ingress: body.ingress,
        latestReadyRevision:
          typeof body.latestReadyRevision === 'string' ? body.latestReadyRevision : undefined
      }
    };
  } catch (err) {
    return {
      status: 'UNAVAILABLE',
      reason: `Cloud Run v2 API inspection failed: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

export async function verifyProbeOidcToken(params: {
  readonly token: string;
  readonly expectedAudience: string;
  readonly profile: TrustedPrivateServiceProfile;
  readonly expectedCallerServiceAccount?: string;
  readonly verifier?: OidcTokenVerifier;
  readonly nowMs: number;
}): Promise<
  | { readonly verified: true; readonly callerEmail: string; readonly claims: VerifiedOidcTokenClaims }
  | { readonly verified: false; readonly failureCode: string; readonly reason: string; readonly unverifiedProvider?: boolean }
> {
  if (!params.token || params.token.trim().length < 20) {
    return {
      verified: false,
      failureCode: 'MISSING_OIDC_TOKEN',
      reason: 'Missing or empty OIDC identity token for authenticated Cloud Run invocation.'
    };
  }

  // Must be a 3-segment JWT before handing to verifier
  const segments = params.token.split('.');
  if (segments.length !== 3 || segments.some((s) => s.length < 4)) {
    return {
      verified: false,
      failureCode: 'INVALID_OIDC_TOKEN_FORMAT',
      reason: 'OIDC token is not a valid 3-segment signed JWT.'
    };
  }

  if (!params.verifier) {
    return {
      verified: false,
      failureCode: 'OIDC_VERIFIER_UNAVAILABLE',
      reason:
        'No cryptographic OIDC token signature verifier is configured; refusing to trust unverified bearer token claims.',
      unverifiedProvider: true
    };
  }

  const verification = await params.verifier(params.token, params.expectedAudience);
  if (!verification.valid) {
    return {
      verified: false,
      failureCode: 'INVALID_OIDC_TOKEN',
      reason: `OIDC token verification failed: ${verification.reason}`
    };
  }

  const claims = verification.claims;
  if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') {
    return {
      verified: false,
      failureCode: 'UNTRUSTED_OIDC_ISSUER',
      reason: `OIDC token issuer "${claims.iss}" is not Google OIDC.`
    };
  }

  if (claims.aud !== params.expectedAudience) {
    return {
      verified: false,
      failureCode: 'OIDC_AUDIENCE_MISMATCH',
      reason: `OIDC token audience "${claims.aud}" does not match expected target "${params.expectedAudience}".`
    };
  }

  const nowSec = Math.floor(params.nowMs / 1000);
  if (typeof claims.exp !== 'number' || claims.exp <= nowSec) {
    return {
      verified: false,
      failureCode: 'OIDC_TOKEN_EXPIRED',
      reason: 'OIDC token has expired.'
    };
  }
  if (typeof claims.nbf === 'number' && claims.nbf > nowSec) {
    return {
      verified: false,
      failureCode: 'OIDC_TOKEN_NOT_YET_VALID',
      reason: 'OIDC token nbf claim is in the future.'
    };
  }

  if (!claims.email_verified || typeof claims.email !== 'string') {
    return {
      verified: false,
      failureCode: 'OIDC_CALLER_UNVERIFIED',
      reason: 'OIDC token caller email is missing or not verified.'
    };
  }

  if (!params.profile.allowedCallerServiceAccounts.includes(claims.email)) {
    return {
      verified: false,
      failureCode: 'OIDC_CALLER_NOT_ALLOWLISTED',
      reason: `OIDC caller "${claims.email}" is not an authorized internal caller service account for ${params.profile.serviceName}.`
    };
  }

  if (
    params.expectedCallerServiceAccount &&
    claims.email !== params.expectedCallerServiceAccount
  ) {
    return {
      verified: false,
      failureCode: 'OIDC_CALLER_MISMATCH',
      reason: `OIDC caller "${claims.email}" does not match expected caller "${params.expectedCallerServiceAccount}".`
    };
  }

  return { verified: true, callerEmail: claims.email, claims };
}

function buildResult(
  base: Omit<PrivateConnectivityProbeResult, 'gateId' | 'readinessEvidenceDraft'>,
  executionId: string | null
): PrivateConnectivityProbeResult {
  const resourceIdentity = `projects/${base.gcpProjectId}/locations/${base.region}/services/${base.service}`;
  return {
    gateId: 'INFRA-13',
    ...base,
    readinessEvidenceDraft: {
      unsigned: true,
      gateId: 'INFRA-13',
      gcpProjectId: base.gcpProjectId,
      gcpProjectNumber: base.gcpProjectNumber,
      region: base.region,
      resourceType: 'cloud_run_private_connectivity',
      resourceIdentity,
      executionId,
      verified: base.status === 'PASS_LIVE_VERIFIED',
      note:
        'Unsigned probe output. Must be signed by an authorized Cloud Build / CS-IIME verifier and correlated to the execution ledger before acceptance by evaluateProductionReadinessGate.'
    }
  };
}

export async function runPrivateBackendConnectivityProbe(
  options: PrivateConnectivityProbeOptions,
  env: NodeJS.ProcessEnv = process.env
): Promise<PrivateConnectivityProbeResult> {
  const now = options.now ?? new Date();
  const checkedAt = now.toISOString();
  const profile = TRUSTED_PRIVATE_SERVICE_PROFILES[options.service];
  const executionId = options.executionId ?? env.CSIIME_EXECUTION_ID ?? null;

  if (!profile) {
    return buildResult(
      {
        service: options.service,
        gcpProjectId: CANONICAL_GCP_PROJECT_ID,
        gcpProjectNumber: CANONICAL_GCP_PROJECT_NUMBER,
        region: CANONICAL_GCP_REGION,
        executed: false,
        status: 'FAIL',
        evidenceClassification: 'FAILED',
        targetOrigin: null,
        probeUrl: null,
        httpStatus: null,
        internalIngressPreserved: false,
        ingressVerificationStatus: 'UNVERIFIED',
        observedIngress: null,
        oidcVerificationStatus: 'UNVERIFIED',
        verifiedCallerServiceAccount: null,
        healthVerificationStatus: 'UNVERIFIED',
        observedServiceIdentity: null,
        failureCode: 'UNTRUSTED_SERVICE',
        detail: `Service "${String(options.service)}" is not an approved internal Cloud Run service.`,
        checkedAt
      },
      executionId
    );
  }

  const targetUrl =
    options.targetUrl ??
    (options.service === 'unified-backend'
      ? env.PRIVATE_UNIFIED_BACKEND_URL
      : env.PRIVATE_CURRICULUM_SCME_URL);
  const oidcToken = options.oidcToken ?? env.GCP_OIDC_IDENTITY_TOKEN;
  const gcpAccessToken = options.gcpAccessToken ?? env.GCP_ACCESS_TOKEN;

  // Step 0: Check whether live execution inputs exist at all
  if (!targetUrl) {
    return buildResult(
      {
        service: options.service,
        gcpProjectId: profile.gcpProjectId,
        gcpProjectNumber: profile.gcpProjectNumber,
        region: profile.region,
        executed: false,
        status: 'BLOCKED_LIVE_AUTHORIZATION',
        evidenceClassification: 'BLOCKED',
        targetOrigin: null,
        probeUrl: null,
        httpStatus: null,
        internalIngressPreserved: false,
        ingressVerificationStatus: 'UNVERIFIED',
        observedIngress: null,
        oidcVerificationStatus: oidcToken ? 'UNVERIFIED' : 'MISSING_TOKEN',
        verifiedCallerServiceAccount: null,
        healthVerificationStatus: 'UNVERIFIED',
        observedServiceIdentity: null,
        failureCode: 'MISSING_LIVE_TARGET_URL',
        detail:
          'Private network connectivity probe not executed: no target URL provided. Live ingress and connectivity remain UNVERIFIED.',
        checkedAt
      },
      executionId
    );
  }

  // Step 1: Validate target URL against exact canonical service/project/number/region
  let validatedTarget: ReturnType<typeof validateInternalServiceProbeTarget>;
  try {
    validatedTarget = validateInternalServiceProbeTarget(options.service, targetUrl, {
      expectedProjectId: options.expectedProjectId,
      expectedProjectNumber: options.expectedProjectNumber,
      expectedRegion: options.expectedRegion,
      healthPath: options.healthPath
    });
  } catch (err) {
    return buildResult(
      {
        service: options.service,
        gcpProjectId: options.expectedProjectId ?? profile.gcpProjectId,
        gcpProjectNumber: options.expectedProjectNumber ?? profile.gcpProjectNumber,
        region: options.expectedRegion ?? profile.region,
        executed: false,
        status: 'FAIL',
        evidenceClassification: 'FAILED',
        targetOrigin: null,
        probeUrl: null,
        httpStatus: null,
        internalIngressPreserved: false,
        ingressVerificationStatus: 'UNVERIFIED',
        observedIngress: null,
        oidcVerificationStatus: 'UNVERIFIED',
        verifiedCallerServiceAccount: null,
        healthVerificationStatus: 'UNVERIFIED',
        observedServiceIdentity: null,
        failureCode: 'INVALID_TARGET_BINDING',
        detail: err instanceof Error ? err.message : String(err),
        checkedAt
      },
      executionId
    );
  }

  // Step 2: Independently inspect live Cloud Run ingress via read-only GCP API
  const inspector: CloudRunIngressInspector =
    options.cloudRunInspector ??
    ((p) =>
      inspectLiveCloudRunServiceIngress({
        ...p,
        gcpAccessToken,
        fetchImpl: options.fetchImpl
      }));

  const ingressInspection = await inspector({
    projectId: profile.gcpProjectId,
    region: profile.region,
    serviceName: profile.serviceName
  });

  if (ingressInspection.status === 'PERMISSION_DENIED') {
    return buildResult(
      {
        service: options.service,
        gcpProjectId: profile.gcpProjectId,
        gcpProjectNumber: profile.gcpProjectNumber,
        region: profile.region,
        executed: false,
        status: 'BLOCKED_LIVE_AUTHORIZATION',
        evidenceClassification: 'BLOCKED',
        targetOrigin: validatedTarget.origin,
        probeUrl: validatedTarget.probeUrl,
        httpStatus: null,
        internalIngressPreserved: false,
        ingressVerificationStatus: 'PERMISSION_DENIED',
        observedIngress: null,
        oidcVerificationStatus: 'UNVERIFIED',
        verifiedCallerServiceAccount: null,
        healthVerificationStatus: 'UNVERIFIED',
        observedServiceIdentity: null,
        failureCode: 'INGRESS_INSPECTION_PERMISSION_DENIED',
        detail: ingressInspection.reason,
        checkedAt
      },
      executionId
    );
  }

  if (ingressInspection.status === 'UNAVAILABLE') {
    return buildResult(
      {
        service: options.service,
        gcpProjectId: profile.gcpProjectId,
        gcpProjectNumber: profile.gcpProjectNumber,
        region: profile.region,
        executed: false,
        status: 'BLOCKED_LIVE_AUTHORIZATION',
        evidenceClassification: 'UNVERIFIED',
        targetOrigin: validatedTarget.origin,
        probeUrl: validatedTarget.probeUrl,
        httpStatus: null,
        internalIngressPreserved: false,
        ingressVerificationStatus: 'UNVERIFIED',
        observedIngress: null,
        oidcVerificationStatus: 'UNVERIFIED',
        verifiedCallerServiceAccount: null,
        healthVerificationStatus: 'UNVERIFIED',
        observedServiceIdentity: null,
        failureCode: 'INGRESS_INSPECTION_UNAVAILABLE',
        detail: ingressInspection.reason,
        checkedAt
      },
      executionId
    );
  }

  if (ingressInspection.status === 'FAILED') {
    return buildResult(
      {
        service: options.service,
        gcpProjectId: profile.gcpProjectId,
        gcpProjectNumber: profile.gcpProjectNumber,
        region: profile.region,
        executed: true,
        status: 'FAIL',
        evidenceClassification: 'FAILED',
        targetOrigin: validatedTarget.origin,
        probeUrl: validatedTarget.probeUrl,
        httpStatus: null,
        internalIngressPreserved: false,
        ingressVerificationStatus: 'FAILED_INSPECTION',
        observedIngress: null,
        oidcVerificationStatus: 'UNVERIFIED',
        verifiedCallerServiceAccount: null,
        healthVerificationStatus: 'UNVERIFIED',
        observedServiceIdentity: null,
        failureCode: 'INGRESS_INSPECTION_FAILED',
        detail: ingressInspection.reason,
        checkedAt
      },
      executionId
    );
  }

  const liveService = ingressInspection.service;
  const expectedResourceName = `projects/${profile.gcpProjectId}/locations/${profile.region}/services/${profile.serviceName}`;
  if (
    liveService.name !== expectedResourceName ||
    liveService.uri.replace(/\/$/, '').toLowerCase() !== validatedTarget.origin.toLowerCase()
  ) {
    return buildResult(
      {
        service: options.service,
        gcpProjectId: profile.gcpProjectId,
        gcpProjectNumber: profile.gcpProjectNumber,
        region: profile.region,
        executed: true,
        status: 'FAIL',
        evidenceClassification: 'FAILED',
        targetOrigin: validatedTarget.origin,
        probeUrl: validatedTarget.probeUrl,
        httpStatus: null,
        internalIngressPreserved: false,
        ingressVerificationStatus: 'FAILED_INSPECTION',
        observedIngress: liveService.ingress,
        oidcVerificationStatus: 'UNVERIFIED',
        verifiedCallerServiceAccount: null,
        healthVerificationStatus: 'UNVERIFIED',
        observedServiceIdentity: null,
        failureCode: 'CLOUD_RUN_SERVICE_METADATA_MISMATCH',
        detail: `Live Cloud Run metadata (${liveService.name} / ${liveService.uri}) does not match expected target (${expectedResourceName} / ${validatedTarget.origin}).`,
        checkedAt
      },
      executionId
    );
  }

  if (liveService.ingress !== profile.expectedIngress) {
    return buildResult(
      {
        service: options.service,
        gcpProjectId: profile.gcpProjectId,
        gcpProjectNumber: profile.gcpProjectNumber,
        region: profile.region,
        executed: true,
        status: 'FAIL',
        evidenceClassification: 'FAILED',
        targetOrigin: validatedTarget.origin,
        probeUrl: validatedTarget.probeUrl,
        httpStatus: null,
        internalIngressPreserved: false,
        ingressVerificationStatus: 'FAILED_NON_INTERNAL_INGRESS',
        observedIngress: liveService.ingress,
        oidcVerificationStatus: 'UNVERIFIED',
        verifiedCallerServiceAccount: null,
        healthVerificationStatus: 'UNVERIFIED',
        observedServiceIdentity: null,
        failureCode: 'NON_INTERNAL_INGRESS_DETECTED',
        detail: `Cloud Run service ${profile.serviceName} has live ingress "${liveService.ingress}", violating required "${profile.expectedIngress}".`,
        checkedAt
      },
      executionId
    );
  }

  // Step 3: Verify OIDC token signature, issuer, audience, caller SA, and expiry
  if (!oidcToken) {
    return buildResult(
      {
        service: options.service,
        gcpProjectId: profile.gcpProjectId,
        gcpProjectNumber: profile.gcpProjectNumber,
        region: profile.region,
        executed: false,
        status: 'BLOCKED_LIVE_AUTHORIZATION',
        evidenceClassification: 'BLOCKED',
        targetOrigin: validatedTarget.origin,
        probeUrl: validatedTarget.probeUrl,
        httpStatus: null,
        internalIngressPreserved: true,
        ingressVerificationStatus: 'VERIFIED_INTERNAL_ONLY',
        observedIngress: liveService.ingress,
        oidcVerificationStatus: 'MISSING_TOKEN',
        verifiedCallerServiceAccount: null,
        healthVerificationStatus: 'UNVERIFIED',
        observedServiceIdentity: null,
        failureCode: 'MISSING_OIDC_TOKEN',
        detail: 'Missing OIDC identity token; authenticated private Cloud Run probe cannot execute.',
        checkedAt
      },
      executionId
    );
  }

  const oidcCheck = await verifyProbeOidcToken({
    token: oidcToken,
    expectedAudience: validatedTarget.origin,
    profile,
    expectedCallerServiceAccount: options.expectedCallerServiceAccount,
    verifier: options.oidcTokenVerifier,
    nowMs: now.getTime()
  });

  if (!oidcCheck.verified) {
    const blocked = oidcCheck.unverifiedProvider === true;
    return buildResult(
      {
        service: options.service,
        gcpProjectId: profile.gcpProjectId,
        gcpProjectNumber: profile.gcpProjectNumber,
        region: profile.region,
        executed: false,
        status: blocked ? 'BLOCKED_LIVE_AUTHORIZATION' : 'FAIL',
        evidenceClassification: blocked ? 'UNVERIFIED' : 'FAILED',
        targetOrigin: validatedTarget.origin,
        probeUrl: validatedTarget.probeUrl,
        httpStatus: null,
        internalIngressPreserved: true,
        ingressVerificationStatus: 'VERIFIED_INTERNAL_ONLY',
        observedIngress: liveService.ingress,
        oidcVerificationStatus: blocked ? 'UNVERIFIED' : 'FAILED_CLAIMS_OR_SIGNATURE',
        verifiedCallerServiceAccount: null,
        healthVerificationStatus: 'UNVERIFIED',
        observedServiceIdentity: null,
        failureCode: oidcCheck.failureCode,
        detail: oidcCheck.reason,
        checkedAt
      },
      executionId
    );
  }

  // Step 4: Execute private HTTPS probe with redirect: 'manual' and strict response verification
  const fetcher = options.fetchImpl ?? fetch;
  try {
    const response = await fetcher(validatedTarget.probeUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${oidcToken}`,
        Accept: 'application/json'
      }
    });

    // Reject ANY redirect (3xx or Location header)
    if (
      (response.status >= 300 && response.status < 400) ||
      Boolean(response.headers?.get?.('location'))
    ) {
      return buildResult(
        {
          service: options.service,
          gcpProjectId: profile.gcpProjectId,
          gcpProjectNumber: profile.gcpProjectNumber,
          region: profile.region,
          executed: true,
          status: 'FAIL',
          evidenceClassification: 'FAILED',
          targetOrigin: validatedTarget.origin,
          probeUrl: validatedTarget.probeUrl,
          httpStatus: response.status,
          internalIngressPreserved: true,
          ingressVerificationStatus: 'VERIFIED_INTERNAL_ONLY',
          observedIngress: liveService.ingress,
          oidcVerificationStatus: 'VERIFIED',
          verifiedCallerServiceAccount: oidcCheck.callerEmail,
          healthVerificationStatus: 'FAILED_REDIRECT',
          observedServiceIdentity: null,
          failureCode: 'REDIRECT_PROHIBITED',
          detail: `Private connectivity probe rejected HTTP ${response.status} redirect (redirects are prohibited).`,
          checkedAt
        },
        executionId
      );
    }

    if (response.status !== 200) {
      return buildResult(
        {
          service: options.service,
          gcpProjectId: profile.gcpProjectId,
          gcpProjectNumber: profile.gcpProjectNumber,
          region: profile.region,
          executed: true,
          status: 'FAIL',
          evidenceClassification: 'FAILED',
          targetOrigin: validatedTarget.origin,
          probeUrl: validatedTarget.probeUrl,
          httpStatus: response.status,
          internalIngressPreserved: true,
          ingressVerificationStatus: 'VERIFIED_INTERNAL_ONLY',
          observedIngress: liveService.ingress,
          oidcVerificationStatus: 'VERIFIED',
          verifiedCallerServiceAccount: oidcCheck.callerEmail,
          healthVerificationStatus: 'FAILED_STATUS',
          observedServiceIdentity: null,
          failureCode: 'NON_200_HEALTH_STATUS',
          detail: `Private backend probe returned HTTP ${response.status}; expected 200.`,
          checkedAt
        },
        executionId
      );
    }

    // Strict JSON schema & service identity verification (rejects generic HTTP 200)
    const contentType = response.headers?.get?.('content-type') ?? '';
    if (!contentType.toLowerCase().includes('application/json')) {
      return buildResult(
        {
          service: options.service,
          gcpProjectId: profile.gcpProjectId,
          gcpProjectNumber: profile.gcpProjectNumber,
          region: profile.region,
          executed: true,
          status: 'FAIL',
          evidenceClassification: 'FAILED',
          targetOrigin: validatedTarget.origin,
          probeUrl: validatedTarget.probeUrl,
          httpStatus: response.status,
          internalIngressPreserved: true,
          ingressVerificationStatus: 'VERIFIED_INTERNAL_ONLY',
          observedIngress: liveService.ingress,
          oidcVerificationStatus: 'VERIFIED',
          verifiedCallerServiceAccount: oidcCheck.callerEmail,
          healthVerificationStatus: 'FAILED_SCHEMA_OR_IDENTITY',
          observedServiceIdentity: null,
          failureCode: 'GENERIC_NON_JSON_200',
          detail: `Health endpoint returned content-type "${contentType || 'missing'}"; generic non-JSON HTTP 200 responses are rejected.`,
          checkedAt
        },
        executionId
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return buildResult(
        {
          service: options.service,
          gcpProjectId: profile.gcpProjectId,
          gcpProjectNumber: profile.gcpProjectNumber,
          region: profile.region,
          executed: true,
          status: 'FAIL',
          evidenceClassification: 'FAILED',
          targetOrigin: validatedTarget.origin,
          probeUrl: validatedTarget.probeUrl,
          httpStatus: response.status,
          internalIngressPreserved: true,
          ingressVerificationStatus: 'VERIFIED_INTERNAL_ONLY',
          observedIngress: liveService.ingress,
          oidcVerificationStatus: 'VERIFIED',
          verifiedCallerServiceAccount: oidcCheck.callerEmail,
          healthVerificationStatus: 'FAILED_SCHEMA_OR_IDENTITY',
          observedServiceIdentity: null,
          failureCode: 'INVALID_HEALTH_JSON',
          detail: 'Health endpoint returned unparseable JSON.',
          checkedAt
        },
        executionId
      );
    }

    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      return buildResult(
        {
          service: options.service,
          gcpProjectId: profile.gcpProjectId,
          gcpProjectNumber: profile.gcpProjectNumber,
          region: profile.region,
          executed: true,
          status: 'FAIL',
          evidenceClassification: 'FAILED',
          targetOrigin: validatedTarget.origin,
          probeUrl: validatedTarget.probeUrl,
          httpStatus: response.status,
          internalIngressPreserved: true,
          ingressVerificationStatus: 'VERIFIED_INTERNAL_ONLY',
          observedIngress: liveService.ingress,
          oidcVerificationStatus: 'VERIFIED',
          verifiedCallerServiceAccount: oidcCheck.callerEmail,
          healthVerificationStatus: 'FAILED_SCHEMA_OR_IDENTITY',
          observedServiceIdentity: null,
          failureCode: 'UNEXPECTED_HEALTH_SCHEMA',
          detail: 'Health response body must be a structured JSON object.',
          checkedAt
        },
        executionId
      );
    }

    const body = payload as Record<string, unknown>;
    const observed = {
      service: typeof body.service === 'string' ? body.service : null,
      runtime: typeof body.runtime === 'string' ? body.runtime : null,
      projectId: typeof body.projectId === 'string' ? body.projectId : null,
      region: typeof body.region === 'string' ? body.region : null,
      revision: typeof body.revision === 'string' ? body.revision : null,
      commitSha: typeof body.commitSha === 'string' ? body.commitSha : null,
      status: typeof body.status === 'string' ? body.status : null
    };

    const failIdentity = (failureCode: string, detail: string) =>
      buildResult(
        {
          service: options.service,
          gcpProjectId: profile.gcpProjectId,
          gcpProjectNumber: profile.gcpProjectNumber,
          region: profile.region,
          executed: true,
          status: 'FAIL',
          evidenceClassification: 'FAILED',
          targetOrigin: validatedTarget.origin,
          probeUrl: validatedTarget.probeUrl,
          httpStatus: response.status,
          internalIngressPreserved: true,
          ingressVerificationStatus: 'VERIFIED_INTERNAL_ONLY',
          observedIngress: liveService.ingress,
          oidcVerificationStatus: 'VERIFIED',
          verifiedCallerServiceAccount: oidcCheck.callerEmail,
          healthVerificationStatus: 'FAILED_SCHEMA_OR_IDENTITY',
          observedServiceIdentity: observed,
          failureCode,
          detail,
          checkedAt
        },
        executionId
      );

    if (!observed.status || !profile.expectedHealthStatuses.includes(observed.status)) {
      return failIdentity(
        'UNEXPECTED_HEALTH_SCHEMA',
        `Health response status "${observed.status}" is not in expected set (${profile.expectedHealthStatuses.join(', ')}).`
      );
    }
    if (observed.service !== profile.serviceName || observed.runtime !== profile.expectedRuntime) {
      return failIdentity(
        'HEALTH_SERVICE_IDENTITY_MISMATCH',
        `Health response identity (service=${observed.service}, runtime=${observed.runtime}) does not match expected ${profile.serviceName}.`
      );
    }
    if (observed.projectId !== profile.gcpProjectId || observed.region !== profile.region) {
      return failIdentity(
        'HEALTH_PROJECT_OR_REGION_MISMATCH',
        `Health response target (projectId=${observed.projectId}, region=${observed.region}) does not match canonical ${profile.gcpProjectId}/${profile.region}.`
      );
    }
    if (options.expectedCommitSha && observed.commitSha !== options.expectedCommitSha) {
      return failIdentity(
        'DEPLOYMENT_COMMIT_MISMATCH',
        `Health response commitSha "${observed.commitSha}" does not match expected deployment commit "${options.expectedCommitSha}".`
      );
    }
    if (options.expectedRevision && observed.revision !== options.expectedRevision) {
      return failIdentity(
        'DEPLOYMENT_REVISION_MISMATCH',
        `Health response revision "${observed.revision}" does not match expected Cloud Run revision "${options.expectedRevision}".`
      );
    }

    return buildResult(
      {
        service: options.service,
        gcpProjectId: profile.gcpProjectId,
        gcpProjectNumber: profile.gcpProjectNumber,
        region: profile.region,
        executed: true,
        status: 'PASS_LIVE_VERIFIED',
        evidenceClassification: 'LIVE_VERIFIED',
        targetOrigin: validatedTarget.origin,
        probeUrl: validatedTarget.probeUrl,
        httpStatus: response.status,
        internalIngressPreserved: true,
        ingressVerificationStatus: 'VERIFIED_INTERNAL_ONLY',
        observedIngress: liveService.ingress,
        oidcVerificationStatus: 'VERIFIED',
        verifiedCallerServiceAccount: oidcCheck.callerEmail,
        healthVerificationStatus: 'VERIFIED',
        observedServiceIdentity: observed,
        failureCode: null,
        detail: `Private Cloud Run connectivity, INGRESS_TRAFFIC_INTERNAL_ONLY ingress, OIDC caller (${oidcCheck.callerEmail}), and service identity verified for ${profile.serviceName}.`,
        checkedAt
      },
      executionId
    );
  } catch (err) {
    return buildResult(
      {
        service: options.service,
        gcpProjectId: profile.gcpProjectId,
        gcpProjectNumber: profile.gcpProjectNumber,
        region: profile.region,
        executed: true,
        status: 'FAIL',
        evidenceClassification: 'FAILED',
        targetOrigin: validatedTarget.origin,
        probeUrl: validatedTarget.probeUrl,
        httpStatus: null,
        internalIngressPreserved: true,
        ingressVerificationStatus: 'VERIFIED_INTERNAL_ONLY',
        observedIngress: liveService.ingress,
        oidcVerificationStatus: 'VERIFIED',
        verifiedCallerServiceAccount: oidcCheck.callerEmail,
        healthVerificationStatus: 'UNVERIFIED',
        observedServiceIdentity: null,
        failureCode: 'NETWORK_PROBE_ERROR',
        detail: `Private backend probe error: ${err instanceof Error ? err.message : String(err)}`,
        checkedAt
      },
      executionId
    );
  }
}

async function main() {
  const args = process.argv.slice(2);
  const serviceIdx = args.indexOf('--service');
  const service = (serviceIdx >= 0 ? args[serviceIdx + 1] : 'unified-backend') as InternalServiceName;
  const result = await runPrivateBackendConnectivityProbe({ service });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (result.status !== 'PASS_LIVE_VERIFIED') {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
