/**
 * F21 Configurable Statutory Tax (PAYE) & Pension Calculation Engine
 *
 * Defaults to Nigeria Personal Income Tax Act (PITA) progressive PAYE bands and
 * Pension Reform Act (PRA) 8% employee / 10% employer statutory contributions,
 * while remaining fully configurable per school governance config for other
 * jurisdictions or custom policies.
 *
 * All monetary amounts are represented as integer minor units (e.g., kobo for NGN)
 * to eliminate floating-point rounding drift.
 */

import type { PayeRuleConfig } from '../../packages/shared-types/src/staffPayroll';

export const DEFAULT_NIGERIA_PAYE_RULES: PayeRuleConfig = Object.freeze({
  jurisdiction: 'NG_PITA',
  // Consolidated Relief Allowance: max(NGN 200,000, 1% of gross) + 20% of gross
  consolidatedReliefFixedMinor: 20_000_000, // NGN 200,000.00 in kobo
  consolidatedReliefGrossPercentBps: 2000, // 20%
  minimumTaxRateBps: 100, // 1% minimum tax on gross income
  bands: [
    { annualUpperBoundMinor: 30_000_000, rateBps: 700 },   // First NGN 300,000 @ 7%
    { annualUpperBoundMinor: 30_000_000, rateBps: 1100 },  // Next NGN 300,000 @ 11%
    { annualUpperBoundMinor: 50_000_000, rateBps: 1500 },  // Next NGN 500,000 @ 15%
    { annualUpperBoundMinor: 50_000_000, rateBps: 1900 },  // Next NGN 500,000 @ 19%
    { annualUpperBoundMinor: 160_000_000, rateBps: 2100 }, // Next NGN 1,600,000 @ 21%
    { annualUpperBoundMinor: null, rateBps: 2400 }         // Above NGN 3,200,000 @ 24%
  ]
});

export function periodsPerYearForFrequency(
  payFrequency: 'monthly' | 'biweekly' | 'weekly' | 'termly' | 'custom'
): number {
  switch (payFrequency) {
    case 'monthly':
      return 12;
    case 'biweekly':
      return 26;
    case 'weekly':
      return 52;
    case 'termly':
      return 3;
    case 'custom':
    default:
      return 12;
  }
}

export interface StatutoryCalculationInput {
  readonly payFrequency: 'monthly' | 'biweekly' | 'weekly' | 'termly' | 'custom';
  readonly basicSalaryMinor: number;
  readonly taxableAllowancesMinor: number;
  readonly pensionableAllowancesMinor: number;
  readonly additionalTaxableEarningsMinor: number;
  readonly payeEnabled: boolean;
  readonly payeExempt: boolean;
  readonly payeRules: PayeRuleConfig;
  readonly pensionEnabled: boolean;
  readonly pensionEnrolled: boolean;
  readonly pensionEmployeeRateBps: number;
  readonly pensionEmployerRateBps: number;
  readonly extraTaxExemptDeductionsMinor?: number;
}

export interface StatutoryCalculationResult {
  readonly pensionableBaseMinor: number;
  readonly pensionEmployeeMinor: number;
  readonly pensionEmployerMinor: number;
  readonly taxablePeriodIncomeMinor: number;
  readonly payeTaxMinor: number;
}

export function calculateStatutoryDeductions(
  input: StatutoryCalculationInput
): StatutoryCalculationResult {
  const pensionableBaseMinor = Math.max(
    0,
    Math.round(input.basicSalaryMinor + input.pensionableAllowancesMinor)
  );

  const pensionEmployeeMinor =
    input.pensionEnabled && input.pensionEnrolled
      ? Math.round((pensionableBaseMinor * input.pensionEmployeeRateBps) / 10_000)
      : 0;

  const pensionEmployerMinor =
    input.pensionEnabled && input.pensionEnrolled
      ? Math.round((pensionableBaseMinor * input.pensionEmployerRateBps) / 10_000)
      : 0;

  const periodTaxableGrossMinor = Math.max(
    0,
    Math.round(
      input.basicSalaryMinor +
        input.taxableAllowancesMinor +
        input.additionalTaxableEarningsMinor
    )
  );

  if (!input.payeEnabled || input.payeExempt || periodTaxableGrossMinor <= 0) {
    return {
      pensionableBaseMinor,
      pensionEmployeeMinor,
      pensionEmployerMinor,
      taxablePeriodIncomeMinor: periodTaxableGrossMinor,
      payeTaxMinor: 0
    };
  }

  const periodsPerYear = periodsPerYearForFrequency(input.payFrequency);
  const annualGrossMinor = periodTaxableGrossMinor * periodsPerYear;
  const annualTaxExemptDeductionsMinor =
    (pensionEmployeeMinor + (input.extraTaxExemptDeductionsMinor ?? 0)) * periodsPerYear;

  const rules = input.payeRules?.bands?.length ? input.payeRules : DEFAULT_NIGERIA_PAYE_RULES;
  const onePercentGross = Math.round(annualGrossMinor / 100);
  const fixedOrOnePercent = Math.max(rules.consolidatedReliefFixedMinor, onePercentGross);
  const grossPercentRelief = Math.round(
    (annualGrossMinor * rules.consolidatedReliefGrossPercentBps) / 10_000
  );
  const consolidatedReliefMinor = fixedOrOnePercent + grossPercentRelief;

  const annualChargeableIncomeMinor = Math.max(
    0,
    annualGrossMinor - consolidatedReliefMinor - annualTaxExemptDeductionsMinor
  );

  let remaining = annualChargeableIncomeMinor;
  let annualTaxMinor = 0;

  for (const band of rules.bands) {
    if (remaining <= 0) break;
    const bandSlice =
      band.annualUpperBoundMinor === null
        ? remaining
        : Math.min(remaining, band.annualUpperBoundMinor);
    annualTaxMinor += Math.round((bandSlice * band.rateBps) / 10_000);
    remaining -= bandSlice;
  }

  // Apply statutory minimum tax floor when taxable gross > 0
  const minimumAnnualTaxMinor = Math.round(
    (annualGrossMinor * rules.minimumTaxRateBps) / 10_000
  );
  const finalAnnualTaxMinor = Math.max(annualTaxMinor, minimumAnnualTaxMinor);
  const payeTaxMinor = Math.round(finalAnnualTaxMinor / periodsPerYear);

  return {
    pensionableBaseMinor,
    pensionEmployeeMinor,
    pensionEmployerMinor,
    taxablePeriodIncomeMinor: periodTaxableGrossMinor,
    payeTaxMinor
  };
}
