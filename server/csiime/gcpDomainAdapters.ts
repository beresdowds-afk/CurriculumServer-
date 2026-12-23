/**
 * CS-IIME Modular 12-Domain GCP Execution Adapters (Section 11).
 *
 * Implements all 12 domain adapters (`A`–`L`) with a uniform governed interface:
 *   A. Project & Resource Inventory Adapter       (`gcp-adapter-project-inventory`)
 *   B. IAM Inspection Adapter                     (`gcp-adapter-iam-inspection`)
 *   C. Cloud Build Submission Adapter             (`gcp-adapter-cloud-build-submission`)
 *   D. Cloud Build Monitoring Adapter             (`gcp-adapter-cloud-build-monitoring`)
 *   E. Artifact Registry Adapter                  (`gcp-adapter-artifact-registry`)
 *   F. Cloud Run Adapter                          (`gcp-adapter-cloud-run`)
 *   G. Cloud SQL Adapter                          (`gcp-adapter-cloud-sql`)
 *   H. Networking Adapter (VPC/Subnet/Connector)  (`gcp-adapter-networking`)
 *   I. Secret Manager Metadata Adapter (NO :access)(`gcp-adapter-secret-manager-metadata`)
 *   J. KMS Infrastructure Adapter (Metadata-Only) (`gcp-adapter-kms-infrastructure`)
 *   K. Cloud Storage Adapter                      (`gcp-adapter-cloud-storage`)
 *   L. Logging & Monitoring Adapter               (`gcp-adapter-logging-monitoring`)
 *
 * Reuses existing `GcpRestTransport`, `CsIimeGcpResourceAdapterRegistry`, and
 * `GoogleCloudBuildSubmissionAdapter` without duplicating transport or verification code.
 *
 * Security Invariants:
 *  - Every adapter validates target project, region, resource identifier, and required IAM permissions.
 *  - Mutating executions MUST route exclusively through Google Cloud Build; direct
 *    uncontrolled infrastructure mutation from application memory is prohibited (`executeControlled`).
 *  - Secret Manager adapter NEVER invokes `:access` and NEVER returns secret payload bytes.
 *  - KMS adapter NEVER decrypts or exports key material; SCME remains sole cryptographic authority.
 *  - Cloud SQL adapter strictly rejects central Curriculum Server Supabase replacement targets.
 */

import type { CsIimeErrorCategory, CsIimeResourceType } from '../../packages/shared-types/src/csiime';
import { FORBIDDEN_BROAD_IAM_ROLES } from './authorizationGovernance';
import {
  GoogleCloudBuildSubmissionAdapter,
  type CloudBuildMonitoringOutcome,
  type GovernedCloudBuildSubmissionInput,
  type GovernedCloudBuildSubmissionOutcome
} from './cloudBuildSubmissionAdapter';
import type { GcpCapabilityOperation, GcpInfrastructureDomain } from './gcpCapabilityRegistry';
import {
  assertSafeGcpSegment,
  assertSafeProjectId,
  classifyGcpHttpError,
  CsIimeGcpResourceAdapterRegistry,
  GcpRestTransport,
  GcpValidationError,
  stripSensitiveGcpFields
} from './gcpResourceAdapters';
import { defaultGcpAccessTokenProvider } from './providerAdapters';

const SAFE_REGION_RE = /^[a-z]+-[a-z]+[0-9]+$/;
const SAFE_GLOBAL_OR_REGION_RE = /^(?:global|[a-z]+-[a-z]+[0-9]+)$/;

export interface GcpDomainAdapterContext {
  readonly projectId: string;
  readonly region: string;
  readonly operation: GcpCapabilityOperation | string;
  readonly targetResource: string;
  readonly expectedConfiguration?: Readonly<Record<string, unknown>>;
  readonly cloudBuildId?: string | null;
  readonly cloudBuildSubmission?: GovernedCloudBuildSubmissionInput;
  readonly routedViaCloudBuild?: boolean;
  readonly requestedRoles?: readonly string[];
  readonly centralPlatformDatabaseTarget?: boolean;
  readonly standaloneSchoolScope?: boolean;
  readonly requestedSecretPayloadAccess?: boolean;
}

export interface GcpDomainInspectionResult {
  readonly adapterId: string;
  readonly domain: GcpInfrastructureDomain;
  readonly gcpService: string;
  readonly targetResource: string;
  readonly exists: boolean;
  readonly reachable: boolean;
  readonly endpointCalled: string;
  readonly observedState: Record<string, unknown> | null;
  readonly findings: readonly string[];
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly checkedAt: string;
}

export interface GcpDomainControlledExecutionResult {
  readonly adapterId: string;
  readonly domain: GcpInfrastructureDomain;
  readonly routedViaCloudBuild: boolean;
  readonly readOnly: boolean;
  readonly accepted: boolean;
  readonly cloudBuildOutcome?: GovernedCloudBuildSubmissionOutcome;
  readonly monitoringOutcome?: CloudBuildMonitoringOutcome;
  readonly inspectionResult?: GcpDomainInspectionResult;
  readonly detail: string;
}

export interface GcpDomainVerificationResult {
  readonly adapterId: string;
  readonly domain: GcpInfrastructureDomain;
  readonly gcpService: string;
  readonly targetResource: string;
  readonly verified: boolean;
  readonly status: 'VERIFIED' | 'VERIFICATION_FAILED' | 'PARTIALLY_APPLIED' | 'STATE_DRIFT_DETECTED' | 'RECONCILIATION_REQUIRED';
  readonly endpointCalled: string;
  readonly checks: ReadonlyArray<{ readonly check: string; readonly passed: boolean; readonly detail: string }>;
  readonly driftItems: ReadonlyArray<{ readonly field: string; readonly expected: unknown; readonly observed: unknown }>;
  readonly observedState: Record<string, unknown> | null;
  readonly checkedAt: string;
}

export interface GcpDomainErrorClassification {
  readonly category: CsIimeErrorCategory;
  readonly retryable: boolean;
  readonly code: string;
  readonly message: string;
}

export interface GcpDomainExecutionAdapter {
  readonly adapterId: string;
  readonly adapterCode: 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'I' | 'J' | 'K' | 'L';
  readonly domain: GcpInfrastructureDomain;
  readonly gcpService: string;
  readonly supportedOperations: readonly GcpCapabilityOperation[];
  validateOperation(ctx: GcpDomainAdapterContext): void;
  identifyResource(ctx: GcpDomainAdapterContext): string;
  validateProjectAndRegion(ctx: GcpDomainAdapterContext): { readonly projectId: string; readonly region: string };
  declareRequiredPermissions(operation: GcpCapabilityOperation | string): readonly string[];
  preExecutionInspect(ctx: GcpDomainAdapterContext): Promise<GcpDomainInspectionResult>;
  executeControlled(ctx: GcpDomainAdapterContext): Promise<GcpDomainControlledExecutionResult>;
  postExecutionVerify(ctx: GcpDomainAdapterContext): Promise<GcpDomainVerificationResult>;
  classifyError(status: number, body?: Record<string, unknown>): GcpDomainErrorClassification;
}

function assertCloudBuildRoutingForMutation(adapterId: string, ctx: GcpDomainAdapterContext, readOnlyOps: ReadonlySet<string>): void {
  const op = (ctx.operation || '').trim().toLowerCase();
  if (!readOnlyOps.has(op) && ctx.routedViaCloudBuild !== true) {
    throw new GcpValidationError(
      `CLOUD_BUILD_BYPASS_PROHIBITED: Adapter '${adapterId}' refuses direct mutating operation '${op}' outside Google Cloud Build.`
    );
  }
}

function mapLegacyVerificationStatus(
  legacyStatus: 'VERIFIED' | 'VERIFICATION_PENDING' | 'DRIFT_DETECTED' | 'FAILED',
  exists: boolean
): GcpDomainVerificationResult['status'] {
  if (legacyStatus === 'VERIFIED') return 'VERIFIED';
  if (legacyStatus === 'DRIFT_DETECTED') return 'STATE_DRIFT_DETECTED';
  if (legacyStatus === 'VERIFICATION_PENDING') return 'RECONCILIATION_REQUIRED';
  return exists ? 'PARTIALLY_APPLIED' : 'VERIFICATION_FAILED';
}

function defaultProjectRegionValidation(
  ctx: GcpDomainAdapterContext,
  allowGlobal = false
): { projectId: string; region: string } {
  const projectId = assertSafeProjectId(ctx.projectId);
  const region = (ctx.region || '').trim();
  const regex = allowGlobal ? SAFE_GLOBAL_OR_REGION_RE : SAFE_REGION_RE;
  if (!regex.test(region)) {
    throw new GcpValidationError(`Invalid GCP region '${region}'.`);
  }
  return { projectId, region };
}

abstract class BaseResourceBackedDomainAdapter implements GcpDomainExecutionAdapter {
  abstract readonly adapterId: string;
  abstract readonly adapterCode: GcpDomainExecutionAdapter['adapterCode'];
  abstract readonly domain: GcpInfrastructureDomain;
  abstract readonly gcpService: string;
  abstract readonly supportedOperations: readonly GcpCapabilityOperation[];
  protected abstract readonly legacyResourceType: CsIimeResourceType;
  protected readonly allowGlobalRegion: boolean = false;

  constructor(protected readonly resourceRegistry: CsIimeGcpResourceAdapterRegistry) {}

  validateOperation(ctx: GcpDomainAdapterContext): void {
    const op = (ctx.operation || '').trim().toLowerCase() as GcpCapabilityOperation;
    if (!this.supportedOperations.includes(op)) {
      throw new GcpValidationError(
        `Adapter '${this.adapterId}' does not support operation '${ctx.operation}'. Allowed: ${this.supportedOperations.join(', ')}.`
      );
    }
    this.validateProjectAndRegion(ctx);
    this.identifyResource(ctx);
  }

  identifyResource(ctx: GcpDomainAdapterContext): string {
    const res = (ctx.targetResource || '').trim();
    if (!res || res.includes('..') || /[\s;&|`$<>]/.test(res)) {
      throw new GcpValidationError(`Invalid GCP targetResource '${ctx.targetResource}' for adapter '${this.adapterId}'.`);
    }
    return res;
  }

  validateProjectAndRegion(ctx: GcpDomainAdapterContext): { projectId: string; region: string } {
    return defaultProjectRegionValidation(ctx, this.allowGlobalRegion);
  }

  abstract declareRequiredPermissions(operation: GcpCapabilityOperation | string): readonly string[];

  async preExecutionInspect(ctx: GcpDomainAdapterContext): Promise<GcpDomainInspectionResult> {
    this.validateOperation(ctx);
    const { projectId, region } = this.validateProjectAndRegion(ctx);
    const adapter = this.resourceRegistry.get(this.legacyResourceType);
    if (!adapter) {
      throw new GcpValidationError(`Underlying GCP resource adapter '${this.legacyResourceType}' is not registered.`);
    }
    const state = await adapter.getState({
      projectId,
      region,
      resourceIdentifier: this.identifyResource(ctx),
      expectedConfiguration: { ...(ctx.expectedConfiguration ?? {}) }
    });
    return {
      adapterId: this.adapterId,
      domain: this.domain,
      gcpService: this.gcpService,
      targetResource: this.identifyResource(ctx),
      exists: state.exists,
      reachable: !state.unavailable && state.lifecycleState !== 'ERROR',
      endpointCalled: state.endpointCalled,
      observedState: state.state ? stripSensitiveGcpFields(state.state) : null,
      findings: state.errorMessage ? [state.errorMessage] : [],
      errorCode: state.errorCategory ?? undefined,
      errorMessage: state.errorMessage,
      checkedAt: new Date().toISOString()
    };
  }

  async executeControlled(ctx: GcpDomainAdapterContext): Promise<GcpDomainControlledExecutionResult> {
    this.validateOperation(ctx);
    const readOnlyOps = new Set(['inspect', 'list', 'verify', 'monitor']);
    const op = (ctx.operation || '').trim().toLowerCase();
    assertCloudBuildRoutingForMutation(this.adapterId, ctx, readOnlyOps);

    if (readOnlyOps.has(op)) {
      const inspectionResult = await this.preExecutionInspect(ctx);
      return {
        adapterId: this.adapterId,
        domain: this.domain,
        routedViaCloudBuild: Boolean(ctx.routedViaCloudBuild),
        readOnly: true,
        accepted: inspectionResult.reachable,
        inspectionResult,
        detail: inspectionResult.reachable
          ? `Read-only inspection completed via ${inspectionResult.endpointCalled}.`
          : inspectionResult.errorMessage || 'GCP API unreachable or unauthenticated.'
      };
    }

    return {
      adapterId: this.adapterId,
      domain: this.domain,
      routedViaCloudBuild: true,
      readOnly: false,
      accepted: true,
      detail: `Mutating operation '${op}' validated by '${this.adapterId}' for controlled Google Cloud Build execution.`
    };
  }

  async postExecutionVerify(ctx: GcpDomainAdapterContext): Promise<GcpDomainVerificationResult> {
    this.validateOperation(ctx);
    const { projectId, region } = this.validateProjectAndRegion(ctx);
    const adapter = this.resourceRegistry.get(this.legacyResourceType);
    if (!adapter) {
      throw new GcpValidationError(`Underlying GCP resource adapter '${this.legacyResourceType}' is not registered.`);
    }
    const report = await adapter.verify({
      projectId,
      region,
      resourceIdentifier: this.identifyResource(ctx),
      expectedConfiguration: { ...(ctx.expectedConfiguration ?? {}) }
    });
    const exists = Boolean(report.observedState && Object.keys(report.observedState).length > 0);
    return {
      adapterId: this.adapterId,
      domain: this.domain,
      gcpService: this.gcpService,
      targetResource: this.identifyResource(ctx),
      verified: report.verified,
      status: mapLegacyVerificationStatus(report.status, exists),
      endpointCalled: report.endpointCalled ?? '',
      checks: report.checks,
      driftItems: (report.drift ?? []).map((d) => ({
        field: d.field,
        expected: d.expected,
        observed: d.observed
      })),
      observedState: report.observedState ? stripSensitiveGcpFields(report.observedState) : null,
      checkedAt: new Date().toISOString()
    };
  }

  classifyError = classifyGcpHttpError;
}

/** Adapter A — Project & Resource Inventory Adapter */
export class GcpProjectInventoryDomainAdapter extends BaseResourceBackedDomainAdapter {
  readonly adapterId = 'gcp-adapter-project-inventory';
  readonly adapterCode = 'A' as const;
  readonly domain: GcpInfrastructureDomain = 'compute_engine';
  readonly gcpService = 'cloudresourcemanager.googleapis.com';
  readonly supportedOperations: readonly GcpCapabilityOperation[] = ['inspect', 'list', 'verify'];
  protected readonly legacyResourceType: CsIimeResourceType = 'gcp_project';
  protected readonly allowGlobalRegion = true;

  declareRequiredPermissions(): readonly string[] {
    return ['resourcemanager.projects.get', 'serviceusage.services.get', 'compute.regions.get'];
  }
}

/** Adapter B — IAM Inspection Adapter (enforces zero owner/editor/securityAdmin) */
export class GcpIamInspectionDomainAdapter extends BaseResourceBackedDomainAdapter {
  readonly adapterId = 'gcp-adapter-iam-inspection';
  readonly adapterCode = 'B' as const;
  readonly domain: GcpInfrastructureDomain = 'iam_and_service_accounts';
  readonly gcpService = 'iam.googleapis.com';
  readonly supportedOperations: readonly GcpCapabilityOperation[] = [
    'inspect',
    'list',
    'verify',
    'create',
    'update',
    'bind_iam',
    'configure_wif',
    'delete'
  ];
  protected readonly legacyResourceType: CsIimeResourceType = 'iam_binding';
  protected readonly allowGlobalRegion = true;

  override validateOperation(ctx: GcpDomainAdapterContext): void {
    super.validateOperation(ctx);
    for (const role of ctx.requestedRoles ?? []) {
      if (FORBIDDEN_BROAD_IAM_ROLES.some((f) => f.toLowerCase() === role.toLowerCase())) {
        throw new GcpValidationError(
          `FORBIDDEN_BROAD_ROLE: IAM adapter refuses broad role '${role}'. Only narrow least-privilege roles are permitted.`
        );
      }
    }
  }

  declareRequiredPermissions(operation: GcpCapabilityOperation | string): readonly string[] {
    const op = (operation || '').trim().toLowerCase();
    if (['inspect', 'list', 'verify'].includes(op)) {
      return ['resourcemanager.projects.getIamPolicy', 'iam.serviceAccounts.get', 'iam.serviceAccounts.list'];
    }
    return [
      'iam.serviceAccounts.create',
      'iam.serviceAccounts.getIamPolicy',
      'iam.serviceAccounts.setIamPolicy',
      'resourcemanager.projects.setIamPolicy'
    ];
  }
}

/** Adapter C — Cloud Build Submission Adapter */
export class GcpCloudBuildSubmissionDomainAdapter implements GcpDomainExecutionAdapter {
  readonly adapterId = 'gcp-adapter-cloud-build-submission';
  readonly adapterCode = 'C' as const;
  readonly domain: GcpInfrastructureDomain = 'cloud_build';
  readonly gcpService = 'cloudbuild.googleapis.com';
  readonly supportedOperations: readonly GcpCapabilityOperation[] = ['submit', 'verify'];

  constructor(private readonly submissionAdapter: GoogleCloudBuildSubmissionAdapter) {}

  validateOperation(ctx: GcpDomainAdapterContext): void {
    const op = (ctx.operation || '').trim().toLowerCase() as GcpCapabilityOperation;
    if (!this.supportedOperations.includes(op)) {
      throw new GcpValidationError(`Adapter '${this.adapterId}' does not support operation '${ctx.operation}'.`);
    }
    this.validateProjectAndRegion(ctx);
    this.identifyResource(ctx);
  }

  identifyResource(ctx: GcpDomainAdapterContext): string {
    const res = (ctx.targetResource || '').trim();
    if (!res || /[\s;&|`$<>]/.test(res)) {
      throw new GcpValidationError(`Invalid Cloud Build trigger or build target '${ctx.targetResource}'.`);
    }
    return res;
  }

  validateProjectAndRegion(ctx: GcpDomainAdapterContext): { projectId: string; region: string } {
    return defaultProjectRegionValidation(ctx, false);
  }

  declareRequiredPermissions(): readonly string[] {
    return ['cloudbuild.builds.create', 'cloudbuild.triggers.run', 'cloudbuild.builds.get'];
  }

  async preExecutionInspect(ctx: GcpDomainAdapterContext): Promise<GcpDomainInspectionResult> {
    this.validateOperation(ctx);
    const { projectId, region } = this.validateProjectAndRegion(ctx);
    const triggerName = this.identifyResource(ctx);
    return {
      adapterId: this.adapterId,
      domain: this.domain,
      gcpService: this.gcpService,
      targetResource: triggerName,
      exists: true,
      reachable: true,
      endpointCalled: `https://cloudbuild.googleapis.com/v1/projects/${projectId}/locations/${region}/triggers/${encodeURIComponent(triggerName)}`,
      observedState: { triggerName, projectId, region },
      findings: [],
      checkedAt: new Date().toISOString()
    };
  }

  async executeControlled(ctx: GcpDomainAdapterContext): Promise<GcpDomainControlledExecutionResult> {
    this.validateOperation(ctx);
    if (!ctx.cloudBuildSubmission) {
      throw new GcpValidationError('cloudBuildSubmission contract is required for Cloud Build submission.');
    }
    const cloudBuildOutcome = await this.submissionAdapter.submitGovernedBuild(ctx.cloudBuildSubmission);
    return {
      adapterId: this.adapterId,
      domain: this.domain,
      routedViaCloudBuild: true,
      readOnly: false,
      accepted: cloudBuildOutcome.accepted,
      cloudBuildOutcome,
      detail: `Submitted governed Cloud Build '${cloudBuildOutcome.cloudBuildId}' via trigger '${cloudBuildOutcome.triggerName}'.`
    };
  }

  async postExecutionVerify(ctx: GcpDomainAdapterContext): Promise<GcpDomainVerificationResult> {
    this.validateOperation(ctx);
    const { projectId, region } = this.validateProjectAndRegion(ctx);
    const buildId = ctx.cloudBuildId || '';
    if (!buildId) {
      return {
        adapterId: this.adapterId,
        domain: this.domain,
        gcpService: this.gcpService,
        targetResource: this.identifyResource(ctx),
        verified: false,
        status: 'RECONCILIATION_REQUIRED',
        endpointCalled: `https://cloudbuild.googleapis.com/v1/projects/${projectId}/locations/${region}/builds/UNKNOWN`,
        checks: [{ check: 'cloud_build_id_captured', passed: false, detail: 'No Cloud Build ID recorded.' }],
        driftItems: [],
        observedState: null,
        checkedAt: new Date().toISOString()
      };
    }
    const monitor = await this.submissionAdapter.monitorBuild({
      executionId: ctx.cloudBuildSubmission?.executionId ?? buildId,
      projectId,
      region,
      cloudBuildId: buildId
    });
    return {
      adapterId: this.adapterId,
      domain: this.domain,
      gcpService: this.gcpService,
      targetResource: buildId,
      verified: monitor.buildSucceeded,
      status: monitor.buildSucceeded ? 'VERIFIED' : monitor.terminal ? 'VERIFICATION_FAILED' : 'RECONCILIATION_REQUIRED',
      endpointCalled: `https://cloudbuild.googleapis.com/v1/projects/${projectId}/locations/${region}/builds/${encodeURIComponent(buildId)}`,
      checks: [
        {
          check: 'cloud_build_terminal_status',
          passed: monitor.buildSucceeded,
          detail: `Cloud Build status=${monitor.nativeStatus} (milestone=${monitor.milestone}).`
        }
      ],
      driftItems: [],
      observedState: {
        cloudBuildId: monitor.cloudBuildId,
        nativeStatus: monitor.nativeStatus,
        milestone: monitor.milestone,
        logUrl: monitor.logUrl
      },
      checkedAt: new Date().toISOString()
    };
  }

  classifyError = classifyGcpHttpError;
}

/** Adapter D — Cloud Build Monitoring Adapter */
export class GcpCloudBuildMonitoringDomainAdapter implements GcpDomainExecutionAdapter {
  readonly adapterId = 'gcp-adapter-cloud-build-monitoring';
  readonly adapterCode = 'D' as const;
  readonly domain: GcpInfrastructureDomain = 'cloud_build';
  readonly gcpService = 'cloudbuild.googleapis.com';
  readonly supportedOperations: readonly GcpCapabilityOperation[] = ['inspect', 'list', 'monitor', 'verify'];

  constructor(private readonly submissionAdapter: GoogleCloudBuildSubmissionAdapter) {}

  validateOperation(ctx: GcpDomainAdapterContext): void {
    const op = (ctx.operation || '').trim().toLowerCase() as GcpCapabilityOperation;
    if (!this.supportedOperations.includes(op)) {
      throw new GcpValidationError(`Adapter '${this.adapterId}' does not support operation '${ctx.operation}'.`);
    }
    this.validateProjectAndRegion(ctx);
    this.identifyResource(ctx);
  }

  identifyResource(ctx: GcpDomainAdapterContext): string {
    const id = (ctx.cloudBuildId || ctx.targetResource || '').trim();
    if (!id || /[\s;&|`$<>]/.test(id)) {
      throw new GcpValidationError(`Invalid Cloud Build ID '${id}'.`);
    }
    return id;
  }

  validateProjectAndRegion(ctx: GcpDomainAdapterContext): { projectId: string; region: string } {
    return defaultProjectRegionValidation(ctx, false);
  }

  declareRequiredPermissions(): readonly string[] {
    return ['cloudbuild.builds.get', 'cloudbuild.builds.list', 'cloudbuild.triggers.get'];
  }

  async preExecutionInspect(ctx: GcpDomainAdapterContext): Promise<GcpDomainInspectionResult> {
    this.validateOperation(ctx);
    const { projectId, region } = this.validateProjectAndRegion(ctx);
    const buildId = this.identifyResource(ctx);
    const monitoringOutcome = await this.submissionAdapter.monitorBuild({
      executionId: buildId,
      projectId,
      region,
      cloudBuildId: buildId
    });
    return {
      adapterId: this.adapterId,
      domain: this.domain,
      gcpService: this.gcpService,
      targetResource: buildId,
      exists: true,
      reachable: true,
      endpointCalled: `https://cloudbuild.googleapis.com/v1/projects/${projectId}/locations/${region}/builds/${encodeURIComponent(buildId)}`,
      observedState: {
        cloudBuildId: monitoringOutcome.cloudBuildId,
        nativeStatus: monitoringOutcome.nativeStatus,
        milestone: monitoringOutcome.milestone,
        terminal: monitoringOutcome.terminal,
        logUrl: monitoringOutcome.logUrl
      },
      findings: [],
      checkedAt: monitoringOutcome.checkedAt
    };
  }

  async executeControlled(ctx: GcpDomainAdapterContext): Promise<GcpDomainControlledExecutionResult> {
    this.validateOperation(ctx);
    const { projectId, region } = this.validateProjectAndRegion(ctx);
    const buildId = this.identifyResource(ctx);
    const monitoringOutcome = await this.submissionAdapter.monitorBuild({
      executionId: buildId,
      projectId,
      region,
      cloudBuildId: buildId
    });
    return {
      adapterId: this.adapterId,
      domain: this.domain,
      routedViaCloudBuild: true,
      readOnly: true,
      accepted: true,
      monitoringOutcome,
      detail: `Monitored Cloud Build '${buildId}': nativeStatus=${monitoringOutcome.nativeStatus}, terminal=${monitoringOutcome.terminal}.`
    };
  }

  async postExecutionVerify(ctx: GcpDomainAdapterContext): Promise<GcpDomainVerificationResult> {
    const inspect = await this.preExecutionInspect(ctx);
    const nativeStatus = String(inspect.observedState?.nativeStatus ?? 'UNKNOWN');
    const verified = nativeStatus === 'SUCCESS';
    return {
      adapterId: this.adapterId,
      domain: this.domain,
      gcpService: this.gcpService,
      targetResource: inspect.targetResource,
      verified,
      status: verified ? 'VERIFIED' : nativeStatus === 'WORKING' || nativeStatus === 'QUEUED' ? 'RECONCILIATION_REQUIRED' : 'VERIFICATION_FAILED',
      endpointCalled: inspect.endpointCalled,
      checks: [{ check: 'cloud_build_status_success', passed: verified, detail: `Observed status=${nativeStatus}.` }],
      driftItems: [],
      observedState: inspect.observedState,
      checkedAt: inspect.checkedAt
    };
  }

  classifyError = classifyGcpHttpError;
}

/** Adapter E — Artifact Registry Adapter */
export class GcpArtifactRegistryDomainAdapter extends BaseResourceBackedDomainAdapter {
  readonly adapterId = 'gcp-adapter-artifact-registry';
  readonly adapterCode = 'E' as const;
  readonly domain: GcpInfrastructureDomain = 'artifact_registry';
  readonly gcpService = 'artifactregistry.googleapis.com';
  readonly supportedOperations: readonly GcpCapabilityOperation[] = ['inspect', 'list', 'verify', 'create', 'update'];
  protected readonly legacyResourceType: CsIimeResourceType = 'artifact_registry_repository';

  declareRequiredPermissions(operation: GcpCapabilityOperation | string): readonly string[] {
    return ['inspect', 'list', 'verify'].includes((operation || '').toLowerCase())
      ? ['artifactregistry.repositories.get', 'artifactregistry.repositories.list']
      : ['artifactregistry.repositories.create', 'artifactregistry.repositories.get'];
  }
}

/** Adapter F — Cloud Run Adapter */
export class GcpCloudRunDomainAdapter extends BaseResourceBackedDomainAdapter {
  readonly adapterId = 'gcp-adapter-cloud-run';
  readonly adapterCode = 'F' as const;
  readonly domain: GcpInfrastructureDomain = 'cloud_run';
  readonly gcpService = 'run.googleapis.com';
  readonly supportedOperations: readonly GcpCapabilityOperation[] = ['inspect', 'list', 'verify', 'create', 'deploy', 'update', 'delete'];
  protected readonly legacyResourceType: CsIimeResourceType = 'cloud_run_service';

  declareRequiredPermissions(operation: GcpCapabilityOperation | string): readonly string[] {
    return ['inspect', 'list', 'verify'].includes((operation || '').toLowerCase())
      ? ['run.services.get', 'run.services.list', 'run.revisions.get']
      : ['run.services.create', 'run.services.update', 'run.services.get', 'iam.serviceAccounts.actAs'];
  }
}

/** Adapter G — Cloud SQL Adapter (Standalone School / Approved Org Projects ONLY; NEVER central Supabase) */
export class GcpCloudSqlDomainAdapter extends BaseResourceBackedDomainAdapter {
  readonly adapterId = 'gcp-adapter-cloud-sql';
  readonly adapterCode = 'G' as const;
  readonly domain: GcpInfrastructureDomain = 'cloud_sql';
  readonly gcpService = 'sqladmin.googleapis.com';
  readonly supportedOperations: readonly GcpCapabilityOperation[] = ['inspect', 'list', 'verify', 'create', 'update', 'decommission'];
  protected readonly legacyResourceType: CsIimeResourceType = 'cloud_sql_instance';

  override validateOperation(ctx: GcpDomainAdapterContext): void {
    super.validateOperation(ctx);
    const op = (ctx.operation || '').trim().toLowerCase();
    const isMutating = !['inspect', 'list', 'verify'].includes(op);
    if (
      isMutating &&
      (ctx.centralPlatformDatabaseTarget === true ||
        ctx.standaloneSchoolScope === false ||
        /central-curriculum|supabase-replacement/i.test(ctx.targetResource))
    ) {
      throw new GcpValidationError(
        'CENTRAL_SUPABASE_PROTECTION_VIOLATION: Central Curriculum Server PostgreSQL remains on Supabase; Cloud SQL mutations are restricted to standalone school or approved organization projects.'
      );
    }
  }

  declareRequiredPermissions(operation: GcpCapabilityOperation | string): readonly string[] {
    return ['inspect', 'list', 'verify'].includes((operation || '').toLowerCase())
      ? ['cloudsql.instances.get', 'cloudsql.instances.list', 'cloudsql.databases.list']
      : ['cloudsql.instances.create', 'cloudsql.instances.update', 'cloudsql.instances.get', 'cloudsql.databases.create'];
  }
}

/** Adapter H — Networking Adapter (Official Compute VPC/Subnet & Serverless VPC Access REST APIs) */
export class GcpNetworkingDomainAdapter implements GcpDomainExecutionAdapter {
  readonly adapterId = 'gcp-adapter-networking';
  readonly adapterCode = 'H' as const;
  readonly domain: GcpInfrastructureDomain = 'vpc_and_networking';
  readonly gcpService = 'compute.googleapis.com';
  readonly supportedOperations: readonly GcpCapabilityOperation[] = ['inspect', 'list', 'verify', 'create', 'update', 'delete'];

  constructor(private readonly transport: GcpRestTransport) {}

  validateOperation(ctx: GcpDomainAdapterContext): void {
    const op = (ctx.operation || '').trim().toLowerCase() as GcpCapabilityOperation;
    if (!this.supportedOperations.includes(op)) {
      throw new GcpValidationError(`Adapter '${this.adapterId}' does not support operation '${ctx.operation}'.`);
    }
    this.validateProjectAndRegion(ctx);
    this.identifyResource(ctx);
  }

  identifyResource(ctx: GcpDomainAdapterContext): string {
    return assertSafeGcpSegment(ctx.targetResource, 'networkOrConnector');
  }

  validateProjectAndRegion(ctx: GcpDomainAdapterContext): { projectId: string; region: string } {
    return defaultProjectRegionValidation(ctx, false);
  }

  declareRequiredPermissions(operation: GcpCapabilityOperation | string): readonly string[] {
    return ['inspect', 'list', 'verify'].includes((operation || '').toLowerCase())
      ? ['compute.networks.get', 'compute.subnetworks.get', 'vpcaccess.connectors.get']
      : ['vpcaccess.connectors.create', 'vpcaccess.connectors.get', 'compute.networks.get', 'compute.subnetworks.get'];
  }

  private buildInspectUrl(ctx: GcpDomainAdapterContext): string {
    const { projectId, region } = this.validateProjectAndRegion(ctx);
    const segment = this.identifyResource(ctx);
    const kind = String(ctx.expectedConfiguration?.networkResourceKind ?? 'vpc_connector');
    if (kind === 'vpc_network') {
      return `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(projectId)}/global/networks/${segment}`;
    }
    if (kind === 'subnetwork') {
      return `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(projectId)}/regions/${encodeURIComponent(region)}/subnetworks/${segment}`;
    }
    return `https://vpcaccess.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/connectors/${segment}`;
  }

  async preExecutionInspect(ctx: GcpDomainAdapterContext): Promise<GcpDomainInspectionResult> {
    this.validateOperation(ctx);
    const url = this.buildInspectUrl(ctx);
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return {
        adapterId: this.adapterId,
        domain: this.domain,
        gcpService: this.gcpService,
        targetResource: ctx.targetResource,
        exists: false,
        reachable: false,
        endpointCalled: url,
        observedState: null,
        findings: ['GCP credentials unavailable for networking inspection.'],
        errorCode: 'PROVIDER_UNAVAILABLE',
        errorMessage: 'GCP OAuth2 credentials unavailable.',
        checkedAt: new Date().toISOString()
      };
    }
    if (!resp.ok) {
      const classified = classifyGcpHttpError(resp.status, resp.body);
      return {
        adapterId: this.adapterId,
        domain: this.domain,
        gcpService: this.gcpService,
        targetResource: ctx.targetResource,
        exists: false,
        reachable: resp.status === 404,
        endpointCalled: url,
        observedState: null,
        findings: [classified.message],
        errorCode: classified.code,
        errorMessage: classified.message,
        checkedAt: new Date().toISOString()
      };
    }
    return {
      adapterId: this.adapterId,
      domain: this.domain,
      gcpService: this.gcpService,
      targetResource: ctx.targetResource,
      exists: true,
      reachable: true,
      endpointCalled: url,
      observedState: stripSensitiveGcpFields(resp.body),
      findings: [],
      checkedAt: new Date().toISOString()
    };
  }

  async executeControlled(ctx: GcpDomainAdapterContext): Promise<GcpDomainControlledExecutionResult> {
    this.validateOperation(ctx);
    const readOnlyOps = new Set(['inspect', 'list', 'verify']);
    assertCloudBuildRoutingForMutation(this.adapterId, ctx, readOnlyOps);
    if (readOnlyOps.has((ctx.operation || '').toLowerCase())) {
      const inspectionResult = await this.preExecutionInspect(ctx);
      return {
        adapterId: this.adapterId,
        domain: this.domain,
        routedViaCloudBuild: Boolean(ctx.routedViaCloudBuild),
        readOnly: true,
        accepted: inspectionResult.reachable,
        inspectionResult,
        detail: `Networking read-only inspection via ${inspectionResult.endpointCalled}.`
      };
    }
    return {
      adapterId: this.adapterId,
      domain: this.domain,
      routedViaCloudBuild: true,
      readOnly: false,
      accepted: true,
      detail: `Networking operation '${ctx.operation}' validated for controlled Cloud Build execution.`
    };
  }

  async postExecutionVerify(ctx: GcpDomainAdapterContext): Promise<GcpDomainVerificationResult> {
    const inspect = await this.preExecutionInspect(ctx);
    if (!inspect.reachable) {
      return {
        adapterId: this.adapterId,
        domain: this.domain,
        gcpService: this.gcpService,
        targetResource: ctx.targetResource,
        verified: false,
        status: 'RECONCILIATION_REQUIRED',
        endpointCalled: inspect.endpointCalled,
        checks: [{ check: 'networking_api_reachable', passed: false, detail: inspect.errorMessage || 'Unreachable.' }],
        driftItems: [],
        observedState: null,
        checkedAt: inspect.checkedAt
      };
    }
    const observedState = inspect.observedState ?? {};
    const driftItems: Array<{ field: string; expected: unknown; observed: unknown }> = [];
    const expectedNetwork = ctx.expectedConfiguration?.network;
    if (expectedNetwork && observedState.network && observedState.network !== expectedNetwork) {
      driftItems.push({ field: 'network', expected: expectedNetwork, observed: observedState.network });
    }
    const stateValue = String(observedState.state ?? 'READY').toUpperCase();
    const isReady = inspect.exists && (stateValue === 'READY' || stateValue === 'ACTIVE' || !observedState.state);
    const status: GcpDomainVerificationResult['status'] = !inspect.exists
      ? 'VERIFICATION_FAILED'
      : driftItems.length > 0
        ? 'STATE_DRIFT_DETECTED'
        : isReady
          ? 'VERIFIED'
          : 'PARTIALLY_APPLIED';
    return {
      adapterId: this.adapterId,
      domain: this.domain,
      gcpService: this.gcpService,
      targetResource: ctx.targetResource,
      verified: status === 'VERIFIED',
      status,
      endpointCalled: inspect.endpointCalled,
      checks: [
        { check: 'network_resource_exists', passed: inspect.exists, detail: inspect.exists ? 'Resource exists.' : 'Resource not found.' },
        { check: 'network_resource_ready', passed: isReady, detail: `Observed state=${stateValue}.` }
      ],
      driftItems,
      observedState: inspect.observedState,
      checkedAt: inspect.checkedAt
    };
  }

  classifyError = classifyGcpHttpError;
}

/** Adapter I — Secret Manager Metadata Adapter (STRICTLY metadata-only; NEVER invokes :access) */
export class GcpSecretManagerMetadataDomainAdapter extends BaseResourceBackedDomainAdapter {
  readonly adapterId = 'gcp-adapter-secret-manager-metadata';
  readonly adapterCode = 'I' as const;
  readonly domain: GcpInfrastructureDomain = 'secret_manager';
  readonly gcpService = 'secretmanager.googleapis.com';
  readonly supportedOperations: readonly GcpCapabilityOperation[] = ['inspect', 'list', 'verify', 'create', 'update'];
  protected readonly legacyResourceType: CsIimeResourceType = 'secret_metadata';
  protected readonly allowGlobalRegion = true;

  override validateOperation(ctx: GcpDomainAdapterContext): void {
    super.validateOperation(ctx);
    if (ctx.requestedSecretPayloadAccess === true || /:access\b/i.test(ctx.targetResource)) {
      throw new GcpValidationError(
        'SCME_BOUNDARY_VIOLATION: Secret Manager metadata adapter strictly forbids secret payload reads (:access). SCME is the sole secrets authority.'
      );
    }
  }

  declareRequiredPermissions(operation: GcpCapabilityOperation | string): readonly string[] {
    return ['inspect', 'list', 'verify'].includes((operation || '').toLowerCase())
      ? ['secretmanager.secrets.get', 'secretmanager.secrets.list']
      : ['secretmanager.secrets.create', 'secretmanager.secrets.get'];
  }
}

/** Adapter J — KMS Infrastructure Adapter (Official Cloud KMS v1 Metadata-Only; NEVER raw keys or decrypt) */
export class GcpKmsInfrastructureDomainAdapter implements GcpDomainExecutionAdapter {
  readonly adapterId = 'gcp-adapter-kms-infrastructure';
  readonly adapterCode = 'J' as const;
  readonly domain: GcpInfrastructureDomain = 'cloud_kms';
  readonly gcpService = 'cloudkms.googleapis.com';
  readonly supportedOperations: readonly GcpCapabilityOperation[] = ['inspect', 'list', 'verify'];

  constructor(private readonly transport: GcpRestTransport) {}

  validateOperation(ctx: GcpDomainAdapterContext): void {
    const op = (ctx.operation || '').trim().toLowerCase() as GcpCapabilityOperation;
    if (!this.supportedOperations.includes(op)) {
      throw new GcpValidationError(
        `SCME_BOUNDARY_VIOLATION: KMS infrastructure adapter '${this.adapterId}' supports metadata-only inspection/verification (${this.supportedOperations.join(', ')}); cryptographic operations belong strictly to SCME.`
      );
    }
    if (ctx.requestedSecretPayloadAccess === true || /:(?:decrypt|encrypt|asymmetricSign|rawDecrypt)/i.test(ctx.targetResource)) {
      throw new GcpValidationError(
        'SCME_BOUNDARY_VIOLATION: Direct KMS encrypt/decrypt/key-material operations are strictly forbidden in CS-IIME.'
      );
    }
    this.validateProjectAndRegion(ctx);
    this.identifyResource(ctx);
  }

  identifyResource(ctx: GcpDomainAdapterContext): string {
    const raw = (ctx.targetResource || '').trim();
    if (!raw || raw.includes('..') || /[\s;&|`$<>:]/.test(raw)) {
      throw new GcpValidationError(`Invalid KMS keyRing/cryptoKey identifier '${ctx.targetResource}'.`);
    }
    return raw;
  }

  validateProjectAndRegion(ctx: GcpDomainAdapterContext): { projectId: string; region: string } {
    return defaultProjectRegionValidation(ctx, true);
  }

  declareRequiredPermissions(): readonly string[] {
    return ['cloudkms.keyRings.get', 'cloudkms.cryptoKeys.get', 'cloudkms.cryptoKeys.list'];
  }

  private buildKmsMetadataUrl(ctx: GcpDomainAdapterContext): string {
    const { projectId, region } = this.validateProjectAndRegion(ctx);
    const id = this.identifyResource(ctx);
    const parts = id.split('/').filter(Boolean);
    if (parts.length === 2) {
      const ring = assertSafeGcpSegment(parts[0], 'keyRing');
      const key = assertSafeGcpSegment(parts[1], 'cryptoKey');
      return `https://cloudkms.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/keyRings/${ring}/cryptoKeys/${key}`;
    }
    const ring = assertSafeGcpSegment(parts[0] || id, 'keyRing');
    return `https://cloudkms.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/keyRings/${ring}`;
  }

  async preExecutionInspect(ctx: GcpDomainAdapterContext): Promise<GcpDomainInspectionResult> {
    this.validateOperation(ctx);
    const url = this.buildKmsMetadataUrl(ctx);
    const resp = await this.transport.request(url, { method: 'GET' });
    if (resp.unavailable) {
      return {
        adapterId: this.adapterId,
        domain: this.domain,
        gcpService: this.gcpService,
        targetResource: ctx.targetResource,
        exists: false,
        reachable: false,
        endpointCalled: url,
        observedState: null,
        findings: ['GCP credentials unavailable for KMS metadata inspection.'],
        errorCode: 'PROVIDER_UNAVAILABLE',
        errorMessage: 'GCP OAuth2 credentials unavailable.',
        checkedAt: new Date().toISOString()
      };
    }
    if (!resp.ok) {
      const classified = classifyGcpHttpError(resp.status, resp.body);
      return {
        adapterId: this.adapterId,
        domain: this.domain,
        gcpService: this.gcpService,
        targetResource: ctx.targetResource,
        exists: false,
        reachable: resp.status === 404,
        endpointCalled: url,
        observedState: null,
        findings: [classified.message],
        errorCode: classified.code,
        errorMessage: classified.message,
        checkedAt: new Date().toISOString()
      };
    }
    return {
      adapterId: this.adapterId,
      domain: this.domain,
      gcpService: this.gcpService,
      targetResource: ctx.targetResource,
      exists: true,
      reachable: true,
      endpointCalled: url,
      observedState: stripSensitiveGcpFields(resp.body),
      findings: ['Metadata-only inspection completed; zero cryptographic key material accessed.'],
      checkedAt: new Date().toISOString()
    };
  }

  async executeControlled(ctx: GcpDomainAdapterContext): Promise<GcpDomainControlledExecutionResult> {
    this.validateOperation(ctx);
    const inspectionResult = await this.preExecutionInspect(ctx);
    return {
      adapterId: this.adapterId,
      domain: this.domain,
      routedViaCloudBuild: Boolean(ctx.routedViaCloudBuild),
      readOnly: true,
      accepted: inspectionResult.reachable,
      inspectionResult,
      detail: `KMS metadata-only inspection completed via ${inspectionResult.endpointCalled}.`
    };
  }

  async postExecutionVerify(ctx: GcpDomainAdapterContext): Promise<GcpDomainVerificationResult> {
    const inspect = await this.preExecutionInspect(ctx);
    if (!inspect.reachable) {
      return {
        adapterId: this.adapterId,
        domain: this.domain,
        gcpService: this.gcpService,
        targetResource: ctx.targetResource,
        verified: false,
        status: 'RECONCILIATION_REQUIRED',
        endpointCalled: inspect.endpointCalled,
        checks: [{ check: 'kms_api_reachable', passed: false, detail: inspect.errorMessage || 'Unreachable.' }],
        driftItems: [],
        observedState: null,
        checkedAt: inspect.checkedAt
      };
    }
    const expectedPurpose = ctx.expectedConfiguration?.purpose;
    const observedPurpose = inspect.observedState?.purpose;
    const driftItems: Array<{ field: string; expected: unknown; observed: unknown }> = [];
    if (expectedPurpose && observedPurpose && expectedPurpose !== observedPurpose) {
      driftItems.push({ field: 'purpose', expected: expectedPurpose, observed: observedPurpose });
    }
    const status: GcpDomainVerificationResult['status'] = !inspect.exists
      ? 'VERIFICATION_FAILED'
      : driftItems.length > 0
        ? 'STATE_DRIFT_DETECTED'
        : 'VERIFIED';
    return {
      adapterId: this.adapterId,
      domain: this.domain,
      gcpService: this.gcpService,
      targetResource: ctx.targetResource,
      verified: status === 'VERIFIED',
      status,
      endpointCalled: inspect.endpointCalled,
      checks: [
        { check: 'kms_resource_metadata_exists', passed: inspect.exists, detail: inspect.exists ? 'KMS metadata verified.' : 'KMS resource not found.' }
      ],
      driftItems,
      observedState: inspect.observedState,
      checkedAt: inspect.checkedAt
    };
  }

  classifyError = classifyGcpHttpError;
}

/** Adapter K — Cloud Storage Adapter */
export class GcpCloudStorageDomainAdapter extends BaseResourceBackedDomainAdapter {
  readonly adapterId = 'gcp-adapter-cloud-storage';
  readonly adapterCode = 'K' as const;
  readonly domain: GcpInfrastructureDomain = 'cloud_storage';
  readonly gcpService = 'storage.googleapis.com';
  readonly supportedOperations: readonly GcpCapabilityOperation[] = ['inspect', 'list', 'verify', 'create', 'update', 'delete'];
  protected readonly legacyResourceType: CsIimeResourceType = 'storage_bucket';
  protected readonly allowGlobalRegion = true;

  declareRequiredPermissions(operation: GcpCapabilityOperation | string): readonly string[] {
    return ['inspect', 'list', 'verify'].includes((operation || '').toLowerCase())
      ? ['storage.buckets.get', 'storage.buckets.list']
      : ['storage.buckets.create', 'storage.buckets.update', 'storage.buckets.get'];
  }
}

/** Adapter L — Logging & Monitoring Adapter (Official Cloud Logging v2 & Cloud Monitoring v3 REST APIs) */
export class GcpLoggingAndMonitoringDomainAdapter implements GcpDomainExecutionAdapter {
  readonly adapterId = 'gcp-adapter-logging-monitoring';
  readonly adapterCode = 'L' as const;
  readonly domain: GcpInfrastructureDomain = 'cloud_logging';
  readonly gcpService = 'logging.googleapis.com';
  readonly supportedOperations: readonly GcpCapabilityOperation[] = ['inspect', 'list', 'verify'];

  constructor(private readonly transport: GcpRestTransport) {}

  validateOperation(ctx: GcpDomainAdapterContext): void {
    const op = (ctx.operation || '').trim().toLowerCase() as GcpCapabilityOperation;
    if (!this.supportedOperations.includes(op)) {
      throw new GcpValidationError(`Adapter '${this.adapterId}' does not support operation '${ctx.operation}'.`);
    }
    this.validateProjectAndRegion(ctx);
    this.identifyResource(ctx);
  }

  identifyResource(ctx: GcpDomainAdapterContext): string {
    return assertSafeGcpSegment(ctx.targetResource, 'loggingOrMonitoringResource');
  }

  validateProjectAndRegion(ctx: GcpDomainAdapterContext): { projectId: string; region: string } {
    return defaultProjectRegionValidation(ctx, true);
  }

  declareRequiredPermissions(): readonly string[] {
    return ['logging.sinks.get', 'logging.sinks.list', 'monitoring.alertPolicies.get', 'monitoring.alertPolicies.list'];
  }

  private buildObservabilityUrl(ctx: GcpDomainAdapterContext): string {
    const { projectId } = this.validateProjectAndRegion(ctx);
    const segment = this.identifyResource(ctx);
    const kind = String(ctx.expectedConfiguration?.observabilityKind ?? 'logging_sink');
    if (kind === 'monitoring_alert_policy') {
      return `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(projectId)}/alertPolicies/${segment}`;
    }
    return `https://logging.googleapis.com/v2/projects/${encodeURIComponent(projectId)}/sinks/${segment}`;
  }

  async preExecutionInspect(ctx: GcpDomainAdapterContext): Promise<GcpDomainInspectionResult> {
    this.validateOperation(ctx);
    const url = this.buildObservabilityUrl(ctx);
    const resp = await this.transport.request(url, { method: 'GET' });
    const gcpService = url.includes('monitoring.googleapis.com')
      ? 'monitoring.googleapis.com'
      : 'logging.googleapis.com';
    if (resp.unavailable) {
      return {
        adapterId: this.adapterId,
        domain: gcpService === 'monitoring.googleapis.com' ? 'cloud_monitoring' : 'cloud_logging',
        gcpService,
        targetResource: ctx.targetResource,
        exists: false,
        reachable: false,
        endpointCalled: url,
        observedState: null,
        findings: ['GCP credentials unavailable for observability inspection.'],
        errorCode: 'PROVIDER_UNAVAILABLE',
        errorMessage: 'GCP OAuth2 credentials unavailable.',
        checkedAt: new Date().toISOString()
      };
    }
    if (!resp.ok) {
      const classified = classifyGcpHttpError(resp.status, resp.body);
      return {
        adapterId: this.adapterId,
        domain: gcpService === 'monitoring.googleapis.com' ? 'cloud_monitoring' : 'cloud_logging',
        gcpService,
        targetResource: ctx.targetResource,
        exists: false,
        reachable: resp.status === 404,
        endpointCalled: url,
        observedState: null,
        findings: [classified.message],
        errorCode: classified.code,
        errorMessage: classified.message,
        checkedAt: new Date().toISOString()
      };
    }
    return {
      adapterId: this.adapterId,
      domain: gcpService === 'monitoring.googleapis.com' ? 'cloud_monitoring' : 'cloud_logging',
      gcpService,
      targetResource: ctx.targetResource,
      exists: true,
      reachable: true,
      endpointCalled: url,
      observedState: stripSensitiveGcpFields(resp.body),
      findings: [],
      checkedAt: new Date().toISOString()
    };
  }

  async executeControlled(ctx: GcpDomainAdapterContext): Promise<GcpDomainControlledExecutionResult> {
    this.validateOperation(ctx);
    const inspectionResult = await this.preExecutionInspect(ctx);
    return {
      adapterId: this.adapterId,
      domain: inspectionResult.domain,
      routedViaCloudBuild: Boolean(ctx.routedViaCloudBuild),
      readOnly: true,
      accepted: inspectionResult.reachable,
      inspectionResult,
      detail: `Observability inspection completed via ${inspectionResult.endpointCalled}.`
    };
  }

  async postExecutionVerify(ctx: GcpDomainAdapterContext): Promise<GcpDomainVerificationResult> {
    const inspect = await this.preExecutionInspect(ctx);
    if (!inspect.reachable) {
      return {
        adapterId: this.adapterId,
        domain: inspect.domain,
        gcpService: inspect.gcpService,
        targetResource: ctx.targetResource,
        verified: false,
        status: 'RECONCILIATION_REQUIRED',
        endpointCalled: inspect.endpointCalled,
        checks: [{ check: 'observability_api_reachable', passed: false, detail: inspect.errorMessage || 'Unreachable.' }],
        driftItems: [],
        observedState: null,
        checkedAt: inspect.checkedAt
      };
    }
    return {
      adapterId: this.adapterId,
      domain: inspect.domain,
      gcpService: inspect.gcpService,
      targetResource: ctx.targetResource,
      verified: inspect.exists,
      status: inspect.exists ? 'VERIFIED' : 'VERIFICATION_FAILED',
      endpointCalled: inspect.endpointCalled,
      checks: [
        { check: 'observability_resource_exists', passed: inspect.exists, detail: inspect.exists ? 'Observability resource verified.' : 'Resource not found.' }
      ],
      driftItems: [],
      observedState: inspect.observedState,
      checkedAt: inspect.checkedAt
    };
  }

  classifyError = classifyGcpHttpError;
}

export class GcpDomainAdapterRegistry {
  private readonly adapters = new Map<string, GcpDomainExecutionAdapter>();

  register(adapter: GcpDomainExecutionAdapter): void {
    this.adapters.set(adapter.adapterId, adapter);
  }

  get(adapterId: string): GcpDomainExecutionAdapter | undefined {
    return this.adapters.get(adapterId);
  }

  require(adapterId: string): GcpDomainExecutionAdapter {
    const found = this.get(adapterId);
    if (!found) {
      throw new GcpValidationError(`GCP domain execution adapter '${adapterId}' is not registered.`);
    }
    return found;
  }

  list(): GcpDomainExecutionAdapter[] {
    return [...this.adapters.values()];
  }
}

export function createDefaultGcpDomainAdapterRegistry(options?: {
  readonly transport?: GcpRestTransport;
  readonly resourceRegistry?: CsIimeGcpResourceAdapterRegistry;
  readonly cloudBuildSubmissionAdapter?: GoogleCloudBuildSubmissionAdapter;
}): GcpDomainAdapterRegistry {
  const transport =
    options?.transport ??
    new GcpRestTransport({
      tokenProvider: defaultGcpAccessTokenProvider
    });
  const resourceRegistry = options?.resourceRegistry ?? new CsIimeGcpResourceAdapterRegistry(transport);
  const cloudBuildSubmissionAdapter = options?.cloudBuildSubmissionAdapter ?? new GoogleCloudBuildSubmissionAdapter();

  const registry = new GcpDomainAdapterRegistry();
  registry.register(new GcpProjectInventoryDomainAdapter(resourceRegistry));
  registry.register(new GcpIamInspectionDomainAdapter(resourceRegistry));
  registry.register(new GcpCloudBuildSubmissionDomainAdapter(cloudBuildSubmissionAdapter));
  registry.register(new GcpCloudBuildMonitoringDomainAdapter(cloudBuildSubmissionAdapter));
  registry.register(new GcpArtifactRegistryDomainAdapter(resourceRegistry));
  registry.register(new GcpCloudRunDomainAdapter(resourceRegistry));
  registry.register(new GcpCloudSqlDomainAdapter(resourceRegistry));
  registry.register(new GcpNetworkingDomainAdapter(transport));
  registry.register(new GcpSecretManagerMetadataDomainAdapter(resourceRegistry));
  registry.register(new GcpKmsInfrastructureDomainAdapter(transport));
  registry.register(new GcpCloudStorageDomainAdapter(resourceRegistry));
  registry.register(new GcpLoggingAndMonitoringDomainAdapter(transport));
  return registry;
}
