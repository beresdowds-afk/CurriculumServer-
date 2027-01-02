/**
 * F0-LDPCM Master Legal Document Template Registry
 *
 * Defines structured, template-driven, legally reviewable master templates for all three
 * strictly separated legal domains:
 *  - Domain A: Curriculum Server Platform (15 general + 6 institutional/commercial = 21)
 *  - Domain B: Provisioned School Instances (16 core + 7 conditional/optional = 23)
 *  - Domain C: Independent Teachers Suite (14 core + 4 conditional/optional = 18)
 *
 * Governance Invariants:
 *  - Template status is tracked separately from generated document status.
 *  - No AI-generated unrestricted legal text is published automatically.
 *  - Controller / joint-controller / processor distinctions are explicit per domain.
 *  - Privacy notices are NEVER framed as blanket consent; non-consent legal bases
 *    (contract, legal obligation, legitimate interests) are stated explicitly.
 */

import type {
  ConsentClassification,
  ConsentPurposeCode,
  LegalAcceptanceEventType,
  LegalAudienceRole,
  LegalBasisType,
  LegalDataRole,
  LegalDocumentTemplate,
  LegalDocumentType,
  LegalDomain,
  StructuredLegalSection
} from '../../packages/shared-types/src/legalPrivacyConsent';

interface TemplateSeed {
  templateId: string;
  domain: LegalDomain;
  documentType: LegalDocumentType;
  title: string;
  shortLabel: string;
  summary: string;
  applicableRoles: readonly LegalAudienceRole[];
  showOnAuthPages: boolean;
  requiredOnRegistration: boolean;
  isOptionalConsent: boolean;
  consentClassification: ConsentClassification;
  purposeCode: ConsentPurposeCode;
  legalBasis: LegalBasisType;
  defaultEventType: LegalAcceptanceEventType;
  dataRole: LegalDataRole;
  controllerRoleDescription: string;
  requiredInstitutionalVariables?: readonly string[];
  optionalInstitutionalVariables?: readonly string[];
  sections: readonly StructuredLegalSection[];
}

function buildTemplate(seed: TemplateSeed): LegalDocumentTemplate {
  return {
    templateId: seed.templateId,
    templateVersion: '1.0.0',
    domain: seed.domain,
    documentType: seed.documentType,
    title: seed.title,
    shortLabel: seed.shortLabel,
    summary: seed.summary,
    status: 'approved',
    language: 'en',
    supportedJurisdictions: ['NG', 'GB', 'EU', 'KE', 'GH', 'INTL'],
    applicableRoles: seed.applicableRoles,
    showOnAuthPages: seed.showOnAuthPages,
    requiredOnRegistration: seed.requiredOnRegistration,
    isOptionalConsent: seed.isOptionalConsent,
    consentClassification: seed.consentClassification,
    purposeCode: seed.purposeCode,
    legalBasis: seed.legalBasis,
    defaultEventType: seed.defaultEventType,
    dataRole: seed.dataRole,
    controllerRoleDescription: seed.controllerRoleDescription,
    requiredInstitutionalVariables: seed.requiredInstitutionalVariables ?? [],
    optionalInstitutionalVariables: seed.optionalInstitutionalVariables ?? [],
    sections: seed.sections,
    reviewCycleDays: 365
  };
}

// =============================================================================
// DOMAIN A — CURRICULUM SERVER PLATFORM (15 General + 6 Institutional/Commercial)
// =============================================================================

const PLATFORM_GENERAL_ROLES: readonly LegalAudienceRole[] = [
  'platform_public',
  'platform_user',
  'institutional_representative',
  'platform_admin'
];

const PLATFORM_INSTITUTIONAL_ROLES: readonly LegalAudienceRole[] = [
  'institutional_representative',
  'platform_admin'
];

const DOMAIN_A_TEMPLATES: readonly LegalDocumentTemplate[] = [
  buildTemplate({
    templateId: 'tpl_platform_terms_of_use',
    domain: 'platform',
    documentType: 'platform_terms_of_use',
    title: 'Curriculum Server Platform Terms of Use',
    shortLabel: 'Platform Terms of Use',
    summary:
      'Governs access to the central Curriculum Server control plane, public website, and platform-level services operated by {{platformOperatorName}}.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: true,
    isOptionalConsent: false,
    consentClassification: 'mandatory_contract',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'contractual_acceptance',
    dataRole: 'data_controller',
    controllerRoleDescription:
      '{{platformOperatorName}} acts as Data Controller for central platform accounts, security logs, and platform commercial administration, and as Data Processor for school-controlled student and staff records processed on behalf of provisioned school instances.',
    sections: [
      {
        sectionId: 'scope_and_parties',
        heading: '1. Scope and Legal Separation',
        mandatory: true,
        paragraphs: [
          'These Platform Terms of Use govern your access to the central Curriculum Server platform operated by {{platformOperatorName}} under {{primaryDataProtectionLaw}} ({{jurisdictionName}}).',
          'Curriculum Server operates three strictly separated legal domains: (a) the central Curriculum Server Platform, (b) independently provisioned School Instances controlled by each respective school institution, and (c) the Independent Teachers Suite for individual educators. Acceptance of these Platform Terms does not constitute acceptance of any school instance’s terms or Independent Teachers Suite terms.'
        ]
      },
      {
        sectionId: 'accounts_and_csuid',
        heading: '2. Accounts, CSUID Identity and Authorised Use',
        mandatory: true,
        paragraphs: [
          'Platform access requires authenticated credentials managed through Curriculum Server F0 identity services and PIAM authorisation controls. You must keep credentials confidential and promptly notify {{dataRightsContactEmail}} of suspected unauthorised access.'
        ]
      },
      {
        sectionId: 'governing_law',
        heading: '3. Governing Law and Review',
        mandatory: true,
        paragraphs: [
          'These terms are structured for {{jurisdictionName}} and are subject to periodic legal review. Material revisions will be published with a new version number and effective date without overwriting historical accepted versions.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_privacy_policy',
    domain: 'platform',
    documentType: 'platform_privacy_policy',
    title: 'Curriculum Server Privacy Policy',
    shortLabel: 'Platform Privacy Policy',
    summary:
      'Transparent disclosure of how Curriculum Server collects, uses, retains, and safeguards platform-level personal data, clearly separating platform-controller and school-controller roles.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: true,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription:
      '{{platformOperatorName}} is the Data Controller ONLY for platform-level processing (platform accounts, CSUID authentication, security telemetry, billing metadata, and platform administration). Each provisioned school is the independent Data Controller for its own school instance data.',
    sections: [
      {
        sectionId: 'controller_processor_distinction',
        heading: '1. Data Controller and Data Processor Boundaries',
        mandatory: true,
        paragraphs: [
          '{{platformOperatorName}} does NOT claim to be Data Controller for every item of student, parent, or staff data processed inside an individual school instance. Each provisioned school determines the purposes and means of processing within its school instance and serves as Data Controller for those records, with {{platformOperatorName}} acting as Data Processor under the institutional Data Processing Agreement.',
          'For central platform accounts, CSUID identity authentication, platform administration, billing metadata, and central security audit logs, {{platformOperatorName}} acts as Data Controller under {{primaryDataProtectionLaw}}.'
        ]
      },
      {
        sectionId: 'categories_and_bases',
        heading: '2. Categories of Platform Data and Lawful Bases',
        mandatory: true,
        paragraphs: [
          'Acknowledging this Privacy Policy confirms you have received transparency information; it is NOT blanket consent to optional processing. Where processing relies on contract, legal obligation, or legitimate security interests, that basis is stated explicitly below.'
        ],
        bulletPoints: [
          'Account & identity information and CSUID authentication credentials (Legal basis: Contract & Legal Obligation).',
          'Account security, access, and tamper-evident audit logs (Legal basis: Legal Obligation & Legitimate Security Interests).',
          'Institutional subscription and billing metadata (Legal basis: Contract & Tax/Accounting Legal Obligations).',
          'Platform administration records, feature usage telemetry, and platform communications (Legal basis: Contract & Legitimate Interests).',
          'AI service interactions via Central AI Gateway (Legal basis: Contract / Explicit Consent where optional).',
          'Infrastructure & service-provider disclosures, retention schedules, and cross-border transfer safeguards: {{crossBorderTransferRequirement}}.'
        ]
      },
      {
        sectionId: 'data_subject_rights',
        heading: '3. Data-Subject Rights and Regulatory Complaints',
        mandatory: true,
        paragraphs: [
          'Under {{primaryDataProtectionLaw}}, you may exercise access, rectification, erasure, restriction, objection, portability, and consent-withdrawal rights by contacting {{dataRightsContactEmail}}. You may also lodge a complaint with {{regulatoryAuthority}} ({{regulatoryAuthorityWebsite}}).'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_general_legal_notice',
    domain: 'platform',
    documentType: 'platform_general_legal_notice',
    title: 'General Platform Legal Notice',
    shortLabel: 'Platform Legal Notice',
    summary: 'Corporate operator disclosures, official notices, and legal contact information for Curriculum Server.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{platformOperatorName}} publishes statutory operator disclosures for the central platform.',
    sections: [
      {
        sectionId: 'operator_identification',
        heading: '1. Platform Operator Identification',
        mandatory: true,
        paragraphs: [
          'Operator: {{platformOperatorName}}. Official legal and privacy contact: {{dataRightsContactEmail}}. Registered address: {{platformOperatorAddress}}.',
          'Governing regulatory framework reference: {{primaryDataProtectionLaw}} and {{electronicCommunicationsStatute}}.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_user_agreement',
    domain: 'platform',
    documentType: 'platform_user_agreement',
    title: 'Platform User Agreement',
    shortLabel: 'Platform User Agreement',
    summary: 'Contractual terms for individual platform users and institutional representatives accessing central Curriculum Server services.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: true,
    isOptionalConsent: false,
    consentClassification: 'mandatory_contract',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'contractual_acceptance',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{platformOperatorName}} acts as Data Controller for direct platform user contract execution.',
    sections: [
      {
        sectionId: 'user_commitments',
        heading: '1. Contractual Relationship and Identity Portability',
        mandatory: true,
        paragraphs: [
          'This Platform User Agreement governs your direct contractual relationship with {{platformOperatorName}} for central platform tools, onboarding portals, and identity verification.',
          'Your CSUID portable identity remains distinct from any school-assigned employment or enrolment account.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_subscription_billing_terms',
    domain: 'platform',
    documentType: 'platform_subscription_billing_terms',
    title: 'Platform Subscription and Billing Terms',
    shortLabel: 'Subscription & Billing Terms',
    summary: 'Subscription cycles, commercial invoicing, renewals, and billing disclosures for central platform services.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_contract',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'contractual_acceptance',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{platformOperatorName}} processes commercial billing metadata under contract and financial law.',
    sections: [
      {
        sectionId: 'billing_and_renewals',
        heading: '1. Subscriptions, Fees and Invoicing',
        mandatory: true,
        paragraphs: [
          'Paid platform tiers and institutional entitlements are billed according to published plan terms and verified payment receipts. Payment credentials are processed by authorised payment service providers and never stored in plain text.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_acceptable_use_policy',
    domain: 'platform',
    documentType: 'platform_acceptable_use_policy',
    title: 'Platform Acceptable Use Policy',
    shortLabel: 'Acceptable Use Policy',
    summary: 'Prohibited conduct, security integrity standards, and lawful educational use obligations across the platform.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_policy',
    purposeCode: 'mandatory_policy_compliance',
    legalBasis: 'contract',
    defaultEventType: 'mandatory_policy_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{platformOperatorName}} enforces platform-wide abuse prevention and security rules.',
    sections: [
      {
        sectionId: 'acceptable_conduct',
        heading: '1. Lawful Use and Security Integrity',
        mandatory: true,
        paragraphs: [
          'Users must not attempt to bypass tenant isolation, probe cryptographic infrastructure, impersonate another CSUID, or upload unlawful or infringing material.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_account_security_policy',
    domain: 'platform',
    documentType: 'platform_account_security_policy',
    title: 'Platform Account and Security Policy',
    shortLabel: 'Account & Security Policy',
    summary: 'Authentication standards, MFA assurance, session hygiene, and breach reporting obligations.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_policy',
    purposeCode: 'mandatory_policy_compliance',
    legalBasis: 'legal_obligation',
    defaultEventType: 'mandatory_policy_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{platformOperatorName}} maintains security controls and incident notification workflows.',
    sections: [
      {
        sectionId: 'security_controls',
        heading: '1. Credential Protection and Incident Notification',
        mandatory: true,
        paragraphs: [
          'Privileged administrative accounts require multi-factor authentication. Confirmed personal-data breaches are assessed and notified within {{breachNotificationWindowHours}} hours in accordance with {{primaryDataProtectionLaw}} and {{regulatoryAuthority}} guidance.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_cookie_tracking_notice',
    domain: 'platform',
    documentType: 'platform_cookie_tracking_notice',
    title: 'Platform Cookie and Tracking Notice',
    shortLabel: 'Cookie & Tracking Notice',
    summary: 'Explains strictly necessary authentication cookies versus any optional analytics or tracking technologies.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{platformOperatorName}} discloses HTTP-only session cookies and optional telemetry controls.',
    sections: [
      {
        sectionId: 'strictly_necessary_cookies',
        heading: '1. Strictly Necessary Session Cookies',
        mandatory: true,
        paragraphs: [
          'Curriculum Server uses HttpOnly, SameSite-protected cookies strictly necessary for authenticated sessions and CSRF protection. Optional non-essential tracking is never enabled without separate opt-in consent.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_electronic_communications_notice',
    domain: 'platform',
    documentType: 'platform_electronic_communications_notice',
    title: 'Platform Electronic Communications Notice',
    shortLabel: 'Electronic Communications Notice',
    summary: 'Legal notice governing transactional security alerts, legal change notifications, and electronic records.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{platformOperatorName}} delivers mandatory operational and legal notices electronically.',
    sections: [
      {
        sectionId: 'electronic_notices',
        heading: '1. Electronic Delivery of Legal and Security Notices',
        mandatory: true,
        paragraphs: [
          'Under {{electronicCommunicationsStatute}}, transactional notices (password resets, MFA codes, billing receipts, and material legal-document updates) are delivered electronically to your verified contact channel. Promotional marketing is strictly separate and requires opt-in consent.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_data_protection_disclosure',
    domain: 'platform',
    documentType: 'platform_data_protection_disclosure',
    title: 'Platform Data Protection and Data Processing Disclosure',
    shortLabel: 'Data Protection Disclosure',
    summary: 'Detailed technical and organisational measures, processing register overview, and cross-border transfer safeguards.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{platformOperatorName}} documents technical/organisational security safeguards and tenant isolation.',
    sections: [
      {
        sectionId: 'toms_and_transfers',
        heading: '1. Technical Safeguards and International Transfers',
        mandatory: true,
        paragraphs: [
          'Curriculum Server enforces PostgreSQL Forced Row-Level Security (RLS), tenant isolation, append-only audit logs, and dedicated cryptographic separation via SCME. International transfers comply with {{crossBorderTransferRequirement}}.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_subprocessor_disclosure',
    domain: 'platform',
    documentType: 'platform_subprocessor_disclosure',
    title: 'Platform Third-party Services and Subprocessor Disclosure',
    shortLabel: 'Subprocessor Disclosure',
    summary: 'Lists infrastructure, cloud database, messaging, AI gateway, and payment subprocessors supporting the platform.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_processor',
    controllerRoleDescription: '{{platformOperatorName}} maintains vetted subprocessor contracts for cloud infrastructure and optional gateways.',
    sections: [
      {
        sectionId: 'subprocessor_categories',
        heading: '1. Categories of Infrastructure and Service Subprocessors',
        mandatory: true,
        paragraphs: [
          'Subprocessors are engaged under written data-protection agreements for cloud hosting (Google Cloud / Cloud Run / Cloud SQL), relational database services, verified payment service providers, authorised messaging gateways, and AI model providers routed through the Central AI Gateway.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_ai_processing_disclosure',
    domain: 'platform',
    documentType: 'platform_ai_processing_disclosure',
    title: 'Platform AI and Automated Processing Disclosure',
    shortLabel: 'AI & Automated Processing Disclosure',
    summary: 'Transparency notice explaining Central AI Gateway usage, human-in-the-loop safeguards, and automated-decision rights.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_processor',
    controllerRoleDescription: '{{platformOperatorName}} operates the Central AI Gateway with human-review controls and prompt minimisation.',
    sections: [
      {
        sectionId: 'ai_safeguards',
        heading: '1. AI Governance and Human Oversight',
        mandatory: true,
        paragraphs: [
          'AI-assisted authoring, curriculum summarisation, and drafting features operate through governed server-side gateways with prompt minimisation. AI outputs do NOT independently certify legal compliance, issue disciplinary rulings, or replace qualified human review.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_ip_content_ownership_policy',
    domain: 'platform',
    documentType: 'platform_ip_content_ownership_policy',
    title: 'Platform Intellectual Property and Content Ownership Policy',
    shortLabel: 'IP & Content Ownership Policy',
    summary: 'Clarifies ownership of platform software, public curriculum metadata, school institutional records, and personal educator assets.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_policy',
    purposeCode: 'mandatory_policy_compliance',
    legalBasis: 'contract',
    defaultEventType: 'mandatory_policy_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{platformOperatorName}} protects platform intellectual property while respecting customer and educator ownership.',
    sections: [
      {
        sectionId: 'ownership_boundaries',
        heading: '1. Software and Customer Content Rights',
        mandatory: true,
        paragraphs: [
          'Curriculum Server retains intellectual property rights in its platform software and master templates. Schools retain ownership of their institutional records, and independent educators retain ownership of their personal teaching materials created in Teachers Suite.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_data_retention_deletion_policy',
    domain: 'platform',
    documentType: 'platform_data_retention_deletion_policy',
    title: 'Platform Data Retention and Deletion Policy',
    shortLabel: 'Data Retention & Deletion Policy',
    summary: 'Retention periods for platform accounts, audit logs, billing records, and legal acceptance evidence.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{platformOperatorName}} applies statutory and contractual retention schedules with verifiable deletion.',
    sections: [
      {
        sectionId: 'retention_schedule',
        heading: '1. Retention Principles and Immutable Legal Evidence',
        mandatory: true,
        paragraphs: [
          'Personal data is retained only as long as required for active service delivery, statutory financial/tax compliance, security auditing, and evidentiary preservation of historical legal acceptances and consent withdrawals.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_complaints_data_rights_procedure',
    domain: 'platform',
    documentType: 'platform_complaints_data_rights_procedure',
    title: 'Platform Complaints and Data Rights Procedure',
    shortLabel: 'Complaints & Data Rights Procedure',
    summary: 'Step-by-step process for submitting data-subject rights requests, privacy complaints, and regulator escalations.',
    applicableRoles: PLATFORM_GENERAL_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{platformOperatorName}} maintains dedicated data-rights intake and response timelines.',
    sections: [
      {
        sectionId: 'rights_channel',
        heading: '1. Exercising Your Rights and Escalation',
        mandatory: true,
        paragraphs: [
          'Submit platform data-rights requests or privacy complaints to {{dataRightsContactEmail}}. Requests relating to records inside a specific school instance should be directed to that school’s Data Protection Contact, with platform processor support as needed. You retain the right to escalate unresolved complaints to {{regulatoryAuthority}} ({{regulatoryAuthorityWebsite}}).'
        ]
      }
    ]
  }),
  // Institutional & Commercial Agreements (6)
  buildTemplate({
    templateId: 'tpl_platform_school_subscription_agreement',
    domain: 'platform',
    documentType: 'platform_school_subscription_agreement',
    title: 'School Subscription Agreement',
    shortLabel: 'School Subscription Agreement',
    summary: 'Commercial subscription contract between Curriculum Server and a subscribing school institution.',
    applicableRoles: PLATFORM_INSTITUTIONAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'institutional_agreement',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'representative_acknowledgement',
    dataRole: 'data_processor',
    controllerRoleDescription: 'Defines commercial subscription scope while affirming the school as Data Controller of its instance.',
    sections: [
      {
        sectionId: 'institutional_subscription',
        heading: '1. Provisioned School Instance Subscription',
        mandatory: true,
        paragraphs: [
          'Governs the provisioning, entitled feature suites, term duration, and renewal of a dedicated or tenant-isolated Curriculum Flow school instance.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_institutional_customer_agreement',
    domain: 'platform',
    documentType: 'platform_institutional_customer_agreement',
    title: 'Institutional Customer Agreement',
    shortLabel: 'Institutional Customer Agreement',
    summary: 'Master services agreement for school groups, proprietors, and educational institutions.',
    applicableRoles: PLATFORM_INSTITUTIONAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'institutional_agreement',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'representative_acknowledgement',
    dataRole: 'data_processor',
    controllerRoleDescription: 'Establishes master institutional obligations and authorised representative authority.',
    sections: [
      {
        sectionId: 'msa_terms',
        heading: '1. Master Institutional Relationship',
        mandatory: true,
        paragraphs: [
          'Defines institutional governance, authorised representative warranties, liability boundaries, and compliance responsibilities between the subscribing institution and {{platformOperatorName}}.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_service_level_agreement',
    domain: 'platform',
    documentType: 'platform_service_level_agreement',
    title: 'Platform Service-Level Agreement (SLA)',
    shortLabel: 'Platform SLA',
    summary: 'Availability commitments, maintenance windows, support tiers, and incident escalation commitments.',
    applicableRoles: PLATFORM_INSTITUTIONAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'institutional_agreement',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'representative_acknowledgement',
    dataRole: 'data_processor',
    controllerRoleDescription: 'Operational service-level targets supporting provisioned school instances.',
    sections: [
      {
        sectionId: 'sla_targets',
        heading: '1. Availability and Support Commitments',
        mandatory: true,
        paragraphs: [
          'Sets forth service availability objectives, scheduled maintenance notice requirements, and incident response escalation procedures for institutional customers.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_data_processing_agreement',
    domain: 'platform',
    documentType: 'platform_data_processing_agreement',
    title: 'Platform Data Processing Agreement (DPA)',
    shortLabel: 'Platform DPA',
    summary: 'Statutory processor contract under NDPA 2023 / GDPR governing how Curriculum Server processes school-controlled data.',
    applicableRoles: PLATFORM_INSTITUTIONAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'institutional_agreement',
    purposeCode: 'institutional_dpa',
    legalBasis: 'legal_obligation',
    defaultEventType: 'representative_acknowledgement',
    dataRole: 'data_processor',
    controllerRoleDescription:
      'Subscribing school acts as Data Controller; {{platformOperatorName}} acts strictly as Data Processor on documented institutional instructions.',
    sections: [
      {
        sectionId: 'dpa_obligations',
        heading: '1. Processor Instructions, Security and Breach Assistance',
        mandatory: true,
        paragraphs: [
          'Under {{primaryDataProtectionLaw}}, {{platformOperatorName}} processes school-instance personal data solely on documented instructions of the School Data Controller, enforces confidentiality and Forced RLS tenant isolation, assists with data-subject rights requests, and notifies the School Controller without undue delay (within {{breachNotificationWindowHours}} hours) upon becoming aware of a personal-data breach.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_payment_billing_terms',
    domain: 'platform',
    documentType: 'platform_payment_billing_terms',
    title: 'Institutional Payment and Billing Terms',
    shortLabel: 'Institutional Billing Terms',
    summary: 'Commercial payment schedules, PSP settlement disclosures, taxes, and invoice dispute rules for institutions.',
    applicableRoles: PLATFORM_INSTITUTIONAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'institutional_agreement',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'representative_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{platformOperatorName}} administers institutional billing and statutory invoicing records.',
    sections: [
      {
        sectionId: 'institutional_payment_terms',
        heading: '1. Institutional Invoicing and Settlement',
        mandatory: true,
        paragraphs: [
          'Details institutional invoicing cycles, verified payment-provider settlement handling, applicable taxes, and billing dispute resolution procedures.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_platform_suspension_termination_terms',
    domain: 'platform',
    documentType: 'platform_suspension_termination_terms',
    title: 'Platform Service Suspension and Termination Terms',
    shortLabel: 'Suspension & Termination Terms',
    summary: 'Conditions for temporary suspension, termination, data export window, and secure decommissioning.',
    applicableRoles: PLATFORM_INSTITUTIONAL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'institutional_agreement',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'representative_acknowledgement',
    dataRole: 'data_processor',
    controllerRoleDescription: 'Governs orderly service exit, school data export, and verifiable deletion.',
    sections: [
      {
        sectionId: 'termination_and_export',
        heading: '1. Suspension Safeguards and Post-Termination Data Export',
        mandatory: true,
        paragraphs: [
          'Upon termination or non-renewal, institutional customers receive a defined data-export window before verifiable tenant decommissioning, subject to statutory retention obligations.'
        ]
      }
    ]
  })
];

// =============================================================================
// DOMAIN B — PROVISIONED SCHOOL INSTANCES (16 Core + 7 Conditional/Optional)
// =============================================================================

const SCHOOL_ALL_ROLES: readonly LegalAudienceRole[] = [
  'proprietor',
  'principal',
  'school_admin',
  'teacher',
  'non_teaching_staff',
  'student',
  'parent',
  'hr_recruitment',
  'school_other'
];

const SCHOOL_STAFF_ROLES: readonly LegalAudienceRole[] = [
  'proprietor',
  'principal',
  'school_admin',
  'teacher',
  'non_teaching_staff',
  'hr_recruitment'
];

const SCHOOL_GOVERNANCE_ROLES: readonly LegalAudienceRole[] = [
  'proprietor',
  'principal',
  'school_admin'
];

const SCHOOL_REQUIRED_CORE_VARS: readonly string[] = [
  'registeredSchoolName',
  'legalEntityName',
  'schoolAddress',
  'officialContactEmail',
  'authorisedRepresentativeName'
];

const SCHOOL_OPTIONAL_VARS: readonly string[] = [
  'tradingOrOperatingName',
  'cacRegistrationNumber',
  'educationalAuthorisationDetails',
  'schoolClassification',
  'governanceStructure',
  'officialTelephone',
  'dpoOrPrivacyContactEmail'
];

const DOMAIN_B_TEMPLATES: readonly LegalDocumentTemplate[] = [
  buildTemplate({
    templateId: 'tpl_school_terms_of_use',
    domain: 'school_instance',
    documentType: 'school_terms_of_use',
    title: '{{registeredSchoolName}} — School Instance Terms of Use',
    shortLabel: 'School Terms of Use',
    summary: 'Institutional terms governing access to {{registeredSchoolName}}’s dedicated digital school portal.',
    applicableRoles: SCHOOL_ALL_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: true,
    isOptionalConsent: false,
    consentClassification: 'mandatory_contract',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'contractual_acceptance',
    dataRole: 'data_controller',
    controllerRoleDescription:
      '{{registeredSchoolName}} (Legal Entity: {{legalEntityName}}) is the independent Data Controller for this school instance.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    optionalInstitutionalVariables: SCHOOL_OPTIONAL_VARS,
    sections: [
      {
        sectionId: 'school_identity',
        heading: '1. Institutional Operator and Scope',
        mandatory: true,
        paragraphs: [
          'This school digital portal is operated by {{registeredSchoolName}} (Operating Name: {{tradingOrOperatingName}}; Legal Entity: {{legalEntityName}}; Registration/CAC Reference: {{cacRegistrationNumber}}; Educational Authorisation: {{educationalAuthorisationDetails}}) located at {{schoolAddress}}, {{stateProvince}}, {{country}}.',
          'These terms apply exclusively to {{registeredSchoolName}}’s school instance (Instance ID: {{applicationInstanceId}}). They do NOT govern an educator’s personal Independent Teachers Suite workspace or central platform services.'
        ]
      },
      {
        sectionId: 'enabled_services',
        heading: '2. Enabled School Services and Authorised Roles',
        mandatory: true,
        paragraphs: [
          'Configured educational services and features for this school instance: {{enabledFeaturesSummary}}. Access is governed by {{registeredSchoolName}}’s school-local role-based access control (SIRAT).'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_privacy_policy',
    domain: 'school_instance',
    documentType: 'school_privacy_policy',
    title: '{{registeredSchoolName}} — School Privacy Policy',
    shortLabel: 'School Privacy Policy',
    summary: 'Explains how {{registeredSchoolName}} collects, processes, protects, and retains student, parent, and staff data as Data Controller.',
    applicableRoles: SCHOOL_ALL_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: true,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription:
      '{{registeredSchoolName}} ({{legalEntityName}}) acts as Data Controller for school educational, pastoral, attendance, assessment, and staff records.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    optionalInstitutionalVariables: SCHOOL_OPTIONAL_VARS,
    sections: [
      {
        sectionId: 'school_controller',
        heading: '1. School as Data Controller',
        mandatory: true,
        paragraphs: [
          '{{registeredSchoolName}} ({{legalEntityName}}, {{schoolAddress}}) is the Data Controller responsible for personal data processed within this school portal under {{primaryDataProtectionLaw}} ({{jurisdictionName}}).',
          'Authorised Institutional Representative: {{authorisedRepresentativeName}}. Official Privacy Contact: {{dpoOrPrivacyContactEmail}}.'
        ]
      },
      {
        sectionId: 'lawful_bases',
        heading: '2. Lawful Bases and Transparency',
        mandatory: true,
        paragraphs: [
          'Acknowledging this Privacy Policy is a transparency acknowledgement, NOT blanket consent. {{registeredSchoolName}} processes educational records under enrolment/employment contracts, statutory education and safeguarding obligations, and vital interests. Optional activities (such as photography/media or marketing) are requested separately via independent opt-in consent forms.'
        ]
      },
      {
        sectionId: 'rights_and_regulator',
        heading: '3. Data-Subject Rights and Regulator',
        mandatory: true,
        paragraphs: [
          'Data subjects and verified parents/guardians may exercise rights under {{primaryDataProtectionLaw}} by writing to {{dpoOrPrivacyContactEmail}}, or escalate complaints to {{regulatoryAuthority}} ({{regulatoryAuthorityWebsite}}).'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_general_legal_notice',
    domain: 'school_instance',
    documentType: 'school_general_legal_notice',
    title: '{{registeredSchoolName}} — School General Legal Notice',
    shortLabel: 'School Legal Notice',
    summary: 'Statutory institutional identification, governance structure, and official legal contact details.',
    applicableRoles: SCHOOL_ALL_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} publishes verified institutional legal identification.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    optionalInstitutionalVariables: SCHOOL_OPTIONAL_VARS,
    sections: [
      {
        sectionId: 'institutional_details',
        heading: '1. Verified Institutional Identification',
        mandatory: true,
        paragraphs: [
          'School Name: {{registeredSchoolName}} | Legal Entity: {{legalEntityName}} | Classification: {{schoolClassification}} | Governance: {{governanceStructure}} | CAC/Registration: {{cacRegistrationNumber}} | Education Authority Ref: {{educationalAuthorisationDetails}}.',
          'Physical Address: {{schoolAddress}} | Official Email: {{officialContactEmail}} | Telephone: {{officialTelephone}}.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_user_agreement',
    domain: 'school_instance',
    documentType: 'school_user_agreement',
    title: '{{registeredSchoolName}} — School User Agreement',
    shortLabel: 'School User Agreement',
    summary: 'Core portal access agreement for authorised members of {{registeredSchoolName}}.',
    applicableRoles: SCHOOL_ALL_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: true,
    isOptionalConsent: false,
    consentClassification: 'mandatory_contract',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'contractual_acceptance',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} governs school portal access by authorised school-local roles.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'portal_membership',
        heading: '1. School-Local Access and Role Accountability',
        mandatory: true,
        paragraphs: [
          'By using {{registeredSchoolName}}’s portal, you agree to act strictly within your assigned school-local role and respect confidentiality of student and institutional records.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_student_acceptable_use_policy',
    domain: 'school_instance',
    documentType: 'school_student_acceptable_use_policy',
    title: '{{registeredSchoolName}} — Student Acceptable Use Policy',
    shortLabel: 'Student Acceptable Use Policy',
    summary: 'Age-appropriate rules for safe, respectful, and honest use of digital learning and CBT tools by learners.',
    applicableRoles: ['student', 'parent', 'teacher', 'principal', 'school_admin', 'proprietor'],
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_policy',
    purposeCode: 'mandatory_policy_compliance',
    legalBasis: 'public_interest',
    defaultEventType: 'mandatory_policy_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} establishes safe digital conduct standards for learners.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'learner_rules',
        heading: '1. Safe and Responsible Digital Learning',
        mandatory: true,
        paragraphs: [
          'Learners at {{registeredSchoolName}} must protect their login credentials, complete assessments honestly, avoid cyberbullying, and report unsafe digital conduct immediately to a teacher or safeguarding officer.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_teacher_staff_agreement',
    domain: 'school_instance',
    documentType: 'school_teacher_staff_agreement',
    title: '{{registeredSchoolName}} — Teacher and Staff Agreement',
    shortLabel: 'Teacher & Staff Agreement',
    summary: 'Governs teaching and non-teaching staff use of school systems while preserving independence of personal Teachers Suite accounts.',
    applicableRoles: SCHOOL_STAFF_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_contract',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'contractual_acceptance',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} administers staff access to school-owned academic and HR records.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'staff_duties',
        heading: '1. Staff Portal Responsibilities and Personal Workspace Boundary',
        mandatory: true,
        paragraphs: [
          'Teachers and staff of {{registeredSchoolName}} must process student records solely for authorised educational duties. Where an educator also holds an Independent Teachers Suite account, that personal account and its legal terms remain strictly separate from {{registeredSchoolName}}.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_parent_guardian_agreement',
    domain: 'school_instance',
    documentType: 'school_parent_guardian_agreement',
    title: '{{registeredSchoolName}} — Parent/Guardian Digital Platform Agreement',
    shortLabel: 'Parent/Guardian Agreement',
    summary: 'Governs parent/guardian portal access, ward verification, pickup security, and guardian consent authority.',
    applicableRoles: ['parent', 'principal', 'school_admin', 'proprietor'],
    showOnAuthPages: true,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_contract',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'contractual_acceptance',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} verifies guardian-ward bindings before granting ward access or consent authority.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'guardian_authority',
        heading: '1. Verified Guardian Authority and Ward Privacy',
        mandatory: true,
        paragraphs: [
          'Only parents or legal guardians with a verified binding in {{registeredSchoolName}}’s Parent-Ward Security Hub may view ward records or grant/withdraw guardian consents under {{primaryDataProtectionLaw}}.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_account_security_policy',
    domain: 'school_instance',
    documentType: 'school_account_security_policy',
    title: '{{registeredSchoolName}} — School Account and Security Policy',
    shortLabel: 'School Account & Security Policy',
    summary: 'Password, session, device security, and incident escalation rules for {{registeredSchoolName}}.',
    applicableRoles: SCHOOL_ALL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_policy',
    purposeCode: 'mandatory_policy_compliance',
    legalBasis: 'legal_obligation',
    defaultEventType: 'mandatory_policy_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} enforces role-based account security across its instance.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'school_security',
        heading: '1. Institutional Account Hygiene and Breach Escalation',
        mandatory: true,
        paragraphs: [
          'Users must sign out on shared campus devices and report suspected compromise immediately to {{officialContactEmail}}. Security incidents affecting personal data are handled under {{primaryDataProtectionLaw}} ({{breachNotificationWindowHours}}-hour statutory notification window).'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_data_protection_notice',
    domain: 'school_instance',
    documentType: 'school_data_protection_notice',
    title: '{{registeredSchoolName}} — School Data Protection and Privacy Notice',
    shortLabel: 'Data Protection Notice',
    summary: 'Concise operational notice detailing school data categories, retention, and lawful bases under {{primaryDataProtectionLaw}}.',
    applicableRoles: SCHOOL_ALL_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} provides clear layered data-protection notices.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'layered_notice',
        heading: '1. How {{registeredSchoolName}} Handles Personal Data',
        mandatory: true,
        paragraphs: [
          'Personal data processed by {{registeredSchoolName}} is isolated within the school’s tenant boundary and accessed strictly according to assigned school roles. Contact {{dpoOrPrivacyContactEmail}} for privacy enquiries.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_data_retention_deletion_policy',
    domain: 'school_instance',
    documentType: 'school_data_retention_deletion_policy',
    title: '{{registeredSchoolName}} — School Data Retention and Deletion Policy',
    shortLabel: 'School Retention & Deletion Policy',
    summary: 'Retention schedules for academic transcripts, attendance logs, financial ledgers, safeguarding files, and consent evidence.',
    applicableRoles: SCHOOL_ALL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} sets statutory education and financial retention schedules.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'school_retention',
        heading: '1. Retention Schedules and Secure Disposal',
        mandatory: true,
        paragraphs: [
          'Academic transcripts, statutory safeguarding records, financial receipts, and historical consent evidence are retained for statutory durations under {{jurisdictionName}} education and data-protection law before secure disposal.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_digital_learning_communications_policy',
    domain: 'school_instance',
    documentType: 'school_digital_learning_communications_policy',
    title: '{{registeredSchoolName}} — School Digital Learning and Communications Policy',
    shortLabel: 'Digital Learning & Comms Policy',
    summary: 'Standards for classroom digital delivery, teacher-parent messaging, and F18 student lecture distribution.',
    applicableRoles: SCHOOL_ALL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_policy',
    purposeCode: 'mandatory_policy_compliance',
    legalBasis: 'contract',
    defaultEventType: 'mandatory_policy_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} governs school-sanctioned educational communications.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'digital_learning',
        heading: '1. Authorised Educational Channels',
        mandatory: true,
        paragraphs: [
          'Official academic notices, homework, and lecture notes at {{registeredSchoolName}} are distributed solely via approved institutional channels with full audit logging.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_child_safeguarding_online_safety_policy',
    domain: 'school_instance',
    documentType: 'school_child_safeguarding_online_safety_policy',
    title: '{{registeredSchoolName}} — Child Safeguarding and Online Safety Policy',
    shortLabel: 'Child Safeguarding & Online Safety',
    summary: 'Child protection, age-appropriate data minimisation, online safety controls, and safeguarding reporting.',
    applicableRoles: SCHOOL_ALL_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_policy',
    purposeCode: 'student_safeguarding_notice',
    legalBasis: 'legal_obligation',
    defaultEventType: 'mandatory_policy_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} enforces statutory child safeguarding and online safety controls.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'child_safeguarding',
        heading: '1. Child Data Protection and Safeguarding Framework',
        mandatory: true,
        paragraphs: [
          '{{registeredSchoolName}} applies {{educationAndChildProtectionFramework}}. Learners below age {{childConsentAgeThreshold}} require verified parent/guardian authorisation for consent-based processing. Safeguarding concerns must be reported immediately to {{authorisedRepresentativeName}} ({{officialContactEmail}}).'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_ai_processing_disclosure',
    domain: 'school_instance',
    documentType: 'school_ai_processing_disclosure',
    title: '{{registeredSchoolName}} — School AI and Automated Processing Disclosure',
    shortLabel: 'School AI Processing Disclosure',
    summary: 'Discloses school-enabled AI educational assistance, remedial analytics, and human teacher oversight.',
    applicableRoles: SCHOOL_ALL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} determines which AI features are enabled and requires teacher oversight.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'school_ai_oversight',
        heading: '1. Human-in-the-Loop Educational AI',
        mandatory: true,
        paragraphs: [
          'Any AI-assisted curriculum guidance, question generation, or remedial analysis configured by {{registeredSchoolName}} operates strictly under qualified educator review and never makes final promotion or disciplinary decisions automatically.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_third_party_sharing_disclosure',
    domain: 'school_instance',
    documentType: 'school_third_party_sharing_disclosure',
    title: '{{registeredSchoolName}} — School Data Sharing and Third-party Services Disclosure',
    shortLabel: 'School Data Sharing Disclosure',
    summary: 'Discloses third-party processors (Curriculum Server infrastructure, payment providers, exam boards, ministries) receiving school data.',
    applicableRoles: SCHOOL_ALL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} discloses authorised recipients and processors.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'school_recipients',
        heading: '1. Authorised Processors and Statutory Disclosures',
        mandatory: true,
        paragraphs: [
          '{{registeredSchoolName}} engages Curriculum Server as technical Data Processor, alongside authorised payment service providers and statutory educational authorities where required by law. Personal data is never sold to third-party advertisers.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_electronic_communications_notice',
    domain: 'school_instance',
    documentType: 'school_electronic_communications_notice',
    title: '{{registeredSchoolName}} — School Electronic Communications Notice',
    shortLabel: 'School Electronic Comms Notice',
    summary: 'Explains mandatory attendance, emergency, academic, and fee alerts delivered electronically by the school.',
    applicableRoles: SCHOOL_ALL_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} delivers essential educational and safety communications.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'school_electronic_alerts',
        heading: '1. Essential vs Optional School Communications',
        mandatory: true,
        paragraphs: [
          'Essential safety, attendance, examination, and fee communications are delivered under enrolment contract and safeguarding obligations. Optional promotional messages require separate opt-in marketing consent.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_complaints_data_rights_procedure',
    domain: 'school_instance',
    documentType: 'school_complaints_data_rights_procedure',
    title: '{{registeredSchoolName}} — School Complaint and Data Rights Procedure',
    shortLabel: 'School Complaints & Data Rights',
    summary: 'How students, parents, and staff submit privacy complaints or exercise statutory data-subject rights with {{registeredSchoolName}}.',
    applicableRoles: SCHOOL_ALL_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} responds to institutional data-subject requests as Data Controller.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'school_rights_procedure',
        heading: '1. Submitting a Data Rights Request or Complaint',
        mandatory: true,
        paragraphs: [
          'Contact {{registeredSchoolName}}’s Privacy Contact at {{dpoOrPrivacyContactEmail}} or {{schoolAddress}}. Unresolved complaints may be escalated to {{regulatoryAuthority}} ({{regulatoryAuthorityWebsite}}).'
        ]
      }
    ]
  }),
  // Conditional & Optional School Forms (7)
  buildTemplate({
    templateId: 'tpl_school_parent_guardian_consent_form',
    domain: 'school_instance',
    documentType: 'school_parent_guardian_consent_form',
    title: '{{registeredSchoolName}} — Parent/Guardian Consent Form',
    shortLabel: 'Parent/Guardian Consent Form',
    summary: 'Verified parent/guardian authorisation form for child/ward activities requiring guardian consent under {{primaryDataProtectionLaw}}.',
    applicableRoles: ['parent', 'principal', 'school_admin', 'proprietor'],
    showOnAuthPages: true,
    requiredOnRegistration: false,
    isOptionalConsent: true,
    consentClassification: 'guardian_consent',
    purposeCode: 'educational_communications',
    legalBasis: 'parental_guardian_consent',
    defaultEventType: 'guardian_authorisation',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} validates verified guardian-ward authority before recording consent.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'guardian_consent_terms',
        heading: '1. Scope of Guardian Authorisation and Right to Withdraw',
        mandatory: true,
        paragraphs: [
          'This form allows a verified parent or legal guardian to grant or withdraw specific optional consents for their ward at {{registeredSchoolName}} in accordance with {{primaryDataProtectionLaw}} (child consent age threshold: {{childConsentAgeThreshold}}). Withdrawal may be exercised at any time without penalising core educational enrolment.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_photography_media_consent',
    domain: 'school_instance',
    documentType: 'school_photography_media_consent',
    title: '{{registeredSchoolName}} — Photography and Media Consent',
    shortLabel: 'Photography & Media Consent',
    summary: 'Strictly optional consent for capturing and publishing student or event photographs/videos in school newsletters or yearbooks.',
    applicableRoles: ['parent', 'student', 'teacher', 'principal', 'school_admin', 'proprietor'],
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: true,
    consentClassification: 'optional_consent',
    purposeCode: 'photography_and_media',
    legalBasis: 'explicit_consent',
    defaultEventType: 'explicit_optional_consent',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} requires separate opt-in consent (and guardian consent for minors) for photography and media publication.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'media_consent',
        heading: '1. Voluntary Photography and Media Publication',
        mandatory: true,
        paragraphs: [
          'Granting photography and media consent is 100% optional and never bundled with enrolment or portal access. For learners below age {{childConsentAgeThreshold}}, only a verified parent/guardian may grant or withdraw this consent. You may withdraw consent at any time via the Legal & Privacy portal.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_educational_communications_consent',
    domain: 'school_instance',
    documentType: 'school_educational_communications_consent',
    title: '{{registeredSchoolName}} — Educational Communications Consent',
    shortLabel: 'Educational Comms Consent',
    summary: 'Optional channel preference consent for supplementary WhatsApp/SMS educational updates beyond mandatory portal notices.',
    applicableRoles: ['parent', 'student', 'teacher', 'principal', 'school_admin', 'proprietor'],
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: true,
    consentClassification: 'optional_consent',
    purposeCode: 'educational_communications',
    legalBasis: 'explicit_consent',
    defaultEventType: 'explicit_optional_consent',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} records granular optional channel consent separately from mandatory safety notices.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'optional_edu_comms',
        heading: '1. Optional Supplementary Channel Alerts',
        mandatory: true,
        paragraphs: [
          'This optional consent governs supplementary messaging channels (such as optional WhatsApp study digests). Declining or withdrawing this consent does not restrict access to the school portal or mandatory academic notices.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_optional_marketing_consent',
    domain: 'school_instance',
    documentType: 'school_optional_marketing_consent',
    title: '{{registeredSchoolName}} — Optional Marketing Consent',
    shortLabel: 'Optional Marketing Consent',
    summary: 'Strictly voluntary opt-in consent for promotional school announcements, open days, and community newsletters.',
    applicableRoles: ['parent', 'teacher', 'non_teaching_staff', 'principal', 'school_admin', 'proprietor'],
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: true,
    consentClassification: 'optional_consent',
    purposeCode: 'marketing_communications',
    legalBasis: 'explicit_consent',
    defaultEventType: 'explicit_optional_consent',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} never auto-grants marketing consent and honours immediate withdrawal.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'marketing_opt_in',
        heading: '1. Strictly Optional Promotional Communications',
        mandatory: true,
        paragraphs: [
          'Marketing communications from {{registeredSchoolName}} are opt-in only, never pre-checked, never combined with mandatory enrolment or user agreements, and may be withdrawn with one click at any time.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_student_data_processing_notice',
    domain: 'school_instance',
    documentType: 'school_student_data_processing_notice',
    title: '{{registeredSchoolName}} — Student Data Processing Notice',
    shortLabel: 'Student Privacy Notice',
    summary: 'Clear, student-friendly explanation of how learner academic, attendance, and wellbeing records are used and protected.',
    applicableRoles: ['student', 'parent', 'teacher', 'principal', 'school_admin', 'proprietor'],
    showOnAuthPages: true,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} provides age-appropriate transparency to students and parents.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'student_friendly_notice',
        heading: '1. Plain-Language Student Data Notice',
        mandatory: true,
        paragraphs: [
          '{{registeredSchoolName}} uses your school records to support your learning, record attendance, administer exams, and keep you safe. Only authorised teachers, administrators, and your verified parent/guardian can view your records.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_staff_confidentiality_agreement',
    domain: 'school_instance',
    documentType: 'school_staff_confidentiality_agreement',
    title: '{{registeredSchoolName}} — Staff Confidentiality Agreement',
    shortLabel: 'Staff Confidentiality Agreement',
    summary: 'Confidentiality and student-data protection undertakings for teachers, non-teaching staff, and HR/recruitment personnel.',
    applicableRoles: SCHOOL_STAFF_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_contract',
    purposeCode: 'staff_confidentiality',
    legalBasis: 'contract',
    defaultEventType: 'contractual_acceptance',
    dataRole: 'data_controller',
    controllerRoleDescription: '{{registeredSchoolName}} binds employees and staff to statutory confidentiality obligations.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    sections: [
      {
        sectionId: 'confidentiality_undertaking',
        heading: '1. Duty of Confidentiality for Student, Parent and Payroll Records',
        mandatory: true,
        paragraphs: [
          'All teaching, non-teaching, and HR personnel of {{registeredSchoolName}} must safeguard confidential learner, guardian, assessment, and staff payroll information against unauthorised disclosure both during and after engagement.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_school_specific_dpa',
    domain: 'school_instance',
    documentType: 'school_specific_dpa',
    title: '{{registeredSchoolName}} — School-Specific Data Processing Agreement',
    shortLabel: 'School-Specific DPA',
    summary: 'Institution-customised Data Processing Agreement schedule between {{registeredSchoolName}} (Controller) and Curriculum Server (Processor).',
    applicableRoles: SCHOOL_GOVERNANCE_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'institutional_agreement',
    purposeCode: 'institutional_dpa',
    legalBasis: 'legal_obligation',
    defaultEventType: 'representative_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription:
      '{{registeredSchoolName}} ({{legalEntityName}}) executes this school-specific DPA as Data Controller with Curriculum Server as Data Processor.',
    requiredInstitutionalVariables: SCHOOL_REQUIRED_CORE_VARS,
    optionalInstitutionalVariables: SCHOOL_OPTIONAL_VARS,
    sections: [
      {
        sectionId: 'school_dpa_schedule',
        heading: '1. Institution-Specific Processing Schedule',
        mandatory: true,
        paragraphs: [
          'Controller: {{registeredSchoolName}} ({{legalEntityName}}, Tenant: {{tenantId}}, School ID: {{schoolId}}). Authorised Representative: {{authorisedRepresentativeName}}. Enabled features covered: {{enabledFeaturesSummary}}. Governing law: {{primaryDataProtectionLaw}}.'
        ]
      }
    ]
  })
];

// =============================================================================
// DOMAIN C — INDEPENDENT TEACHERS SUITE (14 Core + 4 Conditional/Optional)
// =============================================================================

const TS_ROLES: readonly LegalAudienceRole[] = ['independent_educator'];

const DOMAIN_C_TEMPLATES: readonly LegalDocumentTemplate[] = [
  buildTemplate({
    templateId: 'tpl_ts_terms_of_use',
    domain: 'teachers_suite',
    documentType: 'ts_terms_of_use',
    title: 'Teachers Suite Terms of Use',
    shortLabel: 'Terms of Use',
    summary: 'Governs your independent personal educator account, workspace, and teaching tools in Independent Teachers Suite.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: true,
    isOptionalConsent: false,
    consentClassification: 'mandatory_contract',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'contractual_acceptance',
    dataRole: 'data_controller',
    controllerRoleDescription:
      'Curriculum Server (Teachers Suite Operator) acts as Data Controller for your independent personal educator account, subscription, and personal workspace — strictly separate from any school where you teach.',
    sections: [
      {
        sectionId: 'independent_educator_scope',
        heading: '1. Independent Personal Account and Strict School Separation',
        mandatory: true,
        paragraphs: [
          'These Teachers Suite Terms of Use govern your personal Independent Teachers Suite workspace bound to your portable CSUID under {{primaryDataProtectionLaw}}.',
          'Your Teachers Suite legal relationship is strictly independent from any school where you are employed or affiliated. Accepting these terms does NOT constitute acceptance of any school’s legal agreements, and accepting a school’s terms does NOT bind or alter your Teachers Suite account.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_privacy_policy',
    domain: 'teachers_suite',
    documentType: 'ts_privacy_policy',
    title: 'Teachers Suite Privacy Policy',
    shortLabel: 'Privacy Policy',
    summary: 'Explains how your personal educator profile, CSUID, subscription, lesson notes, and optional consents are processed and isolated from schools.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: true,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription:
      'Personal Teachers Suite data is stored in an isolated owner-scoped persistence boundary; no school administrator can access your private workspace or personal legal records.',
    sections: [
      {
        sectionId: 'ts_privacy_isolation',
        heading: '1. Personal Data Isolation and Lawful Bases',
        mandatory: true,
        paragraphs: [
          'Your personal profile, CSUID, personal lesson notes, F16/F17 assets, individual subscription receipts, and personal consent records are strictly isolated by your CSUID. School membership NEVER grants any school access to your private Teachers Suite workspace or consent history.',
          'Acknowledging this Privacy Policy provides statutory transparency under {{primaryDataProtectionLaw}}; optional marketing, research, or optional AI consents are managed independently.'
        ]
      },
      {
        sectionId: 'ts_rights',
        heading: '2. Educator Data Rights and Contact',
        mandatory: true,
        paragraphs: [
          'You may access, correct, export, delete, or withdraw optional consents via your Teachers Suite Legal & Privacy portal or by contacting {{dataRightsContactEmail}}. Escalation authority: {{regulatoryAuthority}} ({{regulatoryAuthorityWebsite}}).'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_general_legal_notice',
    domain: 'teachers_suite',
    documentType: 'ts_general_legal_notice',
    title: 'Teachers Suite General Legal Notice',
    shortLabel: 'Legal Notice',
    summary: 'Operator disclosures and official legal contact information for Independent Teachers Suite.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Statutory legal identification for Independent Teachers Suite.',
    sections: [
      {
        sectionId: 'ts_operator',
        heading: '1. Service Operator Disclosures',
        mandatory: true,
        paragraphs: [
          'Independent Teachers Suite is operated by {{platformOperatorName}} ({{platformOperatorAddress}}). Privacy & legal contact: {{dataRightsContactEmail}}.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_individual_educator_agreement',
    domain: 'teachers_suite',
    documentType: 'ts_individual_educator_agreement',
    title: 'Individual Educator User Agreement',
    shortLabel: 'Individual Educator Agreement',
    summary: 'Personal contract affirming educator ownership of personal teaching materials and portable CSUID continuity across schools.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: true,
    isOptionalConsent: false,
    consentClassification: 'mandatory_contract',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'contractual_acceptance',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Contractual agreement strictly between the individual educator and Teachers Suite.',
    sections: [
      {
        sectionId: 'educator_continuity',
        heading: '1. Portable CSUID and Independent Ownership',
        mandatory: true,
        paragraphs: [
          'If you affiliate with or leave any school instance, your CSUID, independent subscription, and personal workspace remain yours. Explicit F18 student publications to a school are governed separately by your explicit publication action and that school’s authorisation.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_subscription_billing_terms',
    domain: 'teachers_suite',
    documentType: 'ts_subscription_billing_terms',
    title: 'Teachers Suite Subscription and Billing Terms',
    shortLabel: 'Subscription & Billing Terms',
    summary: 'Individual term and academic-session subscription billing, read-only preservation mode on expiry, and refund/reversal terms.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_contract',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'contractual_acceptance',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Individual billing contract strictly separated from school institutional billing.',
    sections: [
      {
        sectionId: 'ts_billing',
        heading: '1. Individual Billing and Read-Only Preservation',
        mandatory: true,
        paragraphs: [
          'Teachers Suite subscriptions are billed directly to the individual educator via verified payment references. Upon expiry past grace period, personal assets transition to private read-only preservation rather than abrupt deletion.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_workspace_account_security_policy',
    domain: 'teachers_suite',
    documentType: 'ts_workspace_account_security_policy',
    title: 'Personal Workspace and Account Security Policy',
    shortLabel: 'Workspace & Security Policy',
    summary: 'Owner-exclusive F0 session protection, password/recovery controls, and shared-device sign-out guidance.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_policy',
    purposeCode: 'mandatory_policy_compliance',
    legalBasis: 'legal_obligation',
    defaultEventType: 'mandatory_policy_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Enforces strict owner-exclusive access control for individual educator sessions.',
    sections: [
      {
        sectionId: 'ts_owner_security',
        heading: '1. Owner-Exclusive Access and Account Recovery',
        mandatory: true,
        paragraphs: [
          'Only your authenticated CSUID session can access your workspace. TRCN numbers and school accounts never grant login access to another educator’s workspace. Recovery tokens are single-use and time-limited.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_personal_data_protection_notice',
    domain: 'teachers_suite',
    documentType: 'ts_personal_data_protection_notice',
    title: 'Personal Data Protection Notice',
    shortLabel: 'Personal Data Protection Notice',
    summary: 'Summary of personal data categories, legal bases, storage isolation, and statutory rights under {{primaryDataProtectionLaw}}.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Layered privacy transparency for individual educators.',
    sections: [
      {
        sectionId: 'ts_data_summary',
        heading: '1. Personal Data Categories and Protection',
        mandatory: true,
        paragraphs: [
          'Teachers Suite processes your email, name, CSUID, subject preferences, personal lesson/lecture notes, subscription records, and optional TRCN verification evidence strictly within your owner-scoped boundary.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_ai_teaching_disclosure',
    domain: 'teachers_suite',
    documentType: 'ts_ai_teaching_disclosure',
    title: 'AI Processing and AI-assisted Teaching Disclosure',
    shortLabel: 'AI Teaching Disclosure',
    summary: 'Explains how curriculum-grounded F16/F17 AI authoring works and affirms educator pedagogical control.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Discloses server-side AI gateway authoring and educator review responsibility.',
    sections: [
      {
        sectionId: 'ts_ai_authoring',
        heading: '1. Curriculum-Grounded AI Assistance',
        mandatory: true,
        paragraphs: [
          'AI-assisted lesson notes, F16 lecture notes, and F17 teaching guides are generated through the Central AI Gateway grounded in official curriculum structures. Educators remain solely responsible for reviewing and approving teaching materials prior to classroom delivery.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_educational_content_ip_policy',
    domain: 'teachers_suite',
    documentType: 'ts_educational_content_ip_policy',
    title: 'Educational Content and Intellectual Property Policy',
    shortLabel: 'Educational Content & IP Policy',
    summary: 'Affirms educator copyright in original personal teaching notes while respecting third-party and curriculum IP.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_policy',
    purposeCode: 'mandatory_policy_compliance',
    legalBasis: 'contract',
    defaultEventType: 'mandatory_policy_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Clarifies personal teaching-asset intellectual property rights.',
    sections: [
      {
        sectionId: 'ts_ip_rights',
        heading: '1. Educator Ownership of Personal Teaching Assets',
        mandatory: true,
        paragraphs: [
          'You retain ownership of original lesson notes, teaching guides, and PDF resources you author in Teachers Suite. You grant only the limited technical licence necessary to host, render, export, or publish materials when you explicitly choose to share them.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_third_party_sharing_disclosure',
    domain: 'teachers_suite',
    documentType: 'ts_third_party_sharing_disclosure',
    title: 'Third-party Service and Data Sharing Disclosure',
    shortLabel: 'Third-party Data Sharing',
    summary: 'Lists infrastructure, payment, AI gateway, and explicit TRCN verification disclosures for Teachers Suite.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Discloses vetted third-party processors supporting Independent Teachers Suite.',
    sections: [
      {
        sectionId: 'ts_third_party',
        heading: '1. Limited Data Sharing and Explicit Publishing',
        mandatory: true,
        paragraphs: [
          'Your personal data is never sold. Sharing with a school occurs ONLY when you explicitly affiliate with a school or explicitly publish an F18 student lecture note. Cross-border infrastructure safeguards follow {{crossBorderTransferRequirement}}.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_electronic_communications_notice',
    domain: 'teachers_suite',
    documentType: 'ts_electronic_communications_notice',
    title: 'Teachers Suite Electronic Communications Notice',
    shortLabel: 'Electronic Communications Notice',
    summary: 'Notice covering verification OTPs, recovery links, billing receipts, and material legal updates.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Covers essential transactional account communications.',
    sections: [
      {
        sectionId: 'ts_comms',
        heading: '1. Transactional Account Notices',
        mandatory: true,
        paragraphs: [
          'Essential email verification codes, security alerts, subscription notices, and legal-document update notifications are delivered electronically under {{electronicCommunicationsStatute}}. Optional marketing requires separate opt-in consent.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_data_retention_deletion_policy',
    domain: 'teachers_suite',
    documentType: 'ts_data_retention_deletion_policy',
    title: 'Teachers Suite Data Retention and Deletion Policy',
    shortLabel: 'Data Retention & Deletion Policy',
    summary: 'How long personal educator workspaces, exports, payment records, and immutable consent history are retained.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Documents personal data retention and user-initiated account deletion rules.',
    sections: [
      {
        sectionId: 'ts_retention',
        heading: '1. Retention and Right to Erasure',
        mandatory: true,
        paragraphs: [
          'Personal teaching assets are retained while your account is active or in read-only preservation mode. Upon verified account deletion request, personal content is erased while statutory billing and legal acceptance evidence is retained strictly as required by law.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_account_suspension_termination_terms',
    domain: 'teachers_suite',
    documentType: 'ts_account_suspension_termination_terms',
    title: 'Teachers Suite Account Suspension and Termination Terms',
    shortLabel: 'Suspension & Termination Terms',
    summary: 'Grounds for suspension, account closure by the educator, and PDF export preservation rights.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'mandatory_contract',
    purposeCode: 'core_service_contract',
    legalBasis: 'contract',
    defaultEventType: 'contractual_acceptance',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Governs voluntary closure and security suspension of individual educator accounts.',
    sections: [
      {
        sectionId: 'ts_termination',
        heading: '1. Voluntary Closure and Security Suspension',
        mandatory: true,
        paragraphs: [
          'You may close your Teachers Suite account at any time and export your personal PDFs prior to closure. Accounts may be suspended to prevent security abuse, payment fraud, or violation of lawful use terms.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_complaints_data_rights_procedure',
    domain: 'teachers_suite',
    documentType: 'ts_complaints_data_rights_procedure',
    title: 'Teachers Suite Complaints and Data Rights Procedure',
    shortLabel: 'Complaints & Data Rights',
    summary: 'How individual educators submit privacy requests, withdraw optional consents, or escalate to {{regulatoryAuthority}}.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: true,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'privacy_notice_disclosure',
    legalBasis: 'legal_obligation',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Provides independent educator data-rights exercise and complaint procedures.',
    sections: [
      {
        sectionId: 'ts_complaints',
        heading: '1. Data Rights Requests and Regulator Escalation',
        mandatory: true,
        paragraphs: [
          'Manage optional consent withdrawals directly in your Teachers Suite Legal & Privacy section, or submit formal data-subject requests to {{dataRightsContactEmail}}. You retain the right to lodge a complaint with {{regulatoryAuthority}} ({{regulatoryAuthorityWebsite}}).'
        ]
      }
    ]
  }),
  // Conditional & Optional Teachers Suite Disclosures & Consents (4)
  buildTemplate({
    templateId: 'tpl_ts_trcn_professional_verification_disclosure',
    domain: 'teachers_suite',
    documentType: 'ts_trcn_professional_verification_disclosure',
    title: 'Professional Verification and TRCN Disclosure',
    shortLabel: 'TRCN Verification Disclosure',
    summary: 'Explains how TRCN registration numbers and verification evidence are processed solely for professional credential verification.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: false,
    consentClassification: 'privacy_notice',
    purposeCode: 'trcn_credential_verification',
    legalBasis: 'contract',
    defaultEventType: 'privacy_notice_acknowledgement',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Processes TRCN verification submissions strictly for credential status verification; never grants authentication.',
    sections: [
      {
        sectionId: 'trcn_scope',
        heading: '1. Purpose Limitation of TRCN Verification',
        mandatory: true,
        paragraphs: [
          'Submitting your Teachers Registration Council of Nigeria (TRCN) registration number is optional unless required for verified educator status. TRCN credentials are checked through official TRCN verification routes or authorised interim manual review and NEVER grant login authentication or workspace access.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_optional_marketing_consent',
    domain: 'teachers_suite',
    documentType: 'ts_optional_marketing_consent',
    title: 'Teachers Suite Optional Marketing Consent',
    shortLabel: 'Optional Marketing Consent',
    summary: 'Strictly optional opt-in consent to receive product tips, teaching webinars, and promotional offers.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: true,
    consentClassification: 'optional_consent',
    purposeCode: 'marketing_communications',
    legalBasis: 'explicit_consent',
    defaultEventType: 'explicit_optional_consent',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Strictly opt-in; never required for registration and withdrawable at any time.',
    sections: [
      {
        sectionId: 'ts_marketing',
        heading: '1. Optional Marketing Communications',
        mandatory: true,
        paragraphs: [
          'Opting into promotional updates is entirely voluntary and is never bundled with your Teachers Suite Terms of Use. You may withdraw this consent at any time in your Legal & Privacy settings.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_optional_research_improvement_consent',
    domain: 'teachers_suite',
    documentType: 'ts_optional_research_improvement_consent',
    title: 'Optional Research and Product Improvement Consent',
    shortLabel: 'Research & Improvement Consent',
    summary: 'Strictly optional opt-in consent for anonymised pedagogical research and product usability studies.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: true,
    consentClassification: 'optional_consent',
    purposeCode: 'research_and_product_improvement',
    legalBasis: 'explicit_consent',
    defaultEventType: 'explicit_optional_consent',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Voluntary educator participation in product improvement research; withdrawable at any time.',
    sections: [
      {
        sectionId: 'ts_research',
        heading: '1. Voluntary Research Participation',
        mandatory: true,
        paragraphs: [
          'Declining or withdrawing research participation consent will never degrade your Teachers Suite workspace features, AI quotas, or subscription.'
        ]
      }
    ]
  }),
  buildTemplate({
    templateId: 'tpl_ts_optional_ai_processing_consent',
    domain: 'teachers_suite',
    documentType: 'ts_optional_ai_processing_consent',
    title: 'Optional Enhanced AI Processing Consent',
    shortLabel: 'Optional AI Processing Consent',
    summary: 'Strictly optional consent for experimental or personalised AI teaching-style adaptations where explicit consent is the legal basis.',
    applicableRoles: TS_ROLES,
    showOnAuthPages: false,
    requiredOnRegistration: false,
    isOptionalConsent: true,
    consentClassification: 'optional_consent',
    purposeCode: 'optional_ai_processing',
    legalBasis: 'explicit_consent',
    defaultEventType: 'explicit_optional_consent',
    dataRole: 'data_controller',
    controllerRoleDescription: 'Granular opt-in consent for optional personalised AI enhancements; core workspace remains usable without it.',
    sections: [
      {
        sectionId: 'ts_optional_ai',
        heading: '1. Optional AI Personalisation',
        mandatory: true,
        paragraphs: [
          'This optional consent enables personalised teaching-style adaptation across optional AI tools. Core Teachers Suite authoring works without granting this consent, and you may withdraw it at any time.'
        ]
      }
    ]
  })
];

export class LegalDocumentTemplateRegistry {
  private readonly templates = new Map<string, LegalDocumentTemplate>();

  constructor(initialTemplates?: readonly LegalDocumentTemplate[]) {
    const all = initialTemplates ?? [
      ...DOMAIN_A_TEMPLATES,
      ...DOMAIN_B_TEMPLATES,
      ...DOMAIN_C_TEMPLATES
    ];
    for (const tpl of all) {
      this.templates.set(this.makeKey(tpl.templateId, tpl.templateVersion), tpl);
    }
  }

  private makeKey(templateId: string, templateVersion: string): string {
    return `${templateId}@${templateVersion}`;
  }

  registerTemplate(template: LegalDocumentTemplate): void {
    this.templates.set(this.makeKey(template.templateId, template.templateVersion), template);
  }

  listTemplates(filter?: {
    domain?: LegalDomain;
    status?: LegalDocumentTemplate['status'];
  }): LegalDocumentTemplate[] {
    let list = Array.from(this.templates.values());
    if (filter?.domain) {
      list = list.filter(t => t.domain === filter.domain);
    }
    if (filter?.status) {
      list = list.filter(t => t.status === filter.status);
    }
    return list;
  }

  getLatestTemplateByType(
    domain: LegalDomain,
    documentType: LegalDocumentType
  ): LegalDocumentTemplate | null {
    const matching = Array.from(this.templates.values()).filter(
      t => t.domain === domain && t.documentType === documentType
    );
    if (matching.length === 0) return null;
    matching.sort((a, b) => b.templateVersion.localeCompare(a.templateVersion, undefined, { numeric: true }));
    return matching[0];
  }

  getTemplate(templateId: string, templateVersion?: string): LegalDocumentTemplate | null {
    if (templateVersion) {
      return this.templates.get(this.makeKey(templateId, templateVersion)) ?? null;
    }
    const matching = Array.from(this.templates.values()).filter(t => t.templateId === templateId);
    if (matching.length === 0) return null;
    matching.sort((a, b) => b.templateVersion.localeCompare(a.templateVersion, undefined, { numeric: true }));
    return matching[0];
  }
}

export const defaultLegalTemplateRegistry = new LegalDocumentTemplateRegistry();
