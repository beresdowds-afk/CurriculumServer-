/**
 * F0-LDPCM Jurisdiction & Regulatory Compliance Profile Registry
 *
 * Supports Nigeria (NDPA 2023 / NDPC) as a first-class baseline plus extensible
 * international and subnational jurisdiction profiles (UK GDPR, EU GDPR, Kenya DPA,
 * Ghana DPA, and International Default).
 *
 * Compliance Discipline:
 *  - Never hardcode Nigeria as the sole jurisdiction.
 *  - Never auto-certify legal compliance.
 *  - Explicitly flag uncertain legal matters for qualified legal counsel review.
 *  - Evaluate child/student age and guardian authorisation dynamically per jurisdiction and purpose.
 */

import type {
  AgeGuardianConsentDecision,
  ConsentPurposeCode,
  JurisdictionComplianceProfile
} from '../../packages/shared-types/src/legalPrivacyConsent';

const BUILTIN_JURISDICTION_PROFILES: readonly JurisdictionComplianceProfile[] = [
  {
    jurisdictionCode: 'NG',
    countryCode: 'NG',
    countryName: 'Nigeria',
    subnationalRegion: null,
    primaryDataProtectionLaw: 'Nigeria Data Protection Act 2023 (NDPA 2023)',
    regulatoryAuthority: 'Nigeria Data Protection Commission (NDPC)',
    regulatoryAuthorityWebsite: 'https://ndpc.gov.ng',
    childConsentAgeThreshold: 18,
    requiresVerifiedGuardianBelowAge: 18,
    breachNotificationWindowHours: 72,
    electronicCommunicationsStatute:
      'Cybercrimes (Prohibition, Prevention, etc.) Act (as amended) and Evidence Act electronic-record provisions',
    educationAndChildProtectionFramework:
      'Child’s Rights Act (Federal / applicable State domestication), Federal/State Ministry of Education safeguarding standards, and NDPA 2023 Section 31 child-data protections',
    crossBorderTransferRequirement:
      'NDPA 2023 Sections 41–43 adequacy decision, binding corporate rules, standard contractual clauses, or explicit informed consent with NDPC guidance compliance',
    dataSubjectRights: [
      'Right to be informed of processing purposes, legal bases, and recipients',
      'Right of access to personal data held by the controller',
      'Right to rectification of inaccurate or incomplete personal data',
      'Right to erasure where retention is no longer justified by law or contract',
      'Right to restriction of processing and right to object',
      'Right to data portability where processing is automated on contract or consent',
      'Right to withdraw optional consent at any time without affecting prior lawful processing',
      'Right not to be subject to solely automated decisions with legal or similarly significant effects',
      'Right to lodge a complaint with the Nigeria Data Protection Commission (NDPC)'
    ],
    legalReviewStatus: 'pending_local_counsel_review',
    uncertainLegalMatters: [
      'Verify whether the institution meets NDPC Major Data Controller / Data Controller of Major Importance (DCMI) registration thresholds.',
      'Confirm state-level Child’s Rights Law domestication specifics for the school’s state of operation.',
      'Confirm whether institutional photography/media or biometric attendance requires separate parent/guardian signed addendum under local ministry policy.'
    ]
  },
  {
    jurisdictionCode: 'GB',
    countryCode: 'GB',
    countryName: 'United Kingdom',
    subnationalRegion: null,
    primaryDataProtectionLaw: 'UK General Data Protection Regulation (UK GDPR) and Data Protection Act 2018',
    regulatoryAuthority: 'Information Commissioner’s Office (ICO)',
    regulatoryAuthorityWebsite: 'https://ico.org.uk',
    childConsentAgeThreshold: 13,
    requiresVerifiedGuardianBelowAge: 13,
    breachNotificationWindowHours: 72,
    electronicCommunicationsStatute: 'Privacy and Electronic Communications Regulations (PECR) and Electronic Communications Act 2000',
    educationAndChildProtectionFramework:
      'ICO Age Appropriate Design Code (Children’s Code), Keeping Children Safe in Education (KCSIE), and UK GDPR Article 8',
    crossBorderTransferRequirement:
      'UK Adequacy Regulations, UK International Data Transfer Agreement (IDTA), or UK Addendum to EU SCCs',
    dataSubjectRights: [
      'Right to be informed',
      'Right of access (Subject Access Request)',
      'Right to rectification',
      'Right to erasure',
      'Right to restrict processing',
      'Right to data portability',
      'Right to object',
      'Rights related to automated decision-making and profiling',
      'Right to complain to the Information Commissioner’s Office (ICO)'
    ],
    legalReviewStatus: 'pending_local_counsel_review',
    uncertainLegalMatters: [
      'Verify school public-task legal basis vs contract basis for independent vs state-maintained schools.',
      'Assess ICO Children’s Code high-privacy-by-default settings for learners aged 13–17.'
    ]
  },
  {
    jurisdictionCode: 'EU',
    countryCode: 'EU',
    countryName: 'European Union (EEA)',
    subnationalRegion: null,
    primaryDataProtectionLaw: 'Regulation (EU) 2016/679 (General Data Protection Regulation — GDPR)',
    regulatoryAuthority: 'Competent EU/EEA Data Protection Supervisory Authority',
    regulatoryAuthorityWebsite: 'https://edpb.europa.eu',
    childConsentAgeThreshold: 16,
    requiresVerifiedGuardianBelowAge: 16,
    breachNotificationWindowHours: 72,
    electronicCommunicationsStatute: 'ePrivacy Directive (2002/58/EC) and eIDAS Regulation (EU) 910/2014',
    educationAndChildProtectionFramework:
      'GDPR Article 8 child-consent framework (Member State threshold 13–16) and applicable national education law',
    crossBorderTransferRequirement:
      'GDPR Chapter V adequacy decision, EU Standard Contractual Clauses (2021/914), and Transfer Impact Assessment',
    dataSubjectRights: [
      'Right to transparent information (Articles 13–14)',
      'Right of access (Article 15)',
      'Right to rectification (Article 16)',
      'Right to erasure (Article 17)',
      'Right to restriction of processing (Article 18)',
      'Right to data portability (Article 20)',
      'Right to object (Article 21)',
      'Right not to be subject to solely automated decision-making (Article 22)',
      'Right to lodge a complaint with a supervisory authority (Article 77)'
    ],
    legalReviewStatus: 'pending_local_counsel_review',
    uncertainLegalMatters: [
      'Confirm Member State derogation for Article 8 digital consent age (between 13 and 16).',
      'Confirm national employment-data rules for teachers and non-teaching staff.'
    ]
  },
  {
    jurisdictionCode: 'KE',
    countryCode: 'KE',
    countryName: 'Kenya',
    subnationalRegion: null,
    primaryDataProtectionLaw: 'Kenya Data Protection Act, 2019 (DPA 2019)',
    regulatoryAuthority: 'Office of the Data Protection Commissioner (ODPC)',
    regulatoryAuthorityWebsite: 'https://www.odpc.go.ke',
    childConsentAgeThreshold: 18,
    requiresVerifiedGuardianBelowAge: 18,
    breachNotificationWindowHours: 72,
    electronicCommunicationsStatute: 'Kenya Information and Communications Act (KICA)',
    educationAndChildProtectionFramework:
      'Children Act 2022, Basic Education Act, and DPA 2019 Section 33 child personal-data protections',
    crossBorderTransferRequirement:
      'DPA 2019 Sections 48–49 proof of appropriate safeguards or ODPC authorisation for sensitive personal data',
    dataSubjectRights: [
      'Right to be informed of the use to which personal data is put',
      'Right to access personal data in custody of data controller or processor',
      'Right to object to processing of all or part of personal data',
      'Right to correction of false or misleading data',
      'Right to deletion of false or misleading data',
      'Right to withdraw consent and complain to ODPC'
    ],
    legalReviewStatus: 'pending_local_counsel_review',
    uncertainLegalMatters: [
      'Confirm ODPC mandatory registration as Data Controller/Processor for the school institution.'
    ]
  },
  {
    jurisdictionCode: 'GH',
    countryCode: 'GH',
    countryName: 'Ghana',
    subnationalRegion: null,
    primaryDataProtectionLaw: 'Ghana Data Protection Act, 2012 (Act 843)',
    regulatoryAuthority: 'Data Protection Commission (DPC Ghana)',
    regulatoryAuthorityWebsite: 'https://www.dataprotection.org.gh',
    childConsentAgeThreshold: 18,
    requiresVerifiedGuardianBelowAge: 18,
    breachNotificationWindowHours: 72,
    electronicCommunicationsStatute: 'Electronic Transactions Act, 2008 (Act 772)',
    educationAndChildProtectionFramework: 'Children’s Act, 1998 (Act 560) and Ghana Education Service safeguarding policies',
    crossBorderTransferRequirement: 'Act 843 accountability and cross-border contractual safeguards',
    dataSubjectRights: [
      'Right to access personal data',
      'Right to prevent processing likely to cause damage or distress',
      'Right to prevent processing for direct marketing',
      'Right to rectification, blocking, erasure, or destruction',
      'Right to complain to the Data Protection Commission'
    ],
    legalReviewStatus: 'pending_local_counsel_review',
    uncertainLegalMatters: [
      'Confirm annual DPC Ghana institutional data-controller registration renewal.'
    ]
  },
  {
    jurisdictionCode: 'INTL',
    countryCode: 'INTL',
    countryName: 'International Baseline (Pending Jurisdiction Counsel Customisation)',
    subnationalRegion: null,
    primaryDataProtectionLaw: 'Applicable Local Data Protection & Privacy Law (requires local counsel confirmation)',
    regulatoryAuthority: 'Competent National Data Protection Authority',
    regulatoryAuthorityWebsite: 'https://globalprivacyassembly.org',
    childConsentAgeThreshold: 18,
    requiresVerifiedGuardianBelowAge: 18,
    breachNotificationWindowHours: 72,
    electronicCommunicationsStatute: 'Applicable Electronic Transactions and Communications Law',
    educationAndChildProtectionFramework: 'Applicable Education Sector Privacy and Child Safeguarding Regulations',
    crossBorderTransferRequirement: 'Contractual transfer safeguards and informed data-subject disclosure',
    dataSubjectRights: [
      'Right to notice and transparency',
      'Right of access and correction',
      'Right to deletion where legally permissible',
      'Right to withdraw optional consent',
      'Right to lodge a privacy complaint with the controller or local regulator'
    ],
    legalReviewStatus: 'pending_local_counsel_review',
    uncertainLegalMatters: [
      'No jurisdiction-specific statutory profile was matched; qualified local legal counsel must review and configure local law clauses prior to publication.'
    ]
  }
];

export class JurisdictionComplianceRegistry {
  private readonly profiles = new Map<string, JurisdictionComplianceProfile>();

  constructor(customProfiles?: readonly JurisdictionComplianceProfile[]) {
    for (const profile of BUILTIN_JURISDICTION_PROFILES) {
      this.profiles.set(profile.jurisdictionCode.toUpperCase(), profile);
    }
    if (customProfiles) {
      for (const profile of customProfiles) {
        this.profiles.set(profile.jurisdictionCode.toUpperCase(), profile);
      }
    }
  }

  registerProfile(profile: JurisdictionComplianceProfile): void {
    this.profiles.set(profile.jurisdictionCode.toUpperCase(), profile);
  }

  listProfiles(): JurisdictionComplianceProfile[] {
    return Array.from(this.profiles.values());
  }

  getByCode(jurisdictionCode: string): JurisdictionComplianceProfile | null {
    return this.profiles.get(jurisdictionCode.trim().toUpperCase()) ?? null;
  }

  /**
   * Resolves the best matching jurisdiction compliance profile from explicit code,
   * country name/code, and optional subnational region. Never hardcodes Nigeria as
   * the only option; falls back cleanly to INTL (flagged for counsel review).
   */
  resolveProfile(input: {
    jurisdictionCode?: string | null;
    country?: string | null;
    stateProvince?: string | null;
  }): JurisdictionComplianceProfile {
    if (input.jurisdictionCode) {
      const exact = this.getByCode(input.jurisdictionCode);
      if (exact) return exact;
      const countryPart = input.jurisdictionCode.split('-')[0];
      const base = this.getByCode(countryPart);
      if (base) {
        return {
          ...base,
          jurisdictionCode: input.jurisdictionCode.trim().toUpperCase(),
          subnationalRegion: input.stateProvince?.trim() || base.subnationalRegion || null
        };
      }
    }

    const normalizedCountry = (input.country || '').trim().toLowerCase();
    if (normalizedCountry === 'ng' || normalizedCountry.includes('nigeria')) {
      const ng = this.profiles.get('NG')!;
      return input.stateProvince?.trim()
        ? { ...ng, subnationalRegion: input.stateProvince.trim() }
        : ng;
    }
    if (
      normalizedCountry === 'gb' ||
      normalizedCountry === 'uk' ||
      normalizedCountry.includes('united kingdom') ||
      normalizedCountry.includes('britain')
    ) {
      return this.profiles.get('GB')!;
    }
    if (
      normalizedCountry === 'eu' ||
      normalizedCountry.includes('europe') ||
      normalizedCountry.includes('germany') ||
      normalizedCountry.includes('france') ||
      normalizedCountry.includes('ireland') ||
      normalizedCountry.includes('netherlands')
    ) {
      return this.profiles.get('EU')!;
    }
    if (normalizedCountry === 'ke' || normalizedCountry.includes('kenya')) {
      return this.profiles.get('KE')!;
    }
    if (normalizedCountry === 'gh' || normalizedCountry.includes('ghana')) {
      return this.profiles.get('GH')!;
    }

    const intl = this.profiles.get('INTL')!;
    if (input.country?.trim()) {
      return {
        ...intl,
        countryName: input.country.trim(),
        subnationalRegion: input.stateProvince?.trim() || null
      };
    }
    return intl;
  }

  /**
   * Evaluates whether a student/child may self-consent or requires verified
   * parent/guardian authorisation based on jurisdiction compliance profile,
   * subject age, and processing purpose.
   *
   * Never assumes every student can consent or every student requires identical consent.
   */
  evaluateAgeAndGuardianConsent(input: {
    jurisdictionCode: string;
    subjectAgeYears: number | null | undefined;
    purposeCode: ConsentPurposeCode;
  }): AgeGuardianConsentDecision {
    const profile = this.resolveProfile({ jurisdictionCode: input.jurisdictionCode });
    const age = typeof input.subjectAgeYears === 'number' && Number.isFinite(input.subjectAgeYears)
      ? input.subjectAgeYears
      : null;

    // Statutory/safeguarding/privacy notices do not rely on consent as legal basis
    if (
      input.purposeCode === 'privacy_notice_disclosure' ||
      input.purposeCode === 'student_safeguarding_notice'
    ) {
      return {
        jurisdictionCode: profile.jurisdictionCode,
        subjectAgeYears: age,
        purposeCode: input.purposeCode,
        requiresGuardianAuthorisation: age !== null ? age < profile.requiresVerifiedGuardianBelowAge : true,
        studentMaySelfConsent: age !== null && age >= profile.childConsentAgeThreshold,
        applicableAgeThreshold: profile.childConsentAgeThreshold,
        legalBasisRecommended: 'legal_obligation',
        requiresCounselReviewFlag: false,
        rationale:
          'Transparency notices and child-safeguarding disclosures are delivered under statutory/transparency obligations rather than consent; parent/guardian visibility is maintained for minors.'
      };
    }

    // Optional high-sensitivity consents (photography/media, marketing, research, optional AI)
    const isOptionalConsentPurpose =
      input.purposeCode === 'photography_and_media' ||
      input.purposeCode === 'marketing_communications' ||
      input.purposeCode === 'research_and_product_improvement' ||
      input.purposeCode === 'optional_ai_processing' ||
      input.purposeCode === 'educational_communications';

    if (age === null) {
      // Age unknown: default safely to requiring verified guardian authorisation and flag for review
      return {
        jurisdictionCode: profile.jurisdictionCode,
        subjectAgeYears: null,
        purposeCode: input.purposeCode,
        requiresGuardianAuthorisation: true,
        studentMaySelfConsent: false,
        applicableAgeThreshold: profile.childConsentAgeThreshold,
        legalBasisRecommended: isOptionalConsentPurpose ? 'parental_guardian_consent' : 'contract',
        requiresCounselReviewFlag: true,
        rationale: `Subject age is unavailable; under ${profile.primaryDataProtectionLaw} conservative child-protection defaults require verified parent/guardian authorisation until age >= ${profile.childConsentAgeThreshold} is verified.`
      };
    }

    if (age < profile.requiresVerifiedGuardianBelowAge) {
      return {
        jurisdictionCode: profile.jurisdictionCode,
        subjectAgeYears: age,
        purposeCode: input.purposeCode,
        requiresGuardianAuthorisation: true,
        studentMaySelfConsent: false,
        applicableAgeThreshold: profile.childConsentAgeThreshold,
        legalBasisRecommended: isOptionalConsentPurpose ? 'parental_guardian_consent' : 'contract',
        requiresCounselReviewFlag: profile.legalReviewStatus !== 'reviewed_baseline',
        rationale: `Learner age (${age}) is below the ${profile.jurisdictionCode} consent threshold (${profile.childConsentAgeThreshold}) under ${profile.primaryDataProtectionLaw}; verified parent/guardian authorisation is mandatory.`
      };
    }

    // Student meets or exceeds jurisdiction threshold (e.g., 13+ in UK, 16+ in EU, 18+ in NG)
    // Even above digital age of consent, photography/media or marketing for secondary learners under 18 should flag counsel review in mixed-age schools
    const requiresCounselNote = isOptionalConsentPurpose && age < 18;
    return {
      jurisdictionCode: profile.jurisdictionCode,
      subjectAgeYears: age,
      purposeCode: input.purposeCode,
      requiresGuardianAuthorisation: false,
      studentMaySelfConsent: true,
      applicableAgeThreshold: profile.childConsentAgeThreshold,
      legalBasisRecommended: isOptionalConsentPurpose ? 'explicit_consent' : 'contract',
      requiresCounselReviewFlag: requiresCounselNote,
      rationale: requiresCounselNote
        ? `Learner age (${age}) meets the ${profile.jurisdictionCode} digital consent threshold (${profile.childConsentAgeThreshold}); self-consent is permitted by baseline rule, with local safeguarding review advised for under-18 media/marketing.`
        : `Learner age (${age}) meets or exceeds the ${profile.jurisdictionCode} threshold (${profile.childConsentAgeThreshold}) under ${profile.primaryDataProtectionLaw}.`
    };
  }
}

export const defaultJurisdictionRegistry = new JurisdictionComplianceRegistry();
