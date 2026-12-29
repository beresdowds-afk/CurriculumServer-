import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';
import {
  SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
  type SchoolPaymentRuntimeErrorCode,
  type SchoolPaymentRuntimeIdentityDescriptor,
  type SchoolPaymentRuntimeRequest
} from '../../packages/shared-types/src/schoolPaymentRuntime';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const SA_EMAIL_RE = /^([a-z][a-z0-9-]{4,28}[a-z0-9])@([a-z][a-z0-9-]{4,28}[a-z0-9])\.iam\.gserviceaccount\.com$/;

/**
 * Matches only tenant-scoped destination payment-provider secrets (NOT `intake-`
 * provisioning secrets, which belong exclusively to the central provisioner job).
 */
const SCHOOL_RUNTIME_SECRET_VERSION_RE =
  /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/secrets\/curriculum-payment-([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})-(paystack|flutterwave|opay|interswitch|bank_transfer)(?:-[0-9a-f]{12})?\/versions\/([1-9][0-9]*)$/i;

const SCHOOL_INTAKE_SECRET_RE =
  /\/secrets\/curriculum-payment-intake-/i;

/**
 * Central, platform, CI/CD, frontend, backend, provisioner, and legacy service
 * account IDs that MUST NEVER be used as a school payment runtime identity.
 */
export const FORBIDDEN_SHARED_RUNTIME_SA_PREFIXES: readonly string[] = [
  'payment-prov-job-runtime',
  'payment-prov-deployer',
  'payment-provider-runtime',
  'payment-provider-provisioner-runtime',
  'school-payment-provisioner',
  'school-payment-deployer',
  'curriculum-ci-deployer',
  'scme-build-validator',
  'curriculum-infra-provisioner',
  'infrastructure-deployer',
  'backend-runtime',
  'cs-frontend-runtime',
  'cf-frontend-runtime',
  'scme-runtime',
  'billing-payments-runtime',
  'provisioning-agent-runtime',
  'vertex-express',
  'ais-gemini-key-',
  'domain-manager',
  'project-factory',
  'job-domain-manager',
  'job-infrastructure-deployer',
  'job-project-factory',
  'domain-manager-deployer',
  'infra-deployer-deployer',
  'project-factory-deployer'
];

export class SchoolPaymentIdentityError extends Error {
  constructor(
    public readonly code: SchoolPaymentRuntimeErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'SchoolPaymentIdentityError';
  }
}

/**
 * Refuses execution when the central provisioner contract signing key is
 * exposed to the school payment provider runtime job.
 */
export function assertNoProvisionerSigningKey(env: NodeJS.ProcessEnv): void {
  const value = env.PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY;
  if (typeof value === 'string' && value.trim().length > 0) {
    throw new SchoolPaymentIdentityError(
      'PROVISIONER_SIGNING_KEY_FORBIDDEN',
      'School payment provider runtime job must not receive PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY.'
    );
  }
}

export interface SchoolIdentityBindingRecord {
  tenantId: string;
  schoolId: string;
  schoolInstanceId: string;
  projectId: string;
  serviceAccountEmail: string;
  active: boolean;
}

export interface SchoolIdentityBindingRegistry {
  findByServiceAccount(email: string): Promise<SchoolIdentityBindingRecord | null>;
  findBySchoolInstance(
    tenantId: string,
    schoolId: string,
    schoolInstanceId: string
  ): Promise<SchoolIdentityBindingRecord | null>;
}

export class InMemorySchoolIdentityBindingRegistry implements SchoolIdentityBindingRegistry {
  private readonly bySa = new Map<string, SchoolIdentityBindingRecord>();
  private readonly bySchool = new Map<string, SchoolIdentityBindingRecord>();

  register(binding: SchoolIdentityBindingRecord): void {
    const email = binding.serviceAccountEmail.trim().toLowerCase();
    const schoolKey = `${binding.tenantId.toLowerCase()}:${binding.schoolId.toLowerCase()}:${binding.schoolInstanceId.toLowerCase()}`;
    const existingSa = this.bySa.get(email);
    if (existingSa && (
      existingSa.tenantId.toLowerCase() !== binding.tenantId.toLowerCase() ||
      existingSa.schoolId.toLowerCase() !== binding.schoolId.toLowerCase() ||
      existingSa.schoolInstanceId.toLowerCase() !== binding.schoolInstanceId.toLowerCase()
    )) {
      throw new SchoolPaymentIdentityError(
        'FORBIDDEN_SHARED_RUNTIME_IDENTITY',
        `Service account ${email} is already bound to a different school instance.`
      );
    }
    const existingSchool = this.bySchool.get(schoolKey);
    if (existingSchool && existingSchool.serviceAccountEmail.toLowerCase() !== email) {
      throw new SchoolPaymentIdentityError(
        'CROSS_SCHOOL_IDENTITY_BINDING',
        'School instance is already bound to a different runtime service account.'
      );
    }
    const normalized: SchoolIdentityBindingRecord = {
      ...binding,
      tenantId: binding.tenantId.toLowerCase(),
      schoolId: binding.schoolId.toLowerCase(),
      schoolInstanceId: binding.schoolInstanceId.toLowerCase(),
      serviceAccountEmail: email
    };
    this.bySa.set(email, normalized);
    this.bySchool.set(schoolKey, normalized);
  }

  async findByServiceAccount(email: string): Promise<SchoolIdentityBindingRecord | null> {
    return this.bySa.get(email.trim().toLowerCase()) ?? null;
  }

  async findBySchoolInstance(
    tenantId: string,
    schoolId: string,
    schoolInstanceId: string
  ): Promise<SchoolIdentityBindingRecord | null> {
    const key = `${tenantId.toLowerCase()}:${schoolId.toLowerCase()}:${schoolInstanceId.toLowerCase()}`;
    return this.bySchool.get(key) ?? null;
  }
}

export function assertDedicatedSchoolRuntimeServiceAccount(
  serviceAccountEmail: string,
  expectedProjectId: string
): { accountId: string; projectId: string; normalizedEmail: string } {
  const normalized = (serviceAccountEmail || '').trim().toLowerCase();
  const project = (expectedProjectId || '').trim().toLowerCase();

  if (!PROJECT_ID_RE.test(project)) {
    throw new SchoolPaymentIdentityError(
      'INVALID_RUNTIME_IDENTITY',
      'Invalid GCP project ID for school payment runtime identity.'
    );
  }
  if (
    normalized.includes('compute@developer.gserviceaccount.com') ||
    normalized.includes('cloudbuild.gserviceaccount.com') ||
    normalized.includes('appspot.gserviceaccount.com')
  ) {
    throw new SchoolPaymentIdentityError(
      'FORBIDDEN_SHARED_RUNTIME_IDENTITY',
      'Default compute, Cloud Build, or App Engine service accounts are forbidden for school payment runtime jobs.'
    );
  }

  const match = SA_EMAIL_RE.exec(normalized);
  if (!match) {
    throw new SchoolPaymentIdentityError(
      'INVALID_RUNTIME_IDENTITY',
      'School payment runtime service account email must be a valid IAM service account email.'
    );
  }

  const [, accountId, saProjectId] = match;
  if (saProjectId !== project) {
    throw new SchoolPaymentIdentityError(
      'CROSS_SCHOOL_IDENTITY_BINDING',
      'School payment runtime service account project does not match the configured project.'
    );
  }

  const isForbidden = FORBIDDEN_SHARED_RUNTIME_SA_PREFIXES.some(
    prefix => accountId === prefix || accountId.startsWith(prefix)
  );
  if (isForbidden) {
    throw new SchoolPaymentIdentityError(
      'FORBIDDEN_SHARED_RUNTIME_IDENTITY',
      `Service account '${accountId}' is a central, platform, provisioner, or shared identity and cannot run a school payment runtime job.`
    );
  }

  return { accountId, projectId: saProjectId, normalizedEmail: normalized };
}

export function assertTenantScopedRuntimeSecretVersion(
  resourceName: string,
  expectedProjectId: string,
  expectedTenantId: string,
  expectedProvider: SchoolPaymentProvider
): { projectId: string; tenantId: string; provider: SchoolPaymentProvider; version: string } {
  const value = (resourceName || '').trim();
  if (SCHOOL_INTAKE_SECRET_RE.test(value)) {
    throw new SchoolPaymentIdentityError(
      'INTAKE_SECRET_FORBIDDEN',
      'School payment runtime jobs must never access central provisioner intake secrets.'
    );
  }
  const match = SCHOOL_RUNTIME_SECRET_VERSION_RE.exec(value);
  if (!match) {
    throw new SchoolPaymentIdentityError(
      'INVALID_SECRET_REFERENCE',
      'Credential secret reference must be a versioned tenant-scoped Secret Manager resource.'
    );
  }
  const [, projectId, tenantId, provider, version] = match;
  if (
    projectId.toLowerCase() !== expectedProjectId.toLowerCase() ||
    tenantId.toLowerCase() !== expectedTenantId.toLowerCase() ||
    provider.toLowerCase() !== expectedProvider.toLowerCase()
  ) {
    throw new SchoolPaymentIdentityError(
      'CROSS_TENANT_SECRET_REFERENCE',
      'Credential secret reference does not match the authorized project, tenant, and provider.'
    );
  }
  return {
    projectId: projectId.toLowerCase(),
    tenantId: tenantId.toLowerCase(),
    provider: provider.toLowerCase() as SchoolPaymentProvider,
    version
  };
}

export class SchoolPaymentRuntimeIdentityResolver {
  constructor(private readonly registry: SchoolIdentityBindingRegistry) {}

  async resolveAndAssert(
    request: SchoolPaymentRuntimeRequest,
    runtimeEnvIdentity?: {
      tenantId: string;
      schoolId: string;
      schoolInstanceId: string;
      projectId: string;
      serviceAccountEmail: string;
    }
  ): Promise<SchoolPaymentRuntimeIdentityDescriptor> {
    if (
      !UUID_RE.test(request.tenantId) ||
      !UUID_RE.test(request.schoolId) ||
      !request.schoolInstanceId.trim()
    ) {
      throw new SchoolPaymentIdentityError(
        'INVALID_RUNTIME_IDENTITY',
        'Valid tenantId (UUID), schoolId (UUID), and schoolInstanceId are required.'
      );
    }

    if (request.executionContext.logicalWorkload !== SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD) {
      throw new SchoolPaymentIdentityError(
        'INVALID_RUNTIME_IDENTITY',
        `Logical workload must be '${SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD}'.`
      );
    }

    const saEmail = request.executionContext.runtimeServiceAccountEmail.trim().toLowerCase();
    const projectId = request.executionContext.projectId.trim().toLowerCase();
    const { normalizedEmail } = assertDedicatedSchoolRuntimeServiceAccount(saEmail, projectId);

    if (runtimeEnvIdentity) {
      if (
        runtimeEnvIdentity.tenantId.toLowerCase() !== request.tenantId.toLowerCase() ||
        runtimeEnvIdentity.schoolId.toLowerCase() !== request.schoolId.toLowerCase() ||
        runtimeEnvIdentity.schoolInstanceId.toLowerCase() !== request.schoolInstanceId.toLowerCase() ||
        runtimeEnvIdentity.projectId.toLowerCase() !== projectId ||
        runtimeEnvIdentity.serviceAccountEmail.toLowerCase() !== normalizedEmail
      ) {
        throw new SchoolPaymentIdentityError(
          'CROSS_SCHOOL_IDENTITY_BINDING',
          'Request identity does not match the dedicated runtime environment identity of this school job.'
        );
      }
    }

    const bySa = await this.registry.findByServiceAccount(normalizedEmail);
    const bySchool = await this.registry.findBySchoolInstance(
      request.tenantId,
      request.schoolId,
      request.schoolInstanceId
    );

    if (!bySa || !bySchool) {
      throw new SchoolPaymentIdentityError(
        'INVALID_RUNTIME_IDENTITY',
        'No active per-school runtime identity binding exists for this service account and school instance.'
      );
    }
    if (!bySa.active || !bySchool.active) {
      throw new SchoolPaymentIdentityError(
        'INVALID_RUNTIME_IDENTITY',
        'Per-school runtime identity binding is inactive or revoked.'
      );
    }
    if (
      bySa.tenantId.toLowerCase() !== request.tenantId.toLowerCase() ||
      bySa.schoolId.toLowerCase() !== request.schoolId.toLowerCase() ||
      bySa.schoolInstanceId.toLowerCase() !== request.schoolInstanceId.toLowerCase() ||
      bySa.projectId.toLowerCase() !== projectId ||
      bySchool.serviceAccountEmail.toLowerCase() !== normalizedEmail
    ) {
      throw new SchoolPaymentIdentityError(
        'CROSS_SCHOOL_IDENTITY_BINDING',
        'Runtime service account binding does not exclusively match the target school instance.'
      );
    }

    return {
      logicalWorkload: SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
      serviceAccountEmail: normalizedEmail,
      tenantId: request.tenantId.toLowerCase(),
      schoolId: request.schoolId.toLowerCase(),
      schoolInstanceId: request.schoolInstanceId.toLowerCase(),
      projectId
    };
  }
}
