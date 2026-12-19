import type {
  AuthoritativePriceBook,
  CanonicalSuiteId,
  CommercialQuoteRequest,
  PriceBookItem,
  StudentCapacityTier
} from '../../../packages/shared-types/src/commercialBillingArchitecture';
import type { DeploymentTargetOption } from '../../../src/types/iiapEngine';
import type { CommercialPlatformEngine } from '../../commercial/commercialPlatformEngine';
import { CANONICAL_SUITE_INCLUDED_FEATURES } from '../../commercial/defaultDraftPriceBook';
import type {
  AuthoritativeOpexFinancialBreakdown,
  ExtractedSchoolRequirements
} from './types';

function roundNgn(value: number): number {
  return Math.round(value * 100) / 100;
}

export function resolveStudentCapacityTier(
  book: AuthoritativePriceBook,
  expectedStudents: number
): StudentCapacityTier | undefined {
  const activeTiers = [...book.studentCapacityTiers]
    .filter(t => t.isActive)
    .sort((a, b) => a.sortOrder - b.sortOrder);

  for (const tier of activeTiers) {
    if (tier.maxStudents === null || expectedStudents <= tier.maxStudents) {
      return tier;
    }
  }
  return activeTiers[activeTiers.length - 1];
}

export function mapDeploymentTargetToInfrastructureServices(
  deploymentTarget: DeploymentTargetOption
): {
  readonly recurringInfraServiceIds: readonly string[];
  readonly oneTimeSetupServiceId: string;
} {
  if (deploymentTarget === 'dedicated_gcp_project') {
    return {
      recurringInfraServiceIds: ['INFRA_DEDICATED_GCP_PROJECT'],
      oneTimeSetupServiceId: 'PS_DEDICATED_INFRA_SETUP'
    };
  }
  if (deploymentTarget === 'dedicated_cloud_run_service') {
    return {
      recurringInfraServiceIds: ['INFRA_DEDICATED_CLOUD_RUN', 'INFRA_ISOLATED_DB'],
      oneTimeSetupServiceId: 'PS_DEDICATED_INFRA_SETUP'
    };
  }
  return {
    recurringInfraServiceIds: ['INFRA_SHARED_HOSTING'],
    oneTimeSetupServiceId: 'PS_STANDARD_ONBOARDING'
  };
}

function normalizePriceItemToAnnualized(item: PriceBookItem): {
  monthlyAmount: number;
  annualizedAmount: number;
  monthlyProviderCost: number;
  annualizedProviderCost: number;
} {
  if (item.billingFrequency === 'monthly') {
    return {
      monthlyAmount: roundNgn(item.amountNgn),
      annualizedAmount: roundNgn(item.amountNgn * 12),
      monthlyProviderCost: roundNgn(item.estimatedProviderCostNgn),
      annualizedProviderCost: roundNgn(item.estimatedProviderCostNgn * 12)
    };
  }
  // three_terms / annual / academic year
  const annualizedAmount = roundNgn(item.threeTermPriceNgn ?? item.amountNgn);
  const annualizedProviderCost = roundNgn(item.estimatedProviderCostNgn);
  return {
    monthlyAmount: roundNgn(annualizedAmount / 12),
    annualizedAmount,
    monthlyProviderCost: roundNgn(annualizedProviderCost / 12),
    annualizedProviderCost
  };
}

function classifyProviderCostCategory(
  serviceId: string
): 'compute' | 'database' | 'storage' | 'platform_service' {
  if (/ISOLATED_DB|DATABASE/i.test(serviceId)) return 'database';
  if (/STORAGE/i.test(serviceId)) return 'storage';
  if (/CLOUD_RUN|GCP_PROJECT|SHARED_HOSTING/i.test(serviceId)) return 'compute';
  return 'platform_service';
}

/**
 * Authoritative Financial & OPEX Calculator for CFIPRE-AIL.
 *
 * Strictly delegates all pricing, discounts, infrastructure tariffs, setup charges,
 * underlying provider cost baselines, and VAT tax rules to the existing
 * CommercialPlatformEngine. Never invents prices; fails honestly when pricing is missing.
 */
export function calculateAuthoritativeOpexBreakdown(
  commercialEngine: CommercialPlatformEngine,
  requirements: ExtractedSchoolRequirements,
  deploymentTarget: DeploymentTargetOption
): AuthoritativeOpexFinancialBreakdown {
  const book = commercialEngine.getActivePriceBook();
  if (!book || !Array.isArray(book.items) || book.items.length === 0) {
    return buildUnavailableBreakdown('Authoritative price book is unavailable or empty.');
  }

  const effectiveSuites: CanonicalSuiteId[] =
    requirements.selectedSuites.length > 0 ? [...requirements.selectedSuites] : ['administration'];

  const expectedStudents = requirements.expectedStudents ?? 200;
  const capacityTier = resolveStudentCapacityTier(book, expectedStudents);
  if (!capacityTier) {
    return buildUnavailableBreakdown('Authoritative student capacity tier pricing is missing from the price book.');
  }

  // Verify every selected suite exists and is active in the authoritative price book
  const missingItems: string[] = [];
  for (const suiteId of effectiveSuites) {
    const found = book.items.find(
      i => i.itemCategory === 'application_suite' && i.canonicalSuiteId === suiteId && i.isActive
    );
    if (!found) missingItems.push(`suite:${suiteId}`);
  }

  const infraMapping = mapDeploymentTargetToInfrastructureServices(deploymentTarget);
  const resolvedInfraItems: PriceBookItem[] = [];
  for (const infraId of infraMapping.recurringInfraServiceIds) {
    const found = book.items.find(
      i => i.itemCategory === 'infrastructure_hosting' && i.serviceId === infraId && i.isActive
    );
    if (!found) {
      missingItems.push(`infrastructure:${infraId}`);
    } else {
      resolvedInfraItems.push(found);
    }
  }

  const setupServices: Array<{ serviceId: string; quantity: number }> = [
    { serviceId: infraMapping.oneTimeSetupServiceId, quantity: 1 }
  ];
  if (requirements.customDomainRequested) {
    setupServices.push({ serviceId: 'PS_DOMAIN_SETUP', quantity: 1 });
  }
  for (const ps of setupServices) {
    const found = book.items.find(
      i => i.itemCategory === 'professional_service' && i.serviceId === ps.serviceId && i.isActive
    );
    if (!found) missingItems.push(`setup:${ps.serviceId}`);
  }

  if (missingItems.length > 0) {
    return buildUnavailableBreakdown(
      `Authoritative pricing is incomplete for required item(s): ${missingItems.join(', ')}.`
    );
  }

  // Collect optional features NOT already covered by selected suites
  const suiteCovered = new Set<string>();
  for (const s of effectiveSuites) {
    for (const f of CANONICAL_SUITE_INCLUDED_FEATURES[s] || []) {
      suiteCovered.add(f);
    }
  }
  const optionalFeatureIds: string[] = [];
  const candidateOptional = [
    ...requirements.requestedFeatures,
    ...requirements.campusLogisticsCapabilities,
    ...(requirements.customDomainRequested ? ['custom_domain_whitelabel'] : [])
  ];
  for (const fid of candidateOptional) {
    if (suiteCovered.has(fid)) continue;
    const priceItem = book.items.find(
      i => i.itemCategory === 'optional_feature' && i.canonicalFeatureId === fid && i.isActive
    );
    if (priceItem && !optionalFeatureIds.includes(fid)) {
      optionalFeatureIds.push(fid);
    }
  }

  const quoteRequest: CommercialQuoteRequest = {
    acquisitionModel: requirements.acquisitionModel,
    subscriptionSchedule: requirements.subscriptionSchedule,
    selectedSuites: effectiveSuites,
    selectedOptionalFeatureIds: optionalFeatureIds,
    studentCapacityTierCode: capacityTier.tierCode,
    selectedInfrastructureServiceIds: [...infraMapping.recurringInfraServiceIds],
    selectedProfessionalServiceIds: setupServices
  };

  const quote = commercialEngine.calculateQuote(quoteRequest);

  // Separate Curriculum Server software subscription revenue from infrastructure recurring charges
  const netAnnualizedSubscriptionNgn =
    requirements.acquisitionModel === 'subscription'
      ? Math.max(
          0,
          roundNgn(
            quote.recurringSubscriptionBaseThreeTermNgn -
              quote.multiSuiteDiscountNgn -
              quote.annualDiscountNgn +
              quote.instalmentSurchargeNgn -
              quote.promoDiscountNgn
          )
        )
      : roundNgn(quote.softwareAcquisitionTotalNgn - quote.multiSuiteDiscountNgn);
  const netMonthlySoftwareEquivalentNgn =
    requirements.acquisitionModel === 'subscription'
      ? roundNgn(netAnnualizedSubscriptionNgn / 12)
      : requirements.acquisitionModel === 'lease_to_own'
        ? roundNgn(netAnnualizedSubscriptionNgn / 24)
        : 0;

  let recurringInfraMonthlyNgn = 0;
  let recurringInfraAnnualizedNgn = 0;
  const providerCostComponents: AuthoritativeOpexFinancialBreakdown['underlyingInfrastructureExpenditure']['components'] = [];

  for (const infraItem of resolvedInfraItems) {
    const normalized = normalizePriceItemToAnnualized(infraItem);
    recurringInfraMonthlyNgn = roundNgn(recurringInfraMonthlyNgn + normalized.monthlyAmount);
    recurringInfraAnnualizedNgn = roundNgn(recurringInfraAnnualizedNgn + normalized.annualizedAmount);
    providerCostComponents.push({
      serviceId: infraItem.serviceId,
      description: infraItem.displayName,
      category: classifyProviderCostCategory(infraItem.serviceId),
      monthlyProviderCostNgn: normalized.monthlyProviderCost,
      annualizedProviderCostNgn: normalized.annualizedProviderCost
    });
  }

  // Include authoritative underlying platform provider costs for selected suites
  for (const suiteId of effectiveSuites) {
    const suiteItem = book.items.find(
      i => i.itemCategory === 'application_suite' && i.canonicalSuiteId === suiteId && i.isActive
    );
    if (suiteItem) {
      const normalized = normalizePriceItemToAnnualized(suiteItem);
      providerCostComponents.push({
        serviceId: suiteItem.serviceId,
        description: `${suiteItem.displayName} Platform Services Cost Baseline`,
        category: 'platform_service',
        monthlyProviderCostNgn: normalized.monthlyProviderCost,
        annualizedProviderCostNgn: normalized.annualizedProviderCost
      });
    }
  }

  const estimatedProviderCostMonthlyNgn = roundNgn(
    providerCostComponents.reduce((sum, c) => sum + c.monthlyProviderCostNgn, 0)
  );
  const estimatedProviderCostAnnualizedNgn = roundNgn(
    providerCostComponents.reduce((sum, c) => sum + c.annualizedProviderCostNgn, 0)
  );

  const recurringTotalMonthlyNgn = roundNgn(netMonthlySoftwareEquivalentNgn + recurringInfraMonthlyNgn);
  const recurringAnnualizedNgn = roundNgn(
    (requirements.acquisitionModel === 'subscription' ? netAnnualizedSubscriptionNgn : netMonthlySoftwareEquivalentNgn * 12) +
      recurringInfraAnnualizedNgn
  );

  const oneTimeSetupChargesNgn = roundNgn(
    quote.professionalServicesSubtotalNgn +
      (requirements.acquisitionModel === 'one_time_purchase' ? netAnnualizedSubscriptionNgn : 0)
  );

  const annualizedSubtotalBeforeTax = roundNgn(recurringAnnualizedNgn + oneTimeSetupChargesNgn);
  const annualizedVat = roundNgn((annualizedSubtotalBeforeTax * quote.vatRatePercent) / 100);
  const annualizedGrossTotalNgn = roundNgn(annualizedSubtotalBeforeTax + annualizedVat);

  const billingFrequency =
    requirements.acquisitionModel === 'one_time_purchase'
      ? 'One-Time Software License + Recurring Monthly/Annual Hosting'
      : requirements.acquisitionModel === 'lease_to_own'
        ? '24-Month Lease-to-Own Instalments + Recurring Hosting'
        : requirements.subscriptionSchedule === 'annual_upfront'
          ? 'Annual Upfront (3 Academic Terms) + Recurring Infrastructure'
          : requirements.subscriptionSchedule === 'monthly_instalments_4_per_term'
            ? 'Monthly Instalments (4 per Term) + Recurring Infrastructure'
            : 'Three Academic Terms (Termly) + Recurring Infrastructure';

  const paymentConditions =
    `All customer-billable charges are governed by authoritative price book ${quote.priceBookVersionCode} (${book.status.toUpperCase()}). ` +
    `Initial invoice due upon explicit billing approval includes one-time setup charges and applicable ${quote.vatRatePercent}% VAT. ` +
    `Recurring infrastructure hosting and platform services remain billable continuously during active service.`;

  return {
    pricingAvailable: true,
    pricingUnavailableReason: null,
    priceBookVersionId: quote.priceBookVersionId,
    priceBookVersionCode: quote.priceBookVersionCode,
    priceBookStatus: book.status,
    currency: quote.currency,
    containsDraftPrices: quote.containsDraftPrices,
    studentCapacityTierCode: capacityTier.tierCode,
    studentCapacityTierName: capacityTier.tierName,
    subscriptionRevenue: {
      baseThreeTermNgn: quote.recurringSubscriptionBaseThreeTermNgn,
      multiSuiteDiscountNgn: quote.multiSuiteDiscountNgn,
      annualDiscountNgn: quote.annualDiscountNgn,
      instalmentSurchargeNgn: quote.instalmentSurchargeNgn,
      netAnnualizedSubscriptionNgn,
      netMonthlyEquivalentNgn: netMonthlySoftwareEquivalentNgn
    },
    underlyingInfrastructureExpenditure: {
      estimatedProviderCostMonthlyNgn,
      estimatedProviderCostAnnualizedNgn,
      basis: 'authoritative_price_book_provider_cost',
      components: providerCostComponents
    },
    customerBillableCharges: {
      recurringSoftwareMonthlyNgn: netMonthlySoftwareEquivalentNgn,
      recurringInfrastructureMonthlyNgn: recurringInfraMonthlyNgn,
      recurringTotalMonthlyNgn,
      recurringAnnualizedNgn,
      oneTimeSetupChargesNgn,
      taxableSubtotalNgn: quote.taxableSubtotalNgn,
      vatRatePercent: quote.vatRatePercent,
      vatAmountNgn: quote.vatAmountNgn,
      initialPayableGrossTotalNgn: quote.grossInvoiceTotalNgn,
      annualizedGrossTotalNgn
    },
    billingFrequency,
    paymentConditions,
    lineItems: quote.lineItems,
    rawCommercialQuote: quote,
    continuousServicesDisclosure: quote.continuousServicesNotice
  };
}

function buildUnavailableBreakdown(reason: string): AuthoritativeOpexFinancialBreakdown {
  return {
    pricingAvailable: false,
    pricingUnavailableReason: reason,
    priceBookVersionId: null,
    priceBookVersionCode: null,
    priceBookStatus: 'unavailable',
    currency: 'NGN',
    containsDraftPrices: false,
    studentCapacityTierCode: 'unavailable',
    studentCapacityTierName: 'Unavailable',
    subscriptionRevenue: {
      baseThreeTermNgn: 0,
      multiSuiteDiscountNgn: 0,
      annualDiscountNgn: 0,
      instalmentSurchargeNgn: 0,
      netAnnualizedSubscriptionNgn: 0,
      netMonthlyEquivalentNgn: 0
    },
    underlyingInfrastructureExpenditure: {
      estimatedProviderCostMonthlyNgn: 0,
      estimatedProviderCostAnnualizedNgn: 0,
      basis: 'authoritative_price_book_provider_cost',
      components: []
    },
    customerBillableCharges: {
      recurringSoftwareMonthlyNgn: 0,
      recurringInfrastructureMonthlyNgn: 0,
      recurringTotalMonthlyNgn: 0,
      recurringAnnualizedNgn: 0,
      oneTimeSetupChargesNgn: 0,
      taxableSubtotalNgn: 0,
      vatRatePercent: 0,
      vatAmountNgn: 0,
      initialPayableGrossTotalNgn: 0,
      annualizedGrossTotalNgn: 0
    },
    billingFrequency: 'Unavailable',
    paymentConditions: reason,
    lineItems: [],
    rawCommercialQuote: null,
    continuousServicesDisclosure: reason
  };
}
