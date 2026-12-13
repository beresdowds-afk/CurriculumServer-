import type {
  JurisdictionVerificationConfig,
  LegalEntityClassification,
  NigerianCacCompanyType
} from '../../packages/shared-types/src/institutionalVerification';

/**
 * Multi-Country Jurisdiction Verification Registry.
 * Nigeria ('NG') is configured first with CAC corporate registry + State/Federal Ministry of Education
 * rules, while remaining structurally extensible to additional countries without rewriting core logic.
 */

const NON_CORPORATE_EXEMPT_ENTITIES: LegalEntityClassification[] = [
  'government_institution',
  'public_educational_authority'
];

export const JURISDICTION_VERIFICATION_REGISTRY: Record<string, JurisdictionVerificationConfig> = {
  NG: {
    jurisdictionCode: 'NG',
    countryName: 'Nigeria',
    corporateRegistryName: 'Corporate Affairs Commission (CAC)',
    corporateRegistryCode: 'CAC_NG',
    automatedCorporateProviderSupported: true,
    supportedCorporatePrefixes: ['RC', 'BN', 'IT'],
    educationRegulatorLabel: 'State Ministry of Education / Federal Ministry of Education / State Education Board',
    educationRegulatorExamples: [
      'Lagos State Ministry of Education (Office of Education Quality Assurance)',
      'FCT Department of Quality Assurance (FCTA Education Secretariat)',
      'Ogun State Ministry of Education, Science and Technology',
      'Rivers State Ministry of Education',
      'Federal Ministry of Education',
      'Universal Basic Education Commission (UBEC) / SUBEB'
    ],
    supportedIndividualIdTypes: ['nin', 'bvn', 'passport', 'drivers_license'],
    automatedIndividualKycSupported: true,
    nonCorporateEntityExemptFromRegistry: NON_CORPORATE_EXEMPT_ENTITIES
  },
  GH: {
    jurisdictionCode: 'GH',
    countryName: 'Ghana',
    corporateRegistryName: 'Office of the Registrar of Companies (ORC Ghana)',
    corporateRegistryCode: 'ORC_GH',
    automatedCorporateProviderSupported: false,
    supportedCorporatePrefixes: ['CS', 'BN', 'CG'],
    educationRegulatorLabel: 'Ghana Education Service (GES) / National Schools Inspectorate Authority (NaSIA)',
    educationRegulatorExamples: ['Ghana Education Service (GES)', 'NaSIA'],
    supportedIndividualIdTypes: ['national_id', 'passport', 'drivers_license'],
    automatedIndividualKycSupported: false,
    nonCorporateEntityExemptFromRegistry: NON_CORPORATE_EXEMPT_ENTITIES
  },
  KE: {
    jurisdictionCode: 'KE',
    countryName: 'Kenya',
    corporateRegistryName: 'Business Registration Service (BRS Kenya)',
    corporateRegistryCode: 'BRS_KE',
    automatedCorporateProviderSupported: false,
    supportedCorporatePrefixes: ['PVT', 'BN', 'CPR'],
    educationRegulatorLabel: 'Ministry of Education Kenya / County Education Board',
    educationRegulatorExamples: ['Ministry of Education Kenya', 'County Education Board'],
    supportedIndividualIdTypes: ['national_id', 'passport'],
    automatedIndividualKycSupported: false,
    nonCorporateEntityExemptFromRegistry: NON_CORPORATE_EXEMPT_ENTITIES
  },
  GB: {
    jurisdictionCode: 'GB',
    countryName: 'United Kingdom',
    corporateRegistryName: 'Companies House / Charity Commission',
    corporateRegistryCode: 'COMPANIES_HOUSE_GB',
    automatedCorporateProviderSupported: false,
    supportedCorporatePrefixes: ['CH', 'CC'],
    educationRegulatorLabel: 'Department for Education (DfE) / Ofsted',
    educationRegulatorExamples: ['Department for Education (DfE)', 'Ofsted'],
    supportedIndividualIdTypes: ['passport', 'drivers_license'],
    automatedIndividualKycSupported: false,
    nonCorporateEntityExemptFromRegistry: NON_CORPORATE_EXEMPT_ENTITIES
  },
  US: {
    jurisdictionCode: 'US',
    countryName: 'United States',
    corporateRegistryName: 'State Secretary of State / IRS Exempt Organizations Registry',
    corporateRegistryCode: 'SOS_US',
    automatedCorporateProviderSupported: false,
    supportedCorporatePrefixes: ['EIN', 'SOS'],
    educationRegulatorLabel: 'State Department of Education / Regional Accrediting Body',
    educationRegulatorExamples: ['State Department of Education', 'Regional Accreditation Board'],
    supportedIndividualIdTypes: ['passport', 'drivers_license'],
    automatedIndividualKycSupported: false,
    nonCorporateEntityExemptFromRegistry: NON_CORPORATE_EXEMPT_ENTITIES
  }
};

export function normalizeJurisdictionCode(codeOrCountry: string | undefined | null): string {
  const raw = (codeOrCountry || 'NG').trim().toUpperCase();
  if (raw.length === 2 && /^[A-Z]{2}$/.test(raw)) return raw;
  const byName = Object.values(JURISDICTION_VERIFICATION_REGISTRY).find(
    cfg => cfg.countryName.toUpperCase() === raw
  );
  return byName ? byName.jurisdictionCode : 'NG';
}

export function getJurisdictionVerificationConfig(codeOrCountry: string | undefined | null): JurisdictionVerificationConfig {
  const code = normalizeJurisdictionCode(codeOrCountry);
  return (
    JURISDICTION_VERIFICATION_REGISTRY[code] || {
      jurisdictionCode: code,
      countryName: code,
      corporateRegistryName: 'National Corporate / Institutional Registry',
      corporateRegistryCode: `REGISTRY_${code}`,
      automatedCorporateProviderSupported: false,
      supportedCorporatePrefixes: [],
      educationRegulatorLabel: 'National or Sub-National Ministry of Education / Education Authority',
      educationRegulatorExamples: ['Ministry of Education'],
      supportedIndividualIdTypes: ['national_id', 'passport', 'drivers_license'],
      automatedIndividualKycSupported: false,
      nonCorporateEntityExemptFromRegistry: NON_CORPORATE_EXEMPT_ENTITIES
    }
  );
}

export function isCacRequiredForEntity(
  jurisdictionCode: string,
  classification: LegalEntityClassification
): boolean {
  const cfg = getJurisdictionVerificationConfig(jurisdictionCode);
  if (cfg.jurisdictionCode !== 'NG') return false;
  return !cfg.nonCorporateEntityExemptFromRegistry.includes(classification);
}

export function normalizeCorporateRegistrationNumber(raw: string | undefined | null): string {
  if (!raw) return '';
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function inferNigerianCacCompanyType(
  registrationNumber: string,
  entityClassification?: LegalEntityClassification,
  explicit?: NigerianCacCompanyType
): NigerianCacCompanyType {
  if (explicit === 'RC' || explicit === 'BN' || explicit === 'IT') return explicit;
  const normalized = normalizeCorporateRegistrationNumber(registrationNumber);
  if (normalized.startsWith('IT')) return 'IT';
  if (normalized.startsWith('BN')) return 'BN';
  if (normalized.startsWith('RC')) return 'RC';
  if (
    entityClassification === 'incorporated_trustees' ||
    entityClassification === 'registered_foundation'
  ) {
    return 'IT';
  }
  if (entityClassification === 'individual_proprietor' || entityClassification === 'partnership') {
    return 'BN';
  }
  return 'RC';
}

export function stripCacPrefix(registrationNumber: string): string {
  const normalized = normalizeCorporateRegistrationNumber(registrationNumber);
  return normalized.replace(/^(RC|BN|IT)/, '');
}

export function normalizeLegalEntityName(name: string): string {
  return name
    .trim()
    .toUpperCase()
    .replace(/\bLIMITED\b/g, 'LTD')
    .replace(/\bINCORPORATED\b/g, 'INC')
    .replace(/\bPUBLIC LIMITED COMPANY\b/g, 'PLC')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function areInstitutionalNamesCompatible(expectedName: string, returnedName: string): boolean {
  const a = normalizeLegalEntityName(expectedName);
  const b = normalizeLegalEntityName(returnedName);
  if (!a || !b) return false;
  if (a === b) return true;
  // Require strict token overlap (at least 85% of significant words) so superficial partial matches fail.
  const stopWords = new Set(['THE', 'OF', 'AND', 'FOR', 'LTD', 'PLC', 'INC', 'TRUSTEES', 'INCORPORATED']);
  const tokensA = a.split(' ').filter(t => t.length > 1 && !stopWords.has(t));
  const tokensB = b.split(' ').filter(t => t.length > 1 && !stopWords.has(t));
  if (tokensA.length === 0 || tokensB.length === 0) return a === b;
  const setB = new Set(tokensB);
  const matched = tokensA.filter(t => setB.has(t)).length;
  const ratioA = matched / tokensA.length;
  const ratioB = matched / tokensB.length;
  return ratioA >= 0.85 && ratioB >= 0.85;
}
