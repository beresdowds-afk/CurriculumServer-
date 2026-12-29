import type { SchoolPaymentProviderProvisioningContract } from '../packages/shared-types/src/apiContracts';
import {
  GoogleRuntimeTokenProvider,
  GoogleSecretManager
} from './security/googleRuntimeAuth';
import {
  AuthenticatedBillingPaymentsClient,
  PaymentProviderProvisioningService
} from './paymentConnectivity/providerOnboardingContract';
import { createLivePaymentProviderAdapters } from './paymentConnectivity/liveProviderAdapters';

async function runProvisionerJob(): Promise<void> {
  const contractJson = process.env.PAYMENT_PROVIDER_CONTRACT_JSON?.trim();
  const signature = process.env.PAYMENT_PROVIDER_CONTRACT_SIGNATURE?.trim();
  const signingKey = process.env.PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY?.trim();
  const projectId = process.env.GCP_PROJECT_ID?.trim();
  const billingUrl = process.env.BILLING_PAYMENTS_SERVICE_URL?.trim();
  const billingAudience = process.env.BILLING_PAYMENTS_AUDIENCE?.trim() || billingUrl;

  if (!contractJson || !signature || !signingKey || !projectId || !billingUrl || !billingAudience) {
    throw new Error(
      'Missing required Cloud Run Job environment variables: PAYMENT_PROVIDER_CONTRACT_JSON, PAYMENT_PROVIDER_CONTRACT_SIGNATURE, PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY, GCP_PROJECT_ID, BILLING_PAYMENTS_SERVICE_URL.'
    );
  }

  const contract = JSON.parse(contractJson) as SchoolPaymentProviderProvisioningContract;
  const tokenProvider = new GoogleRuntimeTokenProvider();
  const secretManager = new GoogleSecretManager(projectId, tokenProvider);
  const billingClient = new AuthenticatedBillingPaymentsClient(billingUrl, billingAudience, tokenProvider);
  const service = new PaymentProviderProvisioningService(
    createLivePaymentProviderAdapters(),
    secretManager,
    billingClient,
    signingKey
  );

  const result = await service.execute(contract, signature);
  console.log(JSON.stringify({
    service: 'payment-provider-provisioner',
    status: 'completed',
    operationId: result.operationId,
    tenantId: result.tenantId,
    schoolId: result.schoolId,
    provider: result.provider,
    operation: result.operation,
    accountStatus: result.providerAccount.accountStatus
  }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runProvisionerJob().catch(err => {
    console.error(JSON.stringify({
      service: 'payment-provider-provisioner',
      status: 'failed',
      error: err instanceof Error ? err.message : 'Provisioner job failed'
    }));
    process.exit(1);
  });
}

export { runProvisionerJob };
