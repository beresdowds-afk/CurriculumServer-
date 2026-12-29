import {
  SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
  type SchoolPaymentRuntimeRequest,
  type SchoolPaymentRuntimeResult
} from '../../packages/shared-types/src/schoolPaymentRuntime';
import {
  GoogleRuntimeTokenProvider,
  GoogleSecretManager,
  type SecretManager
} from '../paymentProviderProvisioning';
import {
  InMemorySchoolIdentityBindingRegistry,
  SchoolPaymentRuntimeIdentityResolver,
  assertNoProvisionerSigningKey,
  type SchoolIdentityBindingRegistry
} from './schoolPaymentIdentityResolver';
import {
  createSchoolPaymentRuntimeAdapters,
  type SchoolPaymentRuntimeAdapters
} from './schoolPaymentRuntimeAdapters';
import {
  HmacSchoolRuntimeAuthVerifier,
  SchoolPaymentRuntimeError,
  SchoolPaymentRuntimeService,
  redactSecrets,
  type ScmeRuntimeCredentialClient,
  type SchoolPaymentRuntimeAuthVerifier,
  type SchoolPaymentRuntimeStore
} from './schoolPaymentRuntimeService';
import {
  createDurableSchoolPaymentRuntimeStoreFromEnv
} from './postgresSchoolPaymentRuntimeStore';

export interface SchoolPaymentRuntimeJobDependencies {
  adapters?: SchoolPaymentRuntimeAdapters;
  scmeCredentialClient?: ScmeRuntimeCredentialClient;
  secretManager?: SecretManager;
  identityRegistry?: SchoolIdentityBindingRegistry;
  authVerifier?: SchoolPaymentRuntimeAuthVerifier;
  store?: SchoolPaymentRuntimeStore;
  log?: (line: string) => void;
  logError?: (line: string) => void;
}

function parsePositiveIntEnv(
  raw: string | undefined,
  name: string,
  min: number,
  max: number
): number | undefined {
  if (!raw?.trim()) return undefined;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new SchoolPaymentRuntimeError(
      'INVALID_RUNTIME_REQUEST',
      'non_retryable',
      `${name} must be an integer between ${min} and ${max}.`
    );
  }
  return parsed;
}

/**
 * Standalone entry point for the reusable School Payment Provider Runtime Job.
 *
 * Strictly separate from:
 *  - Curriculum Billing Payments (platform subscription billing)
 *  - Curriculum Payment Provider Provisioner Job (central control-plane provisioning)
 *
 * Explicitly refuses `PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY`.
 */
export async function runSchoolPaymentRuntimeJob(
  env: NodeJS.ProcessEnv = process.env,
  deps: SchoolPaymentRuntimeJobDependencies = {}
): Promise<SchoolPaymentRuntimeResult> {
  assertNoProvisionerSigningKey(env);

  const requestJson = env.SCHOOL_PAYMENT_RUNTIME_REQUEST_JSON?.trim();
  const authToken = env.SCHOOL_PAYMENT_RUNTIME_AUTH_TOKEN?.trim();
  const projectId = env.GCP_PROJECT_ID?.trim();
  const tenantId = env.SCHOOL_TENANT_ID?.trim();
  const schoolId = env.SCHOOL_ID?.trim();
  const schoolInstanceId = env.SCHOOL_INSTANCE_ID?.trim();
  const serviceAccountEmail = env.SCHOOL_RUNTIME_SA_EMAIL?.trim();

  if (
    !requestJson ||
    !authToken ||
    !projectId ||
    !tenantId ||
    !schoolId ||
    !schoolInstanceId ||
    !serviceAccountEmail
  ) {
    throw new SchoolPaymentRuntimeError(
      'INVALID_RUNTIME_REQUEST',
      'non_retryable',
      'Missing required environment variables: SCHOOL_PAYMENT_RUNTIME_REQUEST_JSON, SCHOOL_PAYMENT_RUNTIME_AUTH_TOKEN, GCP_PROJECT_ID, SCHOOL_TENANT_ID, SCHOOL_ID, SCHOOL_INSTANCE_ID, SCHOOL_RUNTIME_SA_EMAIL.'
    );
  }

  let parsedRequest: SchoolPaymentRuntimeRequest;
  try {
    parsedRequest = JSON.parse(requestJson) as SchoolPaymentRuntimeRequest;
  } catch {
    throw new SchoolPaymentRuntimeError(
      'INVALID_RUNTIME_REQUEST',
      'non_retryable',
      'SCHOOL_PAYMENT_RUNTIME_REQUEST_JSON is not valid JSON.'
    );
  }

  const timeoutOverride = parsePositiveIntEnv(env.TIMEOUT_MS, 'TIMEOUT_MS', 50, 60_000);
  const batchOverride = parsePositiveIntEnv(env.BATCH_SIZE, 'BATCH_SIZE', 1, 100);
  if (timeoutOverride !== undefined && parsedRequest.timeoutMs === undefined) {
    parsedRequest.timeoutMs = timeoutOverride;
  }
  if (batchOverride !== undefined && parsedRequest.batchSize === undefined) {
    parsedRequest.batchSize = batchOverride;
  }

  const envStoreHandle = deps.store
    ? null
    : createDurableSchoolPaymentRuntimeStoreFromEnv(env, {
        tenantId,
        schoolId,
        schoolInstanceId,
        actorIdentity: serviceAccountEmail
      });
  const effectiveStore = deps.store ?? envStoreHandle?.store;

  if (!effectiveStore) {
    throw new SchoolPaymentRuntimeError(
      'RUNTIME_STORE_NOT_CONFIGURED',
      'non_retryable',
      'No durable school payment runtime store is configured (inject deps.store or set SCHOOL_PAYMENT_RUNTIME_DATABASE_URL / DATABASE_URL).'
    );
  }

  try {
    const tokenProvider = new GoogleRuntimeTokenProvider();
    const secretManager = deps.scmeCredentialClient
      ? undefined
      : (deps.secretManager ?? new GoogleSecretManager(projectId, tokenProvider));

    const authVerifier =
      deps.authVerifier ??
      (() => {
        const secret = env.SCHOOL_PAYMENT_RUNTIME_AUTH_SECRET?.trim() || '';
        return new HmacSchoolRuntimeAuthVerifier(secret);
      })();

    // When no external registry is injected, bind exclusively to this job's dedicated
    // single-school environment identity (still verified against forbidden shared SAs).
    const identityRegistry =
      deps.identityRegistry ??
      (() => {
        const singleSchool = new InMemorySchoolIdentityBindingRegistry();
        singleSchool.register({
          tenantId,
          schoolId,
          schoolInstanceId,
          projectId,
          serviceAccountEmail,
          active: true
        });
        return singleSchool;
      })();

    const log = deps.log ?? ((line: string) => console.log(line));
    const service = new SchoolPaymentRuntimeService({
      adapters: deps.adapters ?? createSchoolPaymentRuntimeAdapters(),
      scmeCredentialClient: deps.scmeCredentialClient,
      secretManager,
      identityResolver: new SchoolPaymentRuntimeIdentityResolver(identityRegistry),
      authVerifier,
      store: effectiveStore,
      onLog: entry => log(JSON.stringify(entry))
    });

    return await service.execute(parsedRequest, authToken, {
      tenantId,
      schoolId,
      schoolInstanceId,
      projectId,
      serviceAccountEmail
    });
  } finally {
    await envStoreHandle?.close().catch(() => {});
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runSchoolPaymentRuntimeJob()
    .then(result => {
      console.log(
        JSON.stringify({
          service: SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
          status: result.status,
          operationId: result.operationId,
          correlationId: result.correlationId,
          tenantId: result.tenantId,
          schoolId: result.schoolId,
          schoolInstanceId: result.schoolInstanceId,
          runtimeServiceAccountEmail: result.runtimeServiceAccountEmail,
          provider: result.provider,
          operation: result.operation
        })
      );
      process.exit(0);
    })
    .catch(err => {
      const message = redactSecrets(
        err instanceof Error ? err.message : 'School payment provider runtime job failed.'
      );
      const code =
        err instanceof SchoolPaymentRuntimeError ? err.code : 'PROVIDER_UNAVAILABLE';
      console.error(
        JSON.stringify({
          service: SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD,
          status: 'failed',
          errorCode: code,
          error: message
        })
      );
      process.exit(1);
    });
}
